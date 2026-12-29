import {
    existsSync,
    mkdirSync,
    readFileSync,
    realpathSync,
    readdirSync,
    writeFileSync,
} from "node:fs";
import { copyFile, mkdir, mkdtemp } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createRequire, type Require } from "node:module";
import { basename, dirname, extname, join, resolve } from "node:path";

import { embeddedGroupIdentity, type EmbeddedFile } from "./embeddedAssetRuntime.js";
import { orderIconLargestFirst } from "./orderIconLargestFirst.js";
import { resolveBinaryVersion } from "./resolveBinaryVersion.js";
import { resolveTailcatBinaryAsset } from "./resolveTailcatBinaryAsset.js";
import { windowsExecutableVersion } from "./windowsExecutableVersion.js";

const MINIMUM_BUN_VERSION = [1, 4, 3] as const;
const VIRTUAL_ASSETS_MODULE = "happy-agent:binary-assets";
const MENU_BAR_RELATIVE_PATH = "happy-menu-bar";
const happyAgentRoot = resolve(import.meta.dirname, "..");

interface BinaryTarget {
    arch: "arm64" | "x64";
    bunTarget: string;
    key: "darwin-arm64" | "darwin-x64" | "linux-arm64" | "linux-x64" | "win32-x64";
    platform: "darwin" | "linux" | "win32";
}

interface EmbeddedAsset {
    contents?: string;
    executable?: boolean;
    relativePath: string;
    source?: string;
    variable: string;
}

type JustBashWorker = "javascript" | "sqlite";

interface JustBashWorkerGroup {
    relativePath: string;
    variables: string[];
}

interface BinaryAssets {
    assets: EmbeddedAsset[];
    chiefOfStaffAvatarVariable: string;
    claudeRelativePath: string;
    fffRelativePath: string;
    ffiRelativePath: string;
    ghosttyVariable: string;
    justBashWorkerGroups: Record<JustBashWorker, JustBashWorkerGroup>;
    libsqlRelativePath: string;
    /** The native status app, available on macOS and Windows. */
    menuBarRelativePath?: string;
    montyNativeRelativePath: string;
    montyWorkerRelativePath: string;
    montyWorkerVariables: string[];
    parcelWatcherRelativePath: string;
    supervisorGroups: Partial<
        Record<BinaryTarget["key"], { relativePath: string; variables: string[] }>
    >;
    tailcatRelativePath: string;
}

interface SourceAdapter {
    adapt: (source: string) => string;
    name: string;
    required?: boolean;
}

const TARGETS: readonly BinaryTarget[] = [
    { arch: "x64", bunTarget: "bun-windows-x64-baseline", key: "win32-x64", platform: "win32" },
    {
        arch: "arm64",
        bunTarget: "bun-darwin-arm64",
        key: "darwin-arm64",
        platform: "darwin",
    },
    {
        arch: "x64",
        bunTarget: "bun-darwin-x64-baseline",
        key: "darwin-x64",
        platform: "darwin",
    },
    {
        arch: "arm64",
        bunTarget: "bun-linux-arm64",
        key: "linux-arm64",
        platform: "linux",
    },
    {
        arch: "x64",
        bunTarget: "bun-linux-x64-baseline",
        key: "linux-x64",
        platform: "linux",
    },
];

const SUPERVISOR_TARGETS: Record<BinaryTarget["key"], string> = {
    "win32-x64": "x86_64-pc-windows-gnu",
    "darwin-arm64": "aarch64-apple-darwin",
    "darwin-x64": "x86_64-apple-darwin",
    "linux-arm64": "aarch64-unknown-linux-musl",
    "linux-x64": "x86_64-unknown-linux-musl",
};

async function main(): Promise<void> {
    assertSupportedBunVersion();
    if (!existsSync(join(happyAgentRoot, "dist", "cli.js"))) {
        throw new Error("Build Happy Agent before compiling a binary (run pnpm build).");
    }
    const targets = selectTargets(process.argv.slice(2));
    await mkdir(join(happyAgentRoot, "dist", "bin"), { recursive: true });
    for (const target of targets) {
        await buildTarget(target);
    }
}

async function buildTarget(target: BinaryTarget): Promise<void> {
    const tailcatSource = resolveTailcatBinaryAsset(happyAgentRoot, target);
    const assets = resolveBinaryAssets(target, tailcatSource);
    if (target.platform === "win32" && process.env.HAPPY_WINDOWS_SIGNING_ENABLED === "true") {
        await signWindowsAssets(assets.assets);
    }
    const adapters = resolveSourceAdapters(target);
    const appliedAdapters = new Set<string>();
    const outfile = join(
        happyAgentRoot,
        "dist",
        "bin",
        `happy-agent-${target.key}${target.platform === "win32" ? ".exe" : ""}`,
    );
    console.log(`Compiling ${target.key}...`);
    const version = resolveBinaryVersion(
        readPackageVersion(),
        process.env.HAPPY_AGENT_RELEASE_VERSION,
    );
    const result = await Bun.build({
        // Compiled ahead of time, so every daemon start and reload skips parsing the bundle: ready
        // came about 200 ms sooner, for a binary about 44 MB larger. It rules out top-level await.
        bytecode: true,
        compile: {
            execArgv: ["--smol"],
            outfile,
            target: target.bunTarget,
            // Without this metadata the Windows exe presents itself as Bun.
            ...(target.platform === "win32"
                ? {
                      windows: {
                          icon: resolveWindowsIcon(),
                          title: "Happy Agent",
                          publisher: "Slopus",
                          description: "Happy Agent",
                          version: windowsExecutableVersion(version),
                      },
                  }
                : {}),
        },
        define: {
            HAPPY_AGENT_BUILD_VERSION: JSON.stringify(version),
            HAPPY_AGENT_STANDALONE: "true",
        },
        entrypoints: [join(happyAgentRoot, "dist", "cli.js")],
        external: ["@mongodb-js/zstd", "cpu-features", "node-liblzma"],
        minify: true,
        plugins: [
            {
                name: "happy-agent-standalone-binary",
                setup(builder) {
                    builder.onResolve({ filter: /^happy-agent:binary-assets$/u }, () => ({
                        namespace: "happy-agent-binary-assets",
                        path: VIRTUAL_ASSETS_MODULE,
                    }));
                    builder.onLoad(
                        { filter: /.*/u, namespace: "happy-agent-binary-assets" },
                        () => ({
                            contents: renderAssetModule(assets),
                            loader: "ts",
                        }),
                    );
                    builder.onLoad({ filter: /\.[cm]?js$/u }, ({ path }) => {
                        const adapter = adapters.get(realpathIfPresent(path));
                        if (adapter === undefined) return undefined;
                        appliedAdapters.add(adapter.name);
                        return {
                            contents: adapter.adapt(readFileSync(path, "utf8")),
                            loader: "js",
                        };
                    });
                },
            },
        ],
    });
    if (!result.success) {
        for (const log of result.logs) console.error(log);
        throw new Error(`Failed to compile ${target.key}.`);
    }
    const missing = [...adapters.values()]
        .filter((adapter) => adapter.required === true && !appliedAdapters.has(adapter.name))
        .map((adapter) => adapter.name);
    if (missing.length > 0) {
        throw new Error(`The ${target.key} build did not apply adapters: ${missing.join(", ")}.`);
    }
    console.log(`Created ${outfile}`);
}

