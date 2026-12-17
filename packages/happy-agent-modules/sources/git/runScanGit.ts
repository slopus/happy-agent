import { promisify } from "node:util";

import { execFileHidden } from "../utils/hiddenChildProcess.js";
import type { GitCommandRunner } from "./GitCommandRunner.js";
import { resolveGitExecutable } from "./resolveGitExecutable.js";

const execFile = promisify(execFileHidden);
const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";
const SCAN_TIMEOUT_MS = 10_000;
const SCAN_OUTPUT_LIMIT = 16 * 1024 * 1024;
export const STRIPPED_ENVIRONMENT = [
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_ASKPASS",
    "GIT_CONFIG",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_COMMON_DIR",
    "GIT_DIR",
    "GIT_EDITOR",
    "GIT_EXTERNAL_DIFF",
    "GIT_EXEC_PATH",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_PROXY_COMMAND",
    "GIT_SSH",
    "GIT_SSH_COMMAND",
    "GIT_TEMPLATE_DIR",
    "GIT_WORK_TREE",
];
const SAFE_CONFIGURATION = [
    "-c",
    "core.fsmonitor=false",
    "-c",
    `core.hooksPath=${NULL_DEVICE}`,
    "-c",
    "diff.external=",
    "-c",
    "credential.helper=",
    "-c",
    "status.submoduleSummary=false",
    "-c",
    "core.untrackedCache=false",
    "-c",
    "maintenance.auto=false",
];

export interface ScanGitResult {
    stdout: string;
    stdoutBytes: Buffer;
    truncated: boolean;
}

export type ScanGitRunner = (options: {
    args: readonly string[];
    cwd: string;
    maximumBytes?: number;
    signal?: AbortSignal;
}) => Promise<ScanGitResult>;

/**
 * Executes a hardened read-only Git invocation.
 *
 * Optional locks, lazy fetches, credentials, hooks, fsmonitor, external diffs, and text conversion
 * are all disabled. Output and time are bounded, and the command receives no interactive terminal.
 */
export async function runScanGit(options: {
    args: readonly string[];
    cwd: string;
    gitCeilingDirectories?: string;
    maximumBytes?: number;
    signal?: AbortSignal;
}): Promise<ScanGitResult> {
    const [command, ...args] = options.args;
    // Only product code supplies these argument lists. Never let an unknown command fall
    // through to a repository alias or a git-* program on PATH.
    if (!command || !SCAN_COMMANDS.has(command)) throw new Error("Unsupported Git scan command.");
    options.signal?.throwIfAborted();
    const git = await resolveGitExecutable();
    const env = scanEnvironment(options.gitCeilingDirectories);
    const prefix = ["-C", options.cwd, "--no-optional-locks", ...SAFE_CONFIGURATION];
    const timeout = AbortSignal.timeout(SCAN_TIMEOUT_MS);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    const maximumBytes = options.maximumBytes ?? SCAN_OUTPUT_LIMIT;
    let scanning = false;
    try {
        // Both status and diff may run a clean or long-lived process filter on modified files.
        // Driver names are repository-specific. Read only the keys and override those drivers.
        if (command === "status" || command === "diff") {
            const keys = await execFile(
                git,
                [...prefix, "config", "--null", "--name-only", "--list"],
                {
                    env,
                    signal,
                    maxBuffer: 1024 * 1024,
                    encoding: "buffer",
                },
            );
            for (const key of new Set(keys.stdout.toString("utf8").split("\0"))) {
                if (!/^filter\..+\.(clean|process|required)$/su.test(key)) continue;
                if (key.includes("=") || key.includes("\uFFFD"))
                    throw new Error("Unsupported Git filter name.");
                prefix.push("-c", `${key}=${key.endsWith(".required") ? "false" : ""}`);
            }
            args.unshift("--ignore-submodules=dirty");
        }
        if (command === "diff" || command === "show")
            args.unshift("--no-ext-diff", "--no-textconv");
        // Resolve Git from the daemon's working directory. Only Git itself enters the checkout.
        scanning = true;
        const result = await execFile(git, [...prefix, command, ...args], {
            encoding: "buffer",
            env,
            signal,
            maxBuffer: Math.max(maximumBytes, 64 * 1024),
        });
        return scanResult(result.stdout, maximumBytes, false);
    } catch (error) {
        options.signal?.throwIfAborted();
        const failure = error as { code?: number | string; stdout?: Buffer; stderr?: Buffer };
        if (timeout.aborted) throw scanGitError("The Git scan timed out.", 1, "", "");
        if (
            scanning &&
            failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" &&
            Buffer.isBuffer(failure.stdout)
        ) {
            return scanResult(failure.stdout, maximumBytes, true);
        }
        const stderr =
            failure.stderr?.toString("utf8") ||
            (error instanceof Error ? error.message : String(error));
        throw scanGitError(
            stderr,
            typeof failure.code === "number" ? failure.code : 1,
            stderr,
            failure.stdout?.subarray(0, maximumBytes).toString("utf8") ?? "",
        );
    }
}

