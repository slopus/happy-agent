import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const parent = fileURLToPath(new URL("../.local/", import.meta.url));
let owned: string | undefined;

/** One private directory per test command. Nested runners inherit it until the owner exits. */
export function testEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const inherited = environment.HAPPY_TEST_SCRATCH;
    let scratch = inherited && resolve(inherited).startsWith(parent) ? inherited : owned;
    if (!scratch) {
        mkdirSync(parent, { recursive: true });
        const directory = mkdtempSync(join(parent, "tests-"));
        owned = scratch = directory;
        process.once("exit", () =>
            rmSync(directory, { recursive: true, force: true, maxRetries: 3 }),
        );
    }
    // A fresh directory in the checkout must not look like a working tree of happy-agent.
    const ceilings = new Set(
        (environment.GIT_CEILING_DIRECTORIES ?? "").split(delimiter).filter(Boolean),
    );
    ceilings.add(scratch);
    return {
        ...environment,
        HAPPY_TEST_SCRATCH: scratch,
        TMPDIR: scratch,
        TMP: scratch,
        TEMP: scratch,
        GIT_CEILING_DIRECTORIES: [...ceilings].join(delimiter),
        ...(process.platform === "win32" || environment.SHELL ? {} : { SHELL: "/bin/bash" }),
    };
}