async function signWindowsAssets(assets: EmbeddedAsset[]): Promise<void> {
    if (process.platform !== "win32") throw new Error("Windows signing requires a Windows host.");
    // Stage private copies: never change dependencies, build caches, or vendor signatures.
    const staging = await mkdtemp(join(happyAgentRoot, "dist", "windows-signing-"));
    for (const [index, entry] of assets.entries()) {
        if (
            !entry.source ||
            ![".exe", ".dll", ".node"].includes(extname(entry.source).toLowerCase())
        ) {
            continue;
        }
        const destination = join(staging, `${index}-${basename(entry.source)}`);
        await copyFile(entry.source, destination);
        entry.source = destination;
    }
    execFileSync(
        "pwsh.exe",
        [
            "-NoProfile",
            "-NonInteractive",
            "-File",
            join(happyAgentRoot, "..", "..", "scripts", "sign-windows-files.ps1"),
            "-Directory",
            staging,
            "-PreserveExistingSignatures",
        ],
        { stdio: "inherit", windowsHide: true },
    );
}

function selectTargets(arguments_: readonly string[]): readonly BinaryTarget[] {
    if (arguments_.length === 0) {
        const host = `${process.platform}-${process.arch}`;
        const target = TARGETS.find((candidate) => candidate.key === host);
        if (target === undefined) {
            throw new Error(`Happy Agent binary compilation does not support ${host}.`);
        }
        return [target];
    }
    if (arguments_.length === 1 && arguments_[0] === "--all") return TARGETS;
    let key: string | undefined;
    if (arguments_.length === 1 && arguments_[0]?.startsWith("--target=")) {
        key = arguments_[0].slice("--target=".length);
    } else if (arguments_.length === 2 && arguments_[0] === "--target") {
        key = arguments_[1];
    }
    const target = TARGETS.find((candidate) => candidate.key === key);
    if (target === undefined) {
        throw new Error(
            `Usage: bun scripts/build-binary.ts [--all | --target ${TARGETS.map((candidate) => candidate.key).join("|")}]`,
        );
    }
    return [target];
}

function assertSupportedBunVersion(): void {
    const actual = Bun.version.split(".").map((part) => Number.parseInt(part, 10));
    for (let index = 0; index < MINIMUM_BUN_VERSION.length; index += 1) {
        const current = actual[index] ?? 0;
        const minimum = MINIMUM_BUN_VERSION[index];
        if (current > minimum) return;
        if (current < minimum) {
            throw new Error(
                `Bun ${MINIMUM_BUN_VERSION.join(".")} or newer is required; found ${Bun.version}.`,
            );
        }
    }
}

function resolveWindowsIcon(): string {
    const icon = join(
        directPackageRoot("@slopus/happy-agent-modules"),
        "sources",
        "menuBar",
        "native",
        "windows",
        "happy.ico",
    );
    if (!existsSync(icon)) throw new Error(`The Windows executable icon is missing: ${icon}`);
    // Bun keeps its own first icon group, which shows RT_ICON id 1, so the largest image must be first.
    const ordered = join(happyAgentRoot, "dist", "windows", "happy-agent.ico");
    mkdirSync(dirname(ordered), { recursive: true });
    writeFileSync(ordered, orderIconLargestFirst(readFileSync(icon)));
    return ordered;
}

function readPackageVersion(): string {
    const manifest = JSON.parse(readFileSync(join(happyAgentRoot, "package.json"), "utf8")) as {
        version?: unknown;
    };
    if (typeof manifest.version !== "string") {
        throw new Error("The Happy Agent package manifest has no version.");
    }
    return manifest.version;
}

