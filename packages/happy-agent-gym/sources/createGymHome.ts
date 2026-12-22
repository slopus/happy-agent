import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, normalize, resolve, sep } from "node:path";

/** A file a scenario starts with: text, bytes, or bytes with a mode that matters. */
export type GymFixture =
    | string
    | Uint8Array
    | { readonly content: string | Uint8Array; readonly mode?: number };

export interface GymHomeOptions {
    /** Files written into the agent's working directory before it starts. */
    readonly files?: Readonly<Record<string, GymFixture>>;
    /** Extra `happy.toml` content, appended after whatever the gym itself configures. */
    readonly config?: string;
    /** The default permission mode for messages whose composer mode does not override it. */
    readonly permissionMode?: "auto" | "full_access";
}

export interface GymHome {
    /** The throwaway folder holding both homes. */
    readonly root: string;
    /** Happy's private root, the folder `startHappyAgent` is pointed at. */
    readonly happyHome: string;
    /** The public Happy folder, where the daemon keeps its user-facing configuration. */
    readonly publicHomePath: string;
    /**
     * The agent's working directory, where fixtures land. It is a sibling of the public home
     * rather than the public home itself, because the daemon seeds starter configuration files
     * into the public home and a workspace must only ever hold what the scenario put there.
     */
    readonly workspacePath: string;
    /** Delete everything this home owns. */
    remove(): Promise<void>;
}

/** Make one throwaway installation under the checkout's ignored scratch folder. */
export async function createGymHome(options: GymHomeOptions = {}): Promise<GymHome> {
    const configured =
        process.env.HAPPY_AGENT_GYM_SCRATCH_DIRECTORY ?? process.env.HAPPY_TEST_SCRATCH;
    const scratch = resolve(configured ?? join(import.meta.dirname, "../../../.local"));
    await mkdir(scratch, { recursive: true });
    const runRoot = await mkdtemp(join(scratch, "r"));
    const root = await mkdtemp(join(runRoot, "i"));
    const happyHome = join(root, ".happy");
    const publicHome = join(root, process.platform === "darwin" ? "Happy" : "happy");
    const configHome = join(publicHome, process.platform === "darwin" ? "Config" : "config");
    const workspacePath = join(root, "workspace");
    await mkdir(workspacePath, { recursive: true });
    await mkdir(configHome, { recursive: true });
    const config = [
        ...(options.permissionMode === undefined
            ? []
            : ["[defaults]", `permission_mode = "${options.permissionMode}"`, ""]),
        ...(options.config === undefined ? [] : [options.config, ""]),
    ].join("\n");
    if (config.trim().length > 0) {
        await writeFile(join(configHome, "happy.toml"), config, "utf8");
    }

    for (const [path, fixture] of Object.entries(options.files ?? {})) {
        const target = resolveFixturePath(workspacePath, path);
        await mkdir(join(target, ".."), { recursive: true });
        const { content, mode } = normalizeFixture(fixture);
        await writeFile(target, content, mode === undefined ? {} : { mode });
    }

    return {
        happyHome,
        publicHomePath: publicHome,
        remove: async () => {
            await rm(root, { force: true, recursive: true });
            await rm(runRoot, { force: true, recursive: true });
        },
        root,
        workspacePath,
    };
}

/** Fixture paths are relative to the working directory, and may not point outside it. */
export function resolveFixturePath(workspacePath: string, path: string): string {
    if (isAbsolute(path)) {
        throw new Error(`A gym fixture path must be relative, but "${path}" is absolute.`);
    }
    const target = resolve(workspacePath, normalize(path));
    if (target !== workspacePath && !target.startsWith(workspacePath + sep)) {
        throw new Error(`A gym fixture path must stay inside the workspace, but "${path}" leaves.`);
    }
    return target;
}

function normalizeFixture(fixture: GymFixture): {
    content: string | Uint8Array;
    mode: number | undefined;
} {
    if (typeof fixture === "string" || fixture instanceof Uint8Array) {
        return { content: fixture, mode: undefined };
    }
    return { content: fixture.content, mode: fixture.mode };
}
