import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

import { ensureOwnedDirectory } from "./embeddedAssetRuntime.js";

/**
 * One installed binary's claim on the shared programs, at `dist/in-use/<key>.json`. The size and
 * modification time tell a claim from a binary since replaced at the same path.
 */
const usageRecordSchema = Type.Object({
    assets: Type.Array(Type.String()),
    executable: Type.String(),
    modified: Type.Number(),
    size: Type.Number(),
});
type UsageRecord = Static<typeof usageRecordSchema>;

/** A copy nothing claims is kept this long after its last use, for binaries that are starting. */
const UNCLAIMED_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * The binary's setup step at daemon start, beside the documentation and skills: record which
 * unpacked program folders this binary uses and remove the ones no installed binary uses any more.
 * `assets` names every group the binary can unpack, as the build computed them.
 */
export async function syncBinaryAssets(
    happyHome: string,
    assets: readonly string[],
    executable: string = process.execPath,
): Promise<void> {
    try {
        await recordUsage(happyHome, assets, executable);
        await pruneUnclaimed(happyHome);
    } catch (error) {
        // Pruning is housekeeping; a failure only leaves old copies until the next start.
        process.stderr.write(
            `Happy Agent could not tidy its programs: ${error instanceof Error ? error.message : String(error)}\n`,
        );
    }
}

async function recordUsage(
    happyHome: string,
    assets: readonly string[],
    executable: string,
): Promise<void> {
    const directory = await usageDirectory(happyHome);
    const status = await stat(executable);
    const record: UsageRecord = {
        assets: [...assets],
        executable,
        modified: status.mtimeMs,
        size: status.size,
    };
    const key = createHash("sha256").update(executable).digest("hex").slice(0, 24);
    const path = join(directory, `${key}.json`);
    const temporary = `${path}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`;
    try {
        await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, {
            flag: "wx",
            mode: 0o600,
        });
        await rename(temporary, path);
    } finally {
        await rm(temporary, { force: true });
    }
}

/**
 * Removes unpacked groups that no installed binary claims. A claim whose
 * binary is gone or was replaced is dropped first. A copy used within the last day stays, because
 * a binary that has not run its daemon yet has no claim but may already have unpacked something.
 */
async function pruneUnclaimed(happyHome: string): Promise<void> {
    const directory = await usageDirectory(happyHome);
    const assets = new Set<string>();
    for (const name of await readdir(directory)) {
        if (!name.endsWith(".json")) continue;
        const path = join(directory, name);
        const record = await readUsageRecord(path);
        if (record === undefined || !(await stillInstalled(record))) {
            await rm(path, { force: true });
            continue;
        }
        for (const asset of record.assets) assets.add(asset);
    }
    await removeUnclaimed(join(happyHome, "dist", "assets"), assets);
}

/** Claims hold no programs, so unlike the program folders they need no Windows access list. */
async function usageDirectory(happyHome: string): Promise<string> {
    await mkdir(happyHome, { mode: 0o700, recursive: true });
    const dist = join(happyHome, "dist");
    ensureOwnedDirectory(dist);
    const directory = join(dist, "in-use");
    ensureOwnedDirectory(directory);
    return directory;
}

async function readUsageRecord(path: string): Promise<UsageRecord | undefined> {
    try {
        const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
        return Value.Check(usageRecordSchema, parsed) ? parsed : undefined;
    } catch {
        return undefined;
    }
}

async function stillInstalled(record: UsageRecord): Promise<boolean> {
    try {
        const status = await stat(record.executable);
        return status.size === record.size && status.mtimeMs === record.modified;
    } catch {
        return false;
    }
}

async function removeUnclaimed(directory: string, claimed: ReadonlySet<string>): Promise<void> {
    let names: string[];
    try {
        names = await readdir(directory);
    } catch {
        return;
    }
    for (const name of names) {
        if (claimed.has(name)) continue;
        const path = join(directory, name);
        try {
            const status = await lstat(path);
            if (Date.now() - status.mtimeMs < UNCLAIMED_GRACE_MS) continue;
            // A link is removed itself, never followed.
            await rm(path, { force: true, maxRetries: 3, recursive: true });
        } catch {
            // Windows refuses to delete a program that is running; the next start tries again.
        }
    }
}