function resolveBinaryAssets(target: BinaryTarget, tailcatSource: string): BinaryAssets {
    const modulesRoot = directPackageRoot("@slopus/happy-agent-modules");
    const modulesRequire = createRequire(join(modulesRoot, "package.json"));
    const montyRoot = dependencyRoot("@slopus/happy-agent-modules", "@pydantic/monty");
    const montyRequire = createRequire(join(montyRoot, "package.json"));
    const fffRoot = dependencyRoot("@slopus/happy-agent-modules", "@ff-labs/fff-node");
    const fffRequire = createRequire(join(fffRoot, "package.json"));
    const parcelWatcherRoot = dependencyRoot("@slopus/happy-agent-modules", "@parcel/watcher");
    const computeRoot = dependencyRoot(
        "@slopus/happy-agent-modules",
        "@slopus/happy-agent-compute",
    );
    const computeRequire = createRequire(join(computeRoot, "package.json"));
    const providersRoot = directPackageRoot("@slopus/happy-providers");
    const providersRequire = createRequire(join(providersRoot, "package.json"));

    const executableSuffix = target.platform === "win32" ? ".exe" : "";
    const nativeSuffix =
        target.platform === "win32"
            ? `${target.key}-msvc`
            : target.platform === "linux"
              ? `${target.key}-gnu`
              : target.key;
    const montyPackage = `@pydantic/monty-${nativeSuffix}`;
    const ffiPackage = `@yuuang/ffi-rs-${nativeSuffix}`;
    const fffPackage = `@ff-labs/fff-bin-${target.platform === "win32" ? target.key : nativeSuffix}`;
    const claudePackage = `@anthropic-ai/claude-agent-sdk-${target.key}`;

    const libsqlSource = join(happyAgentRoot, "native", "target", target.key, "libsql.node");
    if (!existsSync(libsqlSource)) {
        throw new Error(
            `Build the patched database binding on ${target.key} first (pnpm --filter @slopus/happy-agent build:native:libsql).`,
        );
    }
    const montySource = resolveRequired(montyRequire, montyPackage);
    const montyWorkerSource = join(
        modulesRoot,
        "native",
        "target",
        target.key,
        `monty${executableSuffix}`,
    );
    if (!existsSync(montyWorkerSource)) {
        throw new Error(
            `Build the native Python worker on ${target.key} first (pnpm --filter @slopus/happy-agent build:native:monty).`,
        );
    }
    const ffiSource = resolveRequired(fffRequire, ffiPackage);
    const fffSource =
        target.platform === "win32"
            ? join(happyAgentRoot, "native", "target", "win32-x64", "fff_c.dll")
            : resolveRequired(fffRequire, fffPackage);
    const parcelWatcherSource = join(parcelWatcherRoot, "build", target.key, "watcher.node");
    if (!existsSync(parcelWatcherSource)) {
        throw new Error(
            `Build the patched Parcel watcher on ${target.key} first (pnpm --filter @slopus/happy-agent-modules rebuild @parcel/watcher).`,
        );
    }
    const claudeSource = resolveRequired(
        providersRequire,
        `${claudePackage}/claude${executableSuffix}`,
    );
    const ghosttySource = resolveRequired(modulesRequire, "@slopus/ghostty-wasm/wasm");

    const justBashRoot = packageRootFromEntry(
        resolveRequired(computeRequire, "just-bash"),
        "just-bash",
    );
    const justBashRequire = createRequire(join(justBashRoot, "package.json"));
    const justBashChunks = join(justBashRoot, "dist", "bundle", "chunks");
    const quickjsRoot = packageRootFromEntry(
        resolveRequired(justBashRequire, "quickjs-emscripten"),
        "quickjs-emscripten",
    );
    const sqlJsRoot = packageRootFromEntry(resolveRequired(justBashRequire, "sql.js"), "sql.js");
    const quickjsModule = `import { createRequire as createQuickjsRequire } from "node:module";
const require = createQuickjsRequire(import.meta.url);
${readFileSync(join(quickjsRoot, "dist", "index.global.js"), "utf8")}
export const { getQuickJS } = QJS;
`;
    const javascriptWorker = replaceOnce(
        replaceOnce(
            readFileSync(join(justBashChunks, "js-exec-worker.js"), "utf8"),
            'import {\n  getQuickJS\n} from "quickjs-emscripten";',
            'import { getQuickJS } from "./quickjs.mjs";',
            "just-bash QuickJS worker",
        ),
        'import { stripTypeScriptTypes } from "node:module";',
        'const stripTypeScriptTypes = (source) => new Bun.Transpiler({ loader: "ts" }).transformSync(source);',
        "just-bash TypeScript transformer",
    );
    const sqliteWorker = replaceOnce(
        readFileSync(join(justBashChunks, "sqlite3-worker.js"), "utf8"),
        'import initSqlJs from "sql.js";',
        'import initSqlJs from "../../../node_modules/sql.js/dist/sql-wasm.js";',
        "just-bash SQLite worker",
    );
    const assets: EmbeddedAsset[] = [
        asset(
            "chiefOfStaffAvatarAsset",
            join(modulesRoot, "dist", "bots", "assets", "chief-of-staff.webp"),
            "chief-of-staff.webp",
        ),
        asset("libsqlAsset", libsqlSource, "index.node"),
        asset("montyNativeAsset", montySource, basename(montySource)),
        asset("montyWorkerAsset", montyWorkerSource, `monty${executableSuffix}`, true),
        asset("ffiAsset", ffiSource, basename(ffiSource)),
        asset("fffAsset", fffSource, basename(fffSource)),
        asset("parcelWatcherAsset", parcelWatcherSource, "watcher.node"),
        asset(
            "parcelWatcherLicenseAsset",
            join(parcelWatcherRoot, "LICENSE"),
            "LICENSE.parcel-watcher",
        ),
        asset("claudeAsset", claudeSource, `claude${executableSuffix}`, true),
        asset("ghosttyWasmAsset", ghosttySource, "ghostty-vt.wasm"),
        asset("tailcatAsset", tailcatSource, `tailcat${executableSuffix}`, true),
        asset(
            "tailcatLicenseAsset",
            join(happyAgentRoot, "assets", "tailcat", "LICENSE"),
            "LICENSE",
        ),
        generatedAsset(
            "justBashJavascriptWorkerAsset",
            javascriptWorker,
            "dist/bundle/chunks/js-exec-worker.mjs",
        ),
        generatedAsset("justBashQuickjsAsset", quickjsModule, "dist/bundle/chunks/quickjs.mjs"),
        generatedAsset(
            "justBashSqliteWorkerAsset",
            sqliteWorker,
            "dist/bundle/chunks/sqlite3-worker.mjs",
        ),
        asset(
            "justBashSqlPackageAsset",
            join(sqlJsRoot, "package.json"),
            "node_modules/sql.js/package.json",
        ),
        asset(
            "justBashSqlJsAsset",
            join(sqlJsRoot, "dist", "sql-wasm.js"),
            "node_modules/sql.js/dist/sql-wasm.js",
        ),
        asset(
            "justBashSqlWasmAsset",
            join(sqlJsRoot, "dist", "sql-wasm.wasm"),
            "node_modules/sql.js/dist/sql-wasm.wasm",
        ),
    ];

    assets.push(
        asset(
            "montyLicenseAsset",
            join(happyAgentRoot, "native", "monty", "LICENSE"),
            "LICENSE.monty",
        ),
    );
    if (target.platform === "win32") {
        assets.push(
            asset(
                "fffLicenseAsset",
                join(happyAgentRoot, "native", "fff", "LICENSE"),
                "LICENSE.fff",
            ),
        );
    }
    for (const [name, suffix] of [
        ["LICENSE.libsql", "Core"],
        ["LICENSE.libsql-js", "Binding"],
    ] as const) {
        assets.push(
            asset("libsqlLicense" + suffix, join(happyAgentRoot, "native", "libsql", name), name),
        );
    }

    const supervisorGroups: BinaryAssets["supervisorGroups"] = {};
    // Windows ships its own supervisor and matching helpers. Existing Unix
    // bundles retain their Unix/container targets and never include Windows code.
    const supervisorTargets =
        target.platform === "win32"
            ? [target]
            : TARGETS.filter((entry) => entry.platform !== "win32");
    for (const supervisorTarget of supervisorTargets) {
        const relativeDirectory = `vendor/${SUPERVISOR_TARGETS[supervisorTarget.key]}/bin`;
        const variable = `supervisor${variableSuffix(supervisorTarget.key)}Asset`;
        const relativePath = `${relativeDirectory}/happy-agent-supervisor${supervisorTarget.platform === "win32" ? ".exe" : ""}`;
        const variables = [variable];
        if (supervisorTarget.platform === "win32") {
            const manifest = resolveRequired(
                computeRequire,
                "@slopus/happy-agent-supervisor-win32-x64/package.json",
            );
            const nativeRoot = join(dirname(manifest), relativeDirectory);
            assets.push(
                asset(variable, join(nativeRoot, "happy-agent-supervisor.exe"), relativePath, true),
            );
            for (const [name, suffix] of [
                ["happy-sandbox-runner.exe", "Runner"],
                ["happy-sandbox-setup.exe", "Setup"],
            ] as const) {
                const helperVariable = variable + suffix;
                variables.push(helperVariable);
                assets.push(
                    asset(
                        helperVariable,
                        join(nativeRoot, name),
                        `${relativeDirectory}/${name}`,
                        true,
                    ),
                );
            }
            for (const name of ["LICENSE.codex", "NOTICE.codex"]) {
                const licenseVariable = variable + name.replaceAll(".", "");
                variables.push(licenseVariable);
                assets.push(
                    asset(licenseVariable, join(nativeRoot, name), `${relativeDirectory}/${name}`),
                );
            }
        } else {
            const alias = `@slopus/happy-agent-supervisor-${supervisorTarget.key}`;
            const manifest = resolveRequired(computeRequire, `${alias}/package.json`);
            assets.push(asset(variable, join(dirname(manifest), relativePath), relativePath, true));
        }
        supervisorGroups[supervisorTarget.key] = { relativePath, variables };
    }

    const menuBarApp = buildMenuBarApp(modulesRoot, target);
    const menuBarRelativePath = `${MENU_BAR_RELATIVE_PATH}${executableSuffix}`;
    if (menuBarApp !== undefined) {
        assets.push(asset("menuBarAsset", menuBarApp, menuBarRelativePath, true));
    }

    return {
        assets,
        chiefOfStaffAvatarVariable: "chiefOfStaffAvatarAsset",
        claudeRelativePath: `claude${executableSuffix}`,
        fffRelativePath: basename(fffSource),
        ffiRelativePath: basename(ffiSource),
        ghosttyVariable: "ghosttyWasmAsset",
        justBashWorkerGroups: {
            javascript: {
                relativePath: "dist/bundle/chunks/js-exec-worker.mjs",
                variables: ["justBashJavascriptWorkerAsset", "justBashQuickjsAsset"],
            },
            sqlite: {
                relativePath: "dist/bundle/chunks/sqlite3-worker.mjs",
                variables: [
                    "justBashSqliteWorkerAsset",
                    "justBashSqlPackageAsset",
                    "justBashSqlJsAsset",
                    "justBashSqlWasmAsset",
                ],
            },
        },
        libsqlRelativePath: "index.node",
        ...(menuBarApp === undefined ? {} : { menuBarRelativePath }),
        montyNativeRelativePath: basename(montySource),
        montyWorkerRelativePath: `monty${executableSuffix}`,
        montyWorkerVariables: ["montyWorkerAsset", "montyLicenseAsset"],
        parcelWatcherRelativePath: "watcher.node",
        supervisorGroups,
        tailcatRelativePath: `tailcat${executableSuffix}`,
    };
}

