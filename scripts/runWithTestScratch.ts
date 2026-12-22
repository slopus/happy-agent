import { spawnHidden } from "../packages/happy-agent/sources/utils/hiddenChildProcess.js";
import { testEnvironment } from "./testScratch.js";

const [command, ...args] = process.argv.slice(2);
if (!command) throw new Error("A test command is required.");
// Launch the package manager through Node even on Windows, where pnpm may be a .cmd file.
const manager = command === "pnpm" ? process.env.npm_execpath : undefined;
const child = spawnHidden(
    manager ? process.execPath : command,
    manager ? [manager, ...args] : args,
    {
        env: testEnvironment(),
        stdio: "inherit",
    },
);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => child.kill(signal));
}
child.once("exit", (code) => {
    process.exitCode = code ?? 1;
});