const SCAN_COMMANDS = new Set([
    "cat-file",
    "diff",
    "for-each-ref",
    "hash-object",
    "ls-files",
    "merge-base",
    "rev-list",
    "rev-parse",
    "show",
    "status",
    "symbolic-ref",
]);

function scanResult(bytes: Buffer, maximumBytes: number, truncated: boolean): ScanGitResult {
    const stdoutBytes = bytes.subarray(0, maximumBytes);
    return {
        stdout: stdoutBytes.toString("utf8"),
        stdoutBytes,
        truncated: truncated || bytes.length > maximumBytes,
    };
}

/** Adapts an injected host runner without leaving the execution surface the host configured. */
export function scanGitRunnerFromCommandRunner(runner: GitCommandRunner): ScanGitRunner {
    if (runner.scan !== undefined) return runner.scan;
    return async (options) => {
        const result = await runner.run(options.cwd, options.args, {
            ...(options.maximumBytes === undefined ? {} : { maxOutputBytes: options.maximumBytes }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
        if (result.code !== 0) {
            throw scanGitError(result.stderr, result.code, result.stderr, result.stdout);
        }
        return {
            stdout: result.stdout,
            stdoutBytes: Buffer.from(result.stdout, "utf8"),
            truncated: false,
        };
    };
}

export function gitCommandRunnerFromScanGitRunner(runGit: ScanGitRunner): GitCommandRunner {
    return {
        async run(cwd, args, options = {}) {
            try {
                const result = await runGit({
                    args,
                    cwd,
                    ...(options.maxOutputBytes === undefined
                        ? {}
                        : { maximumBytes: options.maxOutputBytes }),
                    ...(options.signal === undefined ? {} : { signal: options.signal }),
                });
                return { code: 0, stderr: "", stdout: result.stdout };
            } catch (error) {
                const candidate = error as {
                    code?: unknown;
                    stderr?: unknown;
                    stdout?: unknown;
                };
                return {
                    code: typeof candidate.code === "number" ? candidate.code : 1,
                    stderr:
                        typeof candidate.stderr === "string"
                            ? candidate.stderr
                            : error instanceof Error
                              ? error.message
                              : String(error),
                    stdout: typeof candidate.stdout === "string" ? candidate.stdout : "",
                };
            }
        },
        scan: runGit,
    };
}

function scanEnvironment(gitCeilingDirectories?: string): NodeJS.ProcessEnv {
    const environment: NodeJS.ProcessEnv = { ...process.env };
    for (const name of Object.keys(environment)) {
        if (name.toUpperCase().startsWith("GIT_") && name !== "GIT_CEILING_DIRECTORIES")
            delete environment[name];
    }
    environment.GIT_CONFIG_GLOBAL = NULL_DEVICE;
    environment.GIT_ALLOW_PROTOCOL = "";
    environment.GIT_CONFIG_NOSYSTEM = "1";
    environment.GIT_ATTR_NOSYSTEM = "1";
    environment.GIT_TERMINAL_PROMPT = "0";
    environment.GIT_OPTIONAL_LOCKS = "0";
    environment.GIT_NO_LAZY_FETCH = "1";
    environment.GIT_PAGER = "cat";
    if (gitCeilingDirectories !== undefined) {
        environment.GIT_CEILING_DIRECTORIES = gitCeilingDirectories;
    }
    environment.LC_ALL = "C";
    return environment;
}

export function scanGitError(message: string, code: number, stderr: string, stdout: string): Error {
    const error = new Error(
        message.trim() || `Git exited with status ${String(code)}.`,
    ) as Error & {
        code: number;
        stderr: string;
        stdout: string;
    };
    error.code = code;
    error.stderr = stderr;
    error.stdout = stdout;
    return error;
}