/**
 * Compiles the macOS menu bar app for this target and returns it, or nothing on a platform that
 * has no menu bar. It is built here rather than reused from the host build so that compiling for
 * another macOS architecture embeds an app for that architecture.
 */
function buildMenuBarApp(modulesRoot: string, target: BinaryTarget): string | undefined {
    if (target.platform !== "darwin" && target.platform !== "win32" && target.platform !== "linux")
        return undefined;
    if (process.platform !== target.platform) {
        throw new Error(`Compiling the ${target.platform} status app requires that platform.`);
    }
    const built = Bun.spawnSync({
        cmd: ["node", join("scripts", "build-menu-bar.mjs"), target.key],
        cwd: modulesRoot,
        stdio: ["ignore", "inherit", "inherit"],
    });
    if (!built.success) {
        throw new Error(`Failed to build the menu bar app for ${target.key}.`);
    }
    return join(
        modulesRoot,
        "dist",
        "menuBar",
        "bin",
        `happy-menu-bar-${target.key}${target.platform === "win32" ? ".exe" : ""}`,
    );
}

export function resolveSourceAdapters(target: BinaryTarget): Map<string, SourceAdapter> {
    const adapters = new Map<string, SourceAdapter>();
    const modulesRoot = directPackageRoot("@slopus/happy-agent-modules");
    const libsqlRoot = packageDependencyRoot(
        dependencyRoot("@slopus/happy-agent-modules", "@libsql/client"),
        "libsql",
    );
    const fffRoot = dependencyRoot("@slopus/happy-agent-modules", "@ff-labs/fff-node");
    const ffiRoot = packageDependencyRoot(fffRoot, "ffi-rs");
    const parcelWatcherRoot = dependencyRoot("@slopus/happy-agent-modules", "@parcel/watcher");
    const computeRoot = dependencyRoot(
        "@slopus/happy-agent-modules",
        "@slopus/happy-agent-compute",
    );
    const supervisorRoot = packageDependencyRoot(computeRoot, "@slopus/happy-agent-supervisor");
    const providersRoot = directPackageRoot("@slopus/happy-providers");
    const montyRoot = dependencyRoot("@slopus/happy-agent-modules", "@pydantic/monty");
    const justBashRoot = packageDependencyRoot(computeRoot, "just-bash");
    const justBashChunks = join(justBashRoot, "dist", "bundle", "chunks");

    if (target.platform === "win32") {
        // The pinned compute SDK uses PowerShell for daemon state. Keep its socket
        // naming intact and use the same native bootstrap as the executable cache.
        const helper = join(happyAgentRoot, "scripts", "ensureWindowsPrivateDirectory.ts");
        addAdapter(adapters, join(computeRoot, "dist", "host", "localAgentPaths.js"), {
            name: "Windows private directory permissions",
            required: true,
            adapt(source) {
                const pattern =
                    /^export async function ensurePrivateDirectory\(directory\) \{[^]*?^\}/gm;
                const matches = source.match(pattern);
                if (matches?.length !== 1 || !matches[0]?.includes("powershell.exe")) {
                    throw new Error("The compute private directory setup changed.");
                }
                return source.replace(
                    pattern,
                    () => `export { ensurePrivateDirectory } from ${JSON.stringify(helper)};`,
                );
            },
        });
    }

    addAdapter(
        adapters,
        join(computeRoot, "dist", "processes", "impl", "startProcessTransport.js"),
        {
            name: "Bun compute PTY transport",
            required: true,
            adapt: adaptBunComputePtyTransport,
        },
    );
    addAdapter(
        adapters,
        join(modulesRoot, "dist", "tailcat", "impl", "resolveTailcatExecutable.js"),
        {
            name: "Tailcat executable resolver",
            required: true,
            // An explicit override still wins, so tests can stand in for Tailcat.
            adapt: () =>
                `import { getTailcatExecutable } from ${JSON.stringify(VIRTUAL_ASSETS_MODULE)};
export function resolveTailcatExecutable() {
    const configured = process.env.HAPPY_AGENT_TAILCAT_PATH?.trim();
    return configured === undefined || configured.length === 0 ? getTailcatExecutable() : configured;
}
`,
        },
    );

    addAdapter(adapters, join(parcelWatcherRoot, "index.js"), {
        name: "Parcel watcher native loader",
        required: true,
        adapt: (source) =>
            replaceOnce(
                source,
                "const binding = require(name);",
                `const binding = require(${JSON.stringify(VIRTUAL_ASSETS_MODULE)}).loadParcelWatcherNative();`,
                "Parcel watcher native loader",
            ),
    });
    addAdapter(adapters, join(libsqlRoot, "index.js"), {
        name: "libSQL native loader",
        required: true,
        adapt: (source) =>
            replaceOnce(
                source,
                "return require(`@libsql/${target}`);",
                `return require(${JSON.stringify(VIRTUAL_ASSETS_MODULE)}).loadLibsqlNative();`,
                "libSQL native loader",
            ),
    });
    addAdapter(adapters, join(modulesRoot, "dist", "impl", "images", "getImageProcessor.js"), {
        name: "Bun image processor",
        required: true,
        adapt: () => `import { createBunImageProcessor } from "./createBunImageProcessor.js";
const imageProcessor = createBunImageProcessor();
export async function getImageProcessor() { return imageProcessor; }
`,
    });
    addAdapter(adapters, join(modulesRoot, "dist", "bots", "impl", "loadChiefOfStaffAvatar.js"), {
        name: "Chief of Staff avatar",
        required: true,
        adapt: () =>
            `export { loadChiefOfStaffAvatar } from ${JSON.stringify(VIRTUAL_ASSETS_MODULE)};\n`,
    });
    addAdapter(adapters, join(montyRoot, "native-addon.js"), {
        name: "Monty native loader",
        required: true,
        adapt: () => `import { loadMontyNative } from ${JSON.stringify(VIRTUAL_ASSETS_MODULE)};
const { MontyException, JsMontyException, NativeMountDir, NativePool, NativeSession, _installTelemetryAdapter, MAX_VALUE_DEPTH } = loadMontyNative();
export { MontyException, JsMontyException, NativeMountDir, NativePool, NativeSession, _installTelemetryAdapter, MAX_VALUE_DEPTH };
`,
    });
    addAdapter(adapters, join(montyRoot, "dist", "binary.js"), {
        name: "Monty subprocess resolver",
        required: true,
        adapt: () => `import { existsSync } from "node:fs";
import { getMontyBinary } from ${JSON.stringify(VIRTUAL_ASSETS_MODULE)};
export function platformTriple() { return null; }
export function findMontyBinary(explicit) {
    const configured = explicit ?? process.env.MONTY_BIN;
    if (configured !== undefined) {
        if (!existsSync(configured)) throw new Error(\`monty binary not found: \${configured}\`);
        return configured;
    }
    return getMontyBinary();
}
`,
    });
    addAdapter(adapters, join(modulesRoot, "dist", "monty", "resolveMontyBinary.js"), {
        name: "Owned Python worker resolver",
        required: true,
        adapt: () =>
            `export { findMontyBinary as resolveMontyBinary } from ${JSON.stringify(join(montyRoot, "dist", "binary.js"))};\n`,
    });
    addAdapter(adapters, join(ffiRoot, "index.js"), {
        name: "ffi-rs native loader",
        required: true,
        adapt: (source) => {
            const marker = "const { DataType, createPointer";
            const markerIndex = source.indexOf(marker);
            if (markerIndex < 0) throw new Error("The ffi-rs exports changed.");
            return `const nativeBinding = require(${JSON.stringify(VIRTUAL_ASSETS_MODULE)}).loadFfiRsNative();\n${source.slice(markerIndex)}`;
        },
    });
    // fff ships one bundle, so its resolver is rewritten in place rather than replaced as a file.
    addAdapter(adapters, join(fffRoot, "dist", "index.js"), {
        name: "fff native library resolver",
        required: true,
        adapt: (source) =>
            `import { getFffLibraryPath } from ${JSON.stringify(VIRTUAL_ASSETS_MODULE)};\n${replaceOnce(
                source,
                "function findBinary() {\n",
                "function findBinary() {\n  return getFffLibraryPath();\n",
                "fff native library resolver",
            )}`,
    });
    // The CLI and published compute package can pin distinct supervisor copies.
    // Both must resolve the same embedded helper, including Windows setup.
    for (const root of new Set([
        supervisorRoot,
        directPackageRoot("@slopus/happy-agent-supervisor"),
    ])) {
        addAdapter(adapters, join(root, "dist", "impl", "resolveBinaryForTarget.js"), {
            name:
                root === supervisorRoot
                    ? "supervisor binary resolver"
                    : "CLI supervisor binary resolver",
            required: true,
            adapt: () => `import { existsSync } from "node:fs";
import path from "node:path";
import { getSupervisorBinary } from ${JSON.stringify(VIRTUAL_ASSETS_MODULE)};
export function resolveBinaryForTarget(key, binaryPath) {
    if (binaryPath !== undefined) {
        const explicit = path.resolve(binaryPath);
        if (!existsSync(explicit)) {
            throw new Error(\`Happy agent supervisor binary does not exist: \${explicit}\`);
        }
        return explicit;
    }
    return getSupervisorBinary(key);
}
`,
        });
    }
    addAdapter(
        adapters,
        join(computeRoot, "dist", "supervisor", "resolveSupervisorProtectedPaths.js"),
        {
            name: "supervisor protected paths",
            required: true,
            adapt: (source) => {
                const withoutRequire = source
                    .replace('import { createRequire } from "node:module";\n', "")
                    .replace("const require = createRequire(import.meta.url);\n", "")
                    .replace(
                        '            packageRootFromEntry(require.resolve("@slopus/happy-agent-supervisor")),\n',
                        "",
                    );
                const helperStart = withoutRequire.indexOf("function packageRootFromEntry(entry)");
                const helperEnd = withoutRequire.indexOf("function packageRootFromBinary(binary)");
                if (helperStart < 0 || helperEnd < 0) {
                    throw new Error("The supervisor protected-path resolver changed.");
                }
                return withoutRequire.slice(0, helperStart) + withoutRequire.slice(helperEnd);
            },
        },
    );
    addAdapter(
        adapters,
        join(providersRoot, "dist", "vendors", "claude", "resolveClaudeCodeExecutablePath.js"),
        {
            name: "Claude executable resolver",
            required: true,
            adapt: () =>
                `import { getClaudeExecutable } from ${JSON.stringify(VIRTUAL_ASSETS_MODULE)};\nexport function resolveClaudeCodeExecutablePath() { return getClaudeExecutable(); }\n`,
        },
    );
    addAdapter(
        adapters,
        join(
            dependencyRoot("@slopus/happy-agent-modules", "@slopus/ghostty-wasm"),
            "dist",
            "load-bundled-wasm.node.js",
        ),
        {
            name: "Ghostty WASM loader",
            required: true,
            adapt: () =>
                `import { loadGhosttyWasm } from ${JSON.stringify(VIRTUAL_ASSETS_MODULE)};\nexport async function loadBundledWasm() { return loadGhosttyWasm(); }\n`,
        },
    );
    if (target.platform === "darwin" || target.platform === "win32") {
        addAdapter(adapters, join(modulesRoot, "dist", "menuBar", "impl", "resolveMenuBarApp.js"), {
            name: "menu bar app resolver",
            required: true,
            adapt: () =>
                `export const MENU_BAR_TARGETS = ["darwin-arm64", "darwin-x64", "win32-x64", "linux-arm64", "linux-x64"];\nexport { getMenuBarApp as resolveMenuBarApp } from ${JSON.stringify(VIRTUAL_ASSETS_MODULE)};\n`,
        });
    }
    addAdapter(adapters, join(happyAgentRoot, "dist", "binary", "syncHappyAgentBinaries.js"), {
        name: "Happy Agent programs",
        required: true,
        adapt: () =>
            `export { syncHappyAgentBinaries } from ${JSON.stringify(VIRTUAL_ASSETS_MODULE)};\n`,
    });
    addDocumentationAdapter(adapters);
    addNativeSkillsAdapter(adapters);
    addPermissionPromptAdapter(adapters, modulesRoot);
    addAdapter(adapters, onlyMatchingFile(justBashChunks, /^js-exec-[A-Z0-9]+\.js$/u), {
        name: "just-bash JavaScript worker resolver",
        required: true,
        adapt: (source) => adaptJustBashWorkerUrl(source, "js-exec-worker.js", "javascript"),
    });
    addAdapter(adapters, onlyFileContaining(justBashChunks, "sqlite3 worker not found."), {
        name: "just-bash SQLite worker resolver",
        required: true,
        adapt: adaptJustBashSqliteChunk,
    });
    return adapters;
}

