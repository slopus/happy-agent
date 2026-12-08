import { createHash, randomBytes } from "node:crypto";
import {
    chmodSync,
    existsSync,
    linkSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    rmSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, sep } from "node:path";

import { resolveHappyHome } from "../sources/lifecycle/resolveHappyHome.js";
import { ensureWindowsPrivateDirectory } from "./ensureWindowsPrivateDirectory.js";

export interface EmbeddedFile {
    contents?: string | Uint8Array;
    executable?: boolean;
    relativePath: string;
    source?: string;
}

const materializedRoots = new Map<string, string>();
/** Groups this process already resolved, by name and layout. Embedded bytes cannot change. */
const resolvedGroups = new Map<string, string>();
/** Windows directories this process already secured; each check starts PowerShell. */
const securedWindowsDirectories = new Set<string>();

/**
 * Materializes Bun-embedded files when a native loader or executable needs an ordinary path.
 *
 * Groups are unpacked into `<happy home>/dist/assets/<name>-<hash>`, beside the installed agent
 * versions. They used to live in the temporary directory, which other programs empty while the
 * agent runs (on a Mac, quitting some apps clears `$TMPDIR`), and every later spawn failed.
 *
 * The cache key includes every file's bytes and layout. Native package-relative lookups therefore
 * keep working, while multiple Happy Agent binaries can safely share immutable extracted assets.
 * Reading and hashing a large executable is synchronous, so each group is hashed once per process:
 * callers resolve the supervisor and Claude executables on every spawn and provider creation. A
 * group whose files disappeared since is unpacked again, so a deleted copy costs one extraction
 * rather than a failed spawn.
 */
export function materializeEmbeddedFiles(name: string, files: readonly EmbeddedFile[]): string {
    validateGroup(name, files);
    const key = groupKey(name, files);
    const resolved = key === undefined ? undefined : resolvedGroups.get(key);
    if (resolved !== undefined && groupPresent(resolved, files)) return resolved;
    const root = materializeGroup(name, files);
    if (key !== undefined) resolvedGroups.set(key, root);
    return root;
}

/**
 * The folder name a group unpacks into: its name and a hash of every file's path, mode and bytes.
 * The binary build computes the same names to record which groups each installed binary uses.
 */
export function embeddedGroupIdentity(name: string, files: readonly EmbeddedFile[]): string {
    validateGroup(name, files);
    return groupIdentity(name, readAssets(files));
}

/** Where embedded groups are unpacked, under the Happy home this process runs against. */
export function embeddedAssetsDirectory(happyHome: string = resolveHappyHome()): string {
    return join(happyHome, "dist", "assets");
}

/**
 * Creates `<happy home>/dist/<name>` as a directory only this user controls and returns it. On
 * Windows the folder gets a protected access list; elsewhere it is owned by this user with 0700.
 */
export function ensurePrivateDistDirectory(happyHome: string, name: string): string {
    mkdirSync(happyHome, { mode: 0o700, recursive: true });
    const dist = join(happyHome, "dist");
    ensureOwnedDirectory(dist);
    const directory = join(dist, name);
    if (process.platform === "win32" && !securedWindowsDirectories.has(directory)) {
        ensureWindowsPrivateDirectory(directory);
        securedWindowsDirectories.add(directory);
    }
    ensureOwnedDirectory(directory);
    return directory;
}

/** Create a directory owned by this user, or accept one that already is, and make it private. */
export function ensureOwnedDirectory(path: string): void {
    try {
        mkdirSync(path, { mode: 0o700 });
    } catch (error) {
        if (!isDestinationExistsError(error)) throw error;
    }
    const status = lstatSync(path);
    if (!status.isDirectory() || status.isSymbolicLink()) {
        throw new Error(`Embedded asset directory is unsafe: ${path}`);
    }
    if (typeof process.getuid === "function" && status.uid !== process.getuid()) {
        throw new Error(`Embedded asset directory has a different owner: ${path}`);
    }
    chmodSync(path, 0o700);
}

function validateGroup(name: string, files: readonly EmbeddedFile[]): void {
    if (!/^[a-z0-9][a-z0-9-]*$/u.test(name)) {
        throw new Error(`Invalid embedded asset name: ${name}`);
    }
    if (files.length === 0) {
        throw new Error(`Embedded asset group ${name} has no files.`);
    }
}

function groupPresent(root: string, files: readonly { relativePath: string }[]): boolean {
    return files.every((file) => existsSync(join(root, file.relativePath)));
}