function addNativeSkillsAdapter(adapters: Map<string, SourceAdapter>): void {
    const skillsRoot = join(happyAgentRoot, "dist", "skills");
    // A skill may carry binary supporting files, so contents travel as base64.
    const files = listShippedFiles(skillsRoot).map((path) => ({
        contents: readFileSync(path).toString("base64"),
        relativePath: path.slice(skillsRoot.length + 1),
    }));
    if (files.length === 0) {
        throw new Error("The Happy Agent distribution contains no native skills.");
    }
    addAdapter(adapters, join(happyAgentRoot, "dist", "nativeSkills", "syncHappyAgentSkills.js"), {
        name: "Happy Agent native skills",
        required: true,
        adapt: () =>
            `import { syncHappyAgentNativeSkills } from "./syncHappyAgentNativeSkills.js";\n` +
            `const files = ${JSON.stringify(files)}.map((file) => ({ relativePath: file.relativePath, contents: Buffer.from(file.contents, "base64") }));\n` +
            `export async function syncHappyAgentSkills(happyHome) { await syncHappyAgentNativeSkills(happyHome, files); }\n`,
    });
}

function addDocumentationAdapter(adapters: Map<string, SourceAdapter>): void {
    const docsRoot = join(happyAgentRoot, "dist", "docs");
    const documents = listShippedFiles(docsRoot).map((path) => ({
        contents: readFileSync(path, "utf8"),
        relativePath: path.slice(docsRoot.length + 1),
    }));
    if (documents.length === 0) {
        throw new Error("The Happy Agent distribution contains no documentation.");
    }
    addAdapter(adapters, join(happyAgentRoot, "dist", "documentation", "syncHappyAgentDocs.js"), {
        name: "Happy Agent documentation",
        required: true,
        adapt: () =>
            `import { syncHappyAgentDocumentation } from "./syncHappyAgentDocumentation.js";\n` +
            `const documents = ${JSON.stringify(documents)};\n` +
            `export async function syncHappyAgentDocs(happyHome) { await syncHappyAgentDocumentation(happyHome, documents); }\n`,
    });
}

function listShippedFiles(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true })
        .sort((left, right) => left.name.localeCompare(right.name))
        .flatMap((entry) => {
            const path = join(directory, entry.name);
            if (entry.isDirectory()) return listShippedFiles(path);
            if (entry.isFile()) return [path];
            throw new Error(`The Happy Agent distribution contains an unsafe entry: ${path}`);
        });
}

function adaptBunComputePtyTransport(source: string): string {
    const helper = join(happyAgentRoot, "dist", "binary", "startBunPtyProcessTransport.js");
    const imported = replaceOnce(
        source,
        'import { spawn as spawnPty } from "@lydell/node-pty";\n',
        `import { startBunPtyProcessTransport } from ${JSON.stringify(helper)};\n`,
        "compute PTY import",
    );
    const start = imported.indexOf("function startPtyTransport(");
    const next = imported.indexOf("function toPtyInput(", start);
    if (start < 0 || next < 0) {
        throw new Error("The compute PTY transport source changed.");
    }
    return (
        imported.slice(0, start) +
        `function startPtyTransport(executable, args, options) {\n    return startBunPtyProcessTransport(executable, args, options);\n}\n` +
        imported.slice(next)
    );
}

function renderAssetModule(binaryAssets: BinaryAssets): string {
    const imports = binaryAssets.assets
        .flatMap(({ source, variable }) =>
            source === undefined
                ? []
                : [`import ${variable} from ${JSON.stringify(source)} with { type: "file" };`],
        )
        .join("\n");
    const embedded = (variable: string) => {
        const candidate = binaryAssets.assets.find((asset) => asset.variable === variable);
        if (candidate === undefined) throw new Error(`Unknown embedded asset: ${variable}`);
        return candidate;
    };
    // Every group the binary can unpack, by folder name, so the daemon can claim them at start.
    const identities: string[] = [];
    /** The expression unpacking one group, which also records the folder it unpacks into. */
    const group = (name: string, variables: readonly string[]) => {
        const files: EmbeddedFile[] = variables.map((variable) => {
            const { contents, executable, relativePath, source } = embedded(variable);
            return {
                executable: executable === true,
                relativePath,
                ...(source === undefined ? { contents } : { source }),
            };
        });
        identities.push(embeddedGroupIdentity(name, files));
        const rendered = variables.map((variable) => {
            const candidate = embedded(variable);
            const contents =
                candidate.source === undefined
                    ? `contents: ${JSON.stringify(candidate.contents)}`
                    : `source: ${variable}`;
            return `{ ${contents}, relativePath: ${JSON.stringify(candidate.relativePath)}, executable: ${candidate.executable === true} }`;
        });
        return `materializeEmbeddedFiles(${JSON.stringify(name)}, [${rendered.join(", ")}])`;
    };
    const variablesWhere = (match: (variable: string) => boolean) =>
        binaryAssets.assets.filter((entry) => match(entry.variable)).map((entry) => entry.variable);
    const supervisorCases = Object.entries(binaryAssets.supervisorGroups)
        .map(([key, entry]) => {
            return `case ${JSON.stringify(key)}: return join(${group(`supervisor-${key}`, entry.variables)}, ${JSON.stringify(entry.relativePath)});`;
        })
        .join("\n        ");
    const justBashWorkerCases = Object.entries(binaryAssets.justBashWorkerGroups)
        .map(
            ([kind, entry]) =>
                `case ${JSON.stringify(kind)}: { const root = ${group(`just-bash-${kind}`, entry.variables)}; return { path: join(root, ${JSON.stringify(entry.relativePath)}), root }; }`,
        )
        .join("\n        ");
    const body = `
const require = createRequire(import.meta.url);
const loaded = new Map();
function loadNative(name, unpack, relativePath) {
    const cached = loaded.get(name);
    if (cached !== undefined) return cached;
    const value = require(join(unpack(), relativePath));
    loaded.set(name, value);
    return value;
}
export function loadLibsqlNative() {
    const binding = loadNative("libsql", () => ${group(
        "libsql",
        variablesWhere(
            (variable) => variable === "libsqlAsset" || variable.startsWith("libsqlLicense"),
        ),
    )}, ${JSON.stringify(binaryAssets.libsqlRelativePath)});
    if (typeof binding.statementFinalize !== "function" || typeof binding.rowsClose !== "function") {
        throw new Error("The embedded database binding is missing deterministic disposal. Rebuild Happy Agent with the patched native binding.");
    }
    return binding;
}
export function loadParcelWatcherNative() {
    return loadNative("parcel-watcher", () => ${group("parcel-watcher", ["parcelWatcherAsset", "parcelWatcherLicenseAsset"])}, ${JSON.stringify(binaryAssets.parcelWatcherRelativePath)});
}
export function loadMontyNative() {
    return loadNative("monty-native", () => ${group("monty-native", ["montyNativeAsset"])}, ${JSON.stringify(binaryAssets.montyNativeRelativePath)});
}
export function getMontyBinary() {
    return join(${group("monty-worker", binaryAssets.montyWorkerVariables)}, ${JSON.stringify(binaryAssets.montyWorkerRelativePath)});
}
export function loadFfiRsNative() {
    return loadNative("ffi-rs", () => ${group("ffi-rs", ["ffiAsset"])}, ${JSON.stringify(binaryAssets.ffiRelativePath)});
}
export function getFffLibraryPath() {
    return join(${group(
        "fff",
        variablesWhere((variable) => variable === "fffAsset" || variable === "fffLicenseAsset"),
    )}, ${JSON.stringify(binaryAssets.fffRelativePath)});
}
export function getSupervisorBinary(key) {
    switch (key) {
        ${supervisorCases}
        default: throw new Error(\`Unsupported supervisor target: \${key}\`);
    }
}
export function getTailcatExecutable() {
    return join(${group("tailcat", ["tailcatAsset", "tailcatLicenseAsset"])}, ${JSON.stringify(binaryAssets.tailcatRelativePath)});
}
${
    binaryAssets.menuBarRelativePath === undefined
        ? ""
        : `export function getMenuBarApp() {
    return join(${group("menu-bar", ["menuBarAsset"])}, ${JSON.stringify(binaryAssets.menuBarRelativePath)});
}`
}
export function loadGhosttyWasm() {
    return Uint8Array.from(readFileSync(${binaryAssets.ghosttyVariable})).buffer;
}
export async function loadChiefOfStaffAvatar() {
    return Uint8Array.from(readFileSync(${binaryAssets.chiefOfStaffAvatarVariable}));
}
function justBashWorker(kind) {
    switch (kind) {
        ${justBashWorkerCases}
        default: throw new Error(\`Unsupported just-bash worker: \${kind}\`);
    }
}
export function getJustBashWorker(kind) {
    return justBashWorker(kind).path;
}
export function loadJustBashSqlJs() {
    const cached = loaded.get("just-bash-sql-js");
    if (cached !== undefined) return cached;
    const value = require(join(justBashWorker("sqlite").root, "node_modules/sql.js/dist/sql-wasm.js"));
    loaded.set("just-bash-sql-js", value);
    return value;
}
export function getClaudeExecutable() {
    return join(${group("claude", ["claudeAsset"])}, ${JSON.stringify(binaryAssets.claudeRelativePath)});
}
export async function syncHappyAgentBinaries(happyHome) {
    await syncBinaryAssets(happyHome, ${JSON.stringify(identities)});
}
`;
    const runtime = (file: string) => JSON.stringify(join(happyAgentRoot, file));
    return `${imports}
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { materializeEmbeddedFiles } from ${runtime("scripts/embeddedAssetRuntime.ts")};
import { syncBinaryAssets } from ${runtime("scripts/syncBinaryAssets.ts")};
${body}`;
}