/** Embedded sources and generated text identify their bytes; raw buffers are hashed every time. */
function groupKey(name: string, files: readonly EmbeddedFile[]): string | undefined {
    if (files.some((file) => file.contents !== undefined && typeof file.contents !== "string")) {
        return undefined;
    }
    return JSON.stringify([
        name,
        files.map((file) => [
            file.relativePath,
            file.executable === true,
            file.source ?? null,
            file.contents ?? null,
        ]),
    ]);
}

interface LoadedAsset {
    readonly contents: Buffer;
    readonly executable: boolean;
    readonly relativePath: string;
}

function readAssets(files: readonly EmbeddedFile[]): LoadedAsset[] {
    return files.map((file) => ({
        contents:
            file.contents === undefined
                ? readFileSync(requiredSource(file))
                : Buffer.from(file.contents),
        executable: file.executable === true,
        relativePath: validateRelativePath(file.relativePath),
    }));
}

function groupIdentity(name: string, assets: readonly LoadedAsset[]): string {
    const hash = createHash("sha256");
    for (const asset of [...assets].sort((left, right) =>
        left.relativePath.localeCompare(right.relativePath),
    )) {
        hash.update(asset.relativePath);
        hash.update("\0");
        hash.update(asset.executable === true ? "x" : "-");
        hash.update("\0");
        hash.update(asset.contents);
    }
    return `${name}-${hash.digest("hex").slice(0, 24)}`;
}

function materializeGroup(name: string, files: readonly EmbeddedFile[]): string {
    const assets = readAssets(files);
    const identity = groupIdentity(name, assets);
    const cached = materializedRoots.get(identity);
    if (cached !== undefined && groupPresent(cached, assets)) return cached;

    const groupRoot = join(ensurePrivateDistDirectory(resolveHappyHome(), "assets"), identity);
    ensureOwnedDirectory(groupRoot);

    for (const asset of assets) {
        const target = join(groupRoot, asset.relativePath);
        if (relative(groupRoot, target).startsWith(`..${sep}`)) {
            throw new Error(`Embedded asset escapes its group: ${asset.relativePath}`);
        }
        ensureDirectoryTree(groupRoot, dirname(target));
        materializeFile(target, asset.contents, asset.executable === true);
    }
    // The folder's time is when a process last unpacked or checked it; pruning spares recent ones.
    const now = new Date();
    utimesSync(groupRoot, now, now);

    materializedRoots.set(identity, groupRoot);
    return groupRoot;
}

function requiredSource(file: EmbeddedFile): string {
    if (file.source !== undefined) return file.source;
    throw new Error(`Embedded asset ${file.relativePath} has no source or contents.`);
}

function validateRelativePath(path: string): string {
    const normalized = normalize(path);
    if (
        path.length === 0 ||
        isAbsolute(path) ||
        normalized === ".." ||
        normalized.startsWith(`..${sep}`)
    ) {
        throw new Error(`Invalid embedded asset path: ${path}`);
    }
    return normalized;
}

function ensureDirectoryTree(root: string, target: string): void {
    const path = relative(root, target);
    if (path === "") return;
    if (path === ".." || path.startsWith(`..${sep}`)) {
        throw new Error(`Embedded asset directory escapes its group: ${target}`);
    }
    let current = root;
    for (const part of path.split(sep)) {
        current = join(current, part);
        ensureOwnedDirectory(current);
    }
}

function materializeFile(path: string, contents: Buffer, executable: boolean): void {
    try {
        assertExistingFile(path, contents, executable);
        return;
    } catch (error) {
        if (!isMissingFileError(error)) throw error;
    }

    const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
        writeFileSync(temporary, contents, { flag: "wx", mode: executable ? 0o700 : 0o600 });
        chmodSync(temporary, executable ? 0o700 : 0o600);
        try {
            linkSync(temporary, path);
        } catch (error) {
            if (!isDestinationExistsError(error)) throw error;
        }
    } finally {
        rmSync(temporary, { force: true });
    }
    assertExistingFile(path, contents, executable);
}

function assertExistingFile(path: string, contents: Buffer, executable: boolean): void {
    const status = lstatSync(path);
    if (!status.isFile() || status.isSymbolicLink()) {
        throw new Error(`Embedded asset path is unsafe: ${path}`);
    }
    if (typeof process.getuid === "function" && status.uid !== process.getuid()) {
        throw new Error(`Embedded asset has a different owner: ${path}`);
    }
    if (!readFileSync(path).equals(contents)) {
        throw new Error(`Embedded asset cache contents do not match: ${path}`);
    }
    chmodSync(path, executable ? 0o700 : 0o600);
}

function isMissingFileError(error: unknown): boolean {
    return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function isDestinationExistsError(error: unknown): boolean {
    return error instanceof Error && "code" in error && error.code === "EEXIST";
}