function asset(
    variable: string,
    source: string,
    relativePath: string,
    executable = false,
): EmbeddedAsset {
    if (!existsSync(source)) throw new Error(`Required binary asset is missing: ${source}`);
    return { executable, relativePath, source: realpathSync(source), variable };
}

function generatedAsset(variable: string, contents: string, relativePath: string): EmbeddedAsset {
    return { contents, relativePath, variable };
}

function addAdapter(
    adapters: Map<string, SourceAdapter>,
    path: string,
    adapter: SourceAdapter,
): void {
    if (!existsSync(path)) throw new Error(`Required binary adapter source is missing: ${path}`);
    adapters.set(realpathSync(path), adapter);
}

function addPermissionPromptAdapter(
    adapters: Map<string, SourceAdapter>,
    modulesRoot: string,
): void {
    const promptsRoot = join(modulesRoot, "dist", "auto", "prompts");
    const declarations =
        'const policyTemplate = readFileSync(new URL("../prompts/guardian-policy-template.md", import.meta.url), "utf8");\n' +
        'const policy = readFileSync(new URL("../prompts/guardian-policy.md", import.meta.url), "utf8");';
    const policyTemplate = readFileSync(join(promptsRoot, "guardian-policy-template.md"), "utf8");
    const policy = readFileSync(join(promptsRoot, "guardian-policy.md"), "utf8");

    addAdapter(
        adapters,
        join(modulesRoot, "dist", "auto", "impl", "createPermissionReviewInstructions.js"),
        {
            name: "permission review prompts",
            required: true,
            adapt: (source) =>
                replaceOnce(
                    replaceOnce(
                        source,
                        'import { readFileSync } from "node:fs";\n',
                        "",
                        "permission review file import",
                    ),
                    declarations,
                    `const policyTemplate = ${JSON.stringify(policyTemplate)};\nconst policy = ${JSON.stringify(policy)};`,
                    "permission review prompt declarations",
                ),
        },
    );
}

function directPackageRoot(name: string): string {
    const path = join(happyAgentRoot, "node_modules", ...name.split("/"));
    if (!existsSync(path)) throw new Error(`Happy Agent dependency is missing: ${name}`);
    return realpathSync(path);
}

function dependencyRoot(owner: string, dependency: string): string {
    return packageDependencyRoot(directPackageRoot(owner), dependency);
}

function packageDependencyRoot(ownerRoot: string, dependency: string): string {
    const installed = join(ownerRoot, "node_modules", ...dependency.split("/"));
    if (existsSync(installed)) return realpathSync(installed);
    const ownerRequire = createRequire(join(ownerRoot, "package.json"));
    return packageRootFromEntry(resolveRequired(ownerRequire, dependency), dependency);
}

function packageRootFromEntry(entry: string, expectedName: string): string {
    let current = dirname(realpathSync(entry));
    for (;;) {
        const manifestPath = join(current, "package.json");
        if (existsSync(manifestPath)) {
            const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { name?: unknown };
            if (manifest.name === expectedName) return current;
        }
        const parent = dirname(current);
        if (parent === current) break;
        current = parent;
    }
    throw new Error(`Cannot locate package root for ${expectedName} from ${entry}.`);
}

function resolveRequired(require: Require, specifier: string): string {
    try {
        return realpathSync(require.resolve(specifier));
    } catch (error) {
        throw new Error(`Required binary dependency is missing: ${specifier}`, { cause: error });
    }
}

function onlyMatchingFile(directory: string, pattern: RegExp): string {
    const matches = readdirSync(directory)
        .filter((name) => pattern.test(name))
        .map((name) => join(directory, name));
    if (matches.length !== 1) {
        throw new Error(
            `Expected one file matching ${String(pattern)} in ${directory}, found ${matches.length}.`,
        );
    }
    return realpathSync(matches[0]);
}

function onlyFileContaining(directory: string, search: string): string {
    const matches = readdirSync(directory)
        .filter((name) => name.endsWith(".js"))
        .map((name) => join(directory, name))
        .filter((path) => readFileSync(path, "utf8").includes(search));
    if (matches.length !== 1) {
        throw new Error(
            `Expected one JavaScript file containing ${JSON.stringify(search)} in ${directory}, found ${matches.length}.`,
        );
    }
    return realpathSync(matches[0]);
}

function adaptJustBashWorkerUrl(
    source: string,
    workerFile: string,
    worker: JustBashWorker,
): string {
    const escaped = workerFile.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const expression = new RegExp(
        `[A-Za-z_$][\\w$]*\\(new URL\\("\\./${escaped}",import\\.meta\\.url\\)\\)`,
        "gu",
    );
    const matches = [...source.matchAll(expression)];
    if (matches.length !== 1) {
        throw new Error(`The just-bash ${worker} worker URL changed.`);
    }
    return `import { getJustBashWorker } from ${JSON.stringify(VIRTUAL_ASSETS_MODULE)};\n${source.replace(expression, `getJustBashWorker(${JSON.stringify(worker)})`)}`;
}

function adaptJustBashSqliteChunk(source: string): string {
    const importPattern = /import\s+([A-Za-z_$][\w$]*)\s+from"sql\.js";/gu;
    const importMatches = [...source.matchAll(importPattern)];
    if (importMatches.length !== 1 || importMatches[0]?.[1] === undefined) {
        throw new Error("The just-bash SQLite import changed.");
    }
    source = source.replace(importPattern, `const ${importMatches[0][1]} = loadJustBashSqlJs();`);

    const errorIndex = source.indexOf("sqlite3 worker not found.");
    const start = source.lastIndexOf("function ", errorIndex);
    const end = source.indexOf("}", errorIndex);
    const functionName =
        start < 0 ? undefined : /^function ([A-Za-z_$][\w$]*)/u.exec(source.slice(start))?.[1];
    if (errorIndex < 0 || start < 0 || end < 0 || functionName === undefined) {
        throw new Error("The just-bash SQLite worker resolver changed.");
    }
    source =
        source.slice(0, start) +
        `function ${functionName}(){return getJustBashWorker("sqlite")}` +
        source.slice(end + 1);
    return `import { getJustBashWorker, loadJustBashSqlJs } from ${JSON.stringify(VIRTUAL_ASSETS_MODULE)};\n${source}`;
}

function replaceOnce(source: string, search: string, replacement: string, label: string): string {
    const index = source.indexOf(search);
    if (index < 0 || source.indexOf(search, index + search.length) >= 0) {
        throw new Error(`The ${label} source changed.`);
    }
    return source.slice(0, index) + replacement + source.slice(index + search.length);
}

function realpathIfPresent(path: string): string {
    return existsSync(path) ? realpathSync(path) : path;
}

function variableSuffix(key: BinaryTarget["key"]): string {
    return key
        .split("-")
        .map((part) => part[0]?.toUpperCase() + part.slice(1))
        .join("");
}

if (import.meta.main) void main();
