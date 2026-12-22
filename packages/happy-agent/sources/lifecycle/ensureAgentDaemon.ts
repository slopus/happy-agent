import { ensurePrivateDirectory } from "@slopus/happy-agent-compute";
import type { ChildProcess } from "node:child_process";
import { spawnHidden } from "../utils/hiddenChildProcess.js";
import { open } from "node:fs/promises";
import { homedir } from "node:os";

import {
    HappyAgentClient,
    HAPPY_AGENT_MIN_PROTOCOL_VERSION,
    type HealthResponse,
} from "@slopus/happy-agent-client";
import { loadHappyAgentConfiguration } from "@slopus/happy-agent-modules";
import {
    describeHappyAgentNewerData,
    HAPPY_AGENT_NEWER_DATA_EXIT_CODE,
    happyAgentDataVersionPath,
    readHappyAgentDataVersion,
} from "@slopus/happy-agent-modules/data-version";

import { AGENT_SOCKET_IN_USE_EXIT_CODE } from "../socket/AgentSocketInUseError.js";
import { AgentDaemonError } from "./AgentDaemonError.js";
import { createUnixSocketFetch } from "./createUnixSocketFetch.js";
import { inspectAgentSocket, type AgentSocketDecision } from "./inspectAgentSocket.js";
import { stopUnreachableAgentDaemon } from "./stopUnreachableAgentDaemon.js";
import { daemonLogOffset, readDaemonStartupError } from "./readDaemonStartupError.js";
import {
    daemonSupervisorStatePath,
    describeDaemonExit,
    readDaemonSupervisorState,
} from "./daemonSupervisorState.js";
import {
    readDaemonToken,
    readDaemonTokenIfPresent,
    readOrCreateDaemonToken,
} from "./daemonToken.js";
import { getDaemonIdentity, type AgentDaemonIdentity } from "./getDaemonIdentity.js";
import { getHappyDaemonPaths, type HappyDaemonPaths } from "./getHappyDaemonPaths.js";
import { resolveAgentDaemonProcessCommand } from "./resolveAgentDaemonProcessCommand.js";
import { AGENT_DAEMON_SUPERVISE_ENVIRONMENT } from "./superviseAgentDaemon.js";
import { rotateDaemonLog } from "./rotateDaemonLog.js";
import { stopLocalProtocolServer } from "./stopLocalProtocolServer.js";

const DAEMON_CHILD_STARTUP_TIMEOUT_MS = 60_000;
const DAEMON_CHILD_TERMINATION_TIMEOUT_MS = 2_000;
const DAEMON_RESTART_ATTEMPTS = 20;
/**
 * Quick failures after which a start stops waiting for its crash supervisor. One failure may be
 * transient and the restart may succeed; a second in a row is almost always deterministic, and
 * waiting out the supervisor's full give-up cycle could outlast Desktop's 75-second start limit.
 */
const DAEMON_START_QUICK_FAILURE_LIMIT = 2;
const DAEMON_START_SUPERVISOR_POLL_MS = 500;

export interface AgentDaemonConnection {
    client: HappyAgentClient;
    paths: HappyDaemonPaths;
    token: string;
}

export interface EnsureAgentDaemonOptions {
    confirmRestart?: (request: AgentDaemonRestartRequest) => Promise<boolean>;
    onStatus?: (message: string) => void;
    /**
     * The script a replacement daemon process runs. Defaults to the current executable script;
     * a product that embeds this lifecycle names its own daemon entrypoint here. A compiled
     * Happy Agent binary relaunches itself directly.
     */
    entrypoint?: string;
    /** Test-only: run the daemon inside the calling process instead of spawning one. */
    runInProcess?: boolean;
}

export interface AgentDaemonRestartRequest {
    currentIdentity: AgentDaemonIdentity;
    runningIdentity: AgentDaemonIdentity;
}

/**
 * Connects to the local Happy agent daemon, starting one when none is running.
 *
 * This is the whole boot sequence: observe the daemon's health, match its identity, and spawn or
 * restart the detached daemon process until a matching daemon serves the socket.
 */
export async function ensureAgentDaemon(
    options: EnsureAgentDaemonOptions = {},
): Promise<AgentDaemonConnection> {
    const paths = getHappyDaemonPaths();
    const currentIdentity = getDaemonIdentity();
    await ensurePrivateDirectory(paths.directory);

    let replacedUnreachable = false;
    for (let attempt = 0; attempt < DAEMON_RESTART_ATTEMPTS; attempt += 1) {
        // Look before writing anything: a start that fails on a busy socket must not leave a
        // fresh token beside a daemon that never knew it.
        const decision = await inspectAgentSocket(paths);
        if (decision.kind === "replace") {
            // One replacement per start: a second unreachable listener means something keeps
            // starting them, and stopping it again would only fight it.
            if (replacedUnreachable) {
                throw new AgentDaemonError(
                    `Another Happy Agent that this installation cannot reach started serving ${paths.socketPath}.`,
                    { exitCode: AGENT_SOCKET_IN_USE_EXIT_CODE },
                );
            }
            replacedUnreachable = true;
            await stopUnreachableAgentDaemon(decision);
            console.log(
                `Stopped Happy Agent (PID ${String(decision.pid)}), which this installation could no longer reach.`,
            );
            continue;
        }
        const observed = decision.kind === "connect" ? decision : undefined;
        if (observed !== undefined && daemonVersionsMatch(currentIdentity, observed.health)) {
            return await connectToObservedDaemon(observed, paths);
        }

        if (observed !== undefined) {
            const request: AgentDaemonRestartRequest = {
                currentIdentity,
                runningIdentity: { version: observed.health.version.daemon },
            };
            const shouldRestart = (await options.confirmRestart?.(request)) ?? false;
            if (!shouldRestart) {
                throw new AgentDaemonError("The running daemon does not match this client.", {
                    hint: "Stop the daemon, then try again.",
                });
            }
            options.onStatus?.("Restarting local daemon.");
            await stopLocalProtocolServer(observed.client, paths);
        }

        options.onStatus?.("Starting local daemon.");
        const connection = await startAgentDaemonProcess(paths, options);
        const health = await readHealth(connection.client);
        // Another client may have won the race to start a daemon with a different identity;
        // observe again instead of handing back a connection to the wrong daemon.
        if (health === undefined || !daemonVersionsMatch(currentIdentity, health)) {
            await delay(250);
            continue;
        }
        return connection;
    }
    throw new AgentDaemonError("The local daemon could not be started.", {
        hint: "Another client keeps replacing it. Stop the daemon, then try again.",
    });
}

export async function readTokenIfPresent(tokenPath: string): Promise<string | undefined> {
    return readDaemonTokenIfPresent(tokenPath);
}

async function connectToObservedDaemon(
    observed: Extract<AgentSocketDecision, { kind: "connect" }>,
    paths: HappyDaemonPaths,
): Promise<AgentDaemonConnection> {
    await resolveReadyHealth(observed.client, observed.health);
    return { client: observed.client, paths, token: observed.token };
}

async function startAgentDaemonProcess(
    paths: HappyDaemonPaths,
    options: EnsureAgentDaemonOptions,
): Promise<AgentDaemonConnection> {
    const configuration = await loadHappyAgentConfiguration(paths.happyHome);
    if (configuration.values.feature.team.enabled) {
        throw new AgentDaemonError("Local daemon connections are disabled in team mode.", {
            hint: "Run 'happy-agent run' under the team deployment's process supervisor.",
        });
    }
    // Readiness is authenticated too. The daemon replaces any old token with the configured
    // value before serving health, so use that value from the very first readiness request.
    const token =
        configuration.values.api?.token ?? (await readOrCreateDaemonToken(paths.tokenPath));
    let child: ChildProcess | undefined;
    let logOffset = 0;
    if (options.runInProcess === true) {
        // The runtime import is deferred so lifecycle management never loads the whole agent.
        const { runAgentDaemon } = await import("./runAgentDaemon.js");
        void runAgentDaemon({ persistPid: false }).catch((error: unknown) => {
            options.onStatus?.(
                `Local daemon stopped: ${error instanceof Error ? error.message : String(error)}`,
            );
        });
    } else {
        await rotateDaemonLog(paths.logPath).catch(() => undefined);
        logOffset = await daemonLogOffset(paths.logPath);
        child = await spawnAgentDaemon(paths, options.entrypoint);
    }
    const client = createDaemonClient(paths, token);
    // A freshly spawned native executable may spend several seconds loading and
    // securing its runtime before it can publish the first health response.
    const readinessPolling = new AbortController();
    const readiness = waitForReady(
        client,
        DAEMON_CHILD_STARTUP_TIMEOUT_MS,
        readinessPolling.signal,
        {
            // Only while a crash supervisor is alive to restart the daemon. Windows runs the
            // daemon unsupervised, and a supervisor that stood aside has exited.
            supervised: () =>
                process.platform !== "win32" &&
                child !== undefined &&
                child.exitCode === null &&
                child.signalCode === null,
        },
    );
    try {
        if (child === undefined) {
            await readiness;
        } else {
            await superviseSpawnedDaemon(child, readiness, DAEMON_CHILD_STARTUP_TIMEOUT_MS, {
                describeRefusal: async () =>
                    describeHappyAgentNewerData(
                        await readHappyAgentDataVersion(happyAgentDataVersionPath(paths.directory)),
                    ),
                describeFailure: async () => await readDaemonStartupError(paths.logPath, logOffset),
                describeCrashLoop: async () => {
                    if (process.platform === "win32" || child.pid === undefined) return undefined;
                    const state = await readDaemonSupervisorState(
                        daemonSupervisorStatePath(paths.directory),
                    );
                    if (
                        state === undefined ||
                        state.supervisorPid !== child.pid ||
                        state.quickFailures < DAEMON_START_QUICK_FAILURE_LIMIT ||
                        state.lastExit === undefined
                    ) {
                        return undefined;
                    }
                    return describeDaemonExit(state.lastExit);
                },
            });
        }
    } finally {
        // A start that failed early must not keep polling, and keep this process alive, until
        // the readiness deadline.
        readinessPolling.abort();
    }
    // The daemon may have created its own token when none existed; reread so the connection uses
    // whatever the daemon actually serves.
    const servedToken = await readDaemonToken(paths.tokenPath);
    return {
        client: servedToken === token ? client : createDaemonClient(paths, servedToken),
        paths,
        token: servedToken,
    };
}

function createDaemonClient(paths: HappyDaemonPaths, token: string): HappyAgentClient {
    return new HappyAgentClient({
        endpoint: "http://happy",
        fetch: createUnixSocketFetch(paths.socketPath),
        token,
    });
}

async function readHealth(client: HappyAgentClient): Promise<HealthResponse | undefined> {
    try {
        return await client.getHealth();
    } catch {
        return undefined;
    }
}

async function spawnAgentDaemon(
    paths: HappyDaemonPaths,
    entrypoint: string | undefined,
): Promise<ChildProcess> {
    const command = resolveAgentDaemonProcessCommand(entrypoint);
    if (command === undefined) {
        throw new AgentDaemonError("Cannot locate the Happy agent daemon entrypoint.");
    }

    const log = await open(paths.logPath, "a", 0o600);
    try {
        await log.chmod(0o600);
        const child = spawnHidden(command.executable, command.arguments, {
            // A desktop launch starts in `/`, and anything the daemon runs without its own
            // directory would otherwise start reading from the root of the disk.
            cwd: homedir(),
            detached: true,
            env: daemonLaunchEnvironment(),
            stdio: ["ignore", log.fd, log.fd],
        });
        return child;
    } finally {
        await log.close();
    }
}

/**
 * On macOS and Linux the spawned `run` process becomes a crash supervisor that runs the daemon
 * as its child and restarts it after an unexpected exit. Windows keeps an unsupervised daemon:
 * it has no process groups to stop a supervisor and its stalled child together.
 */
function daemonLaunchEnvironment(): NodeJS.ProcessEnv {
    if (process.platform === "win32") return process.env;
    return { ...process.env, [AGENT_DAEMON_SUPERVISE_ENVIRONMENT]: "1" };
}

export interface SpawnedAgentDaemonProcess {
    /** Present for a real process; a detached one also leads its own process group. */
    readonly pid?: number | undefined;
    readonly exitCode: number | null;
    readonly signalCode: NodeJS.Signals | null;
    kill(signal: NodeJS.Signals): boolean;
    once(
        event: "exit",
        listener: (code: number | null, signal: NodeJS.Signals | null) => void,
    ): unknown;
    removeListener(
        event: "exit",
        listener: (code: number | null, signal: NodeJS.Signals | null) => void,
    ): unknown;
    unref(): void;
}

/**
 * Keeps a replacement child owned until it proves that it can serve the socket. A child that
 * stalls during startup is terminated and reaped instead of becoming an invisible detached daemon
 * that can survive for days.
 */
export async function superviseSpawnedDaemon<Result>(
    child: SpawnedAgentDaemonProcess,
    readiness: Promise<Result>,
    timeoutMs: number,
    options: {
        /** What to tell a person when the daemon refused data a newer release wrote. */
        readonly describeRefusal?: () => Promise<string>;
        /** The daemon's own error, when it printed one, for a start that failed or timed out. */
        readonly describeFailure?: () => Promise<string | undefined>;
        /**
         * Polled while starting: how the daemon last exited once its crash supervisor has seen it
         * fail repeatedly, so the start reports that instead of waiting for the supervisor to give up.
         */
        readonly describeCrashLoop?: () => Promise<string | undefined>;
    } = {},
): Promise<Result> {
    let timer: NodeJS.Timeout | undefined;
    let poll: NodeJS.Timeout | undefined;
    let onExit: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
    try {
        // Naming the reason is best effort: it never delays a failure by more than a second, and
        // a failure to read it still fails the start with the plain message.
        const withReason = async (message: string): Promise<string> => {
            let reason: string | undefined;
            try {
                reason = await Promise.race([
                    options.describeFailure?.() ?? Promise.resolve(undefined),
                    new Promise<undefined>((resolve) => {
                        setTimeout(() => resolve(undefined), 1_000).unref();
                    }),
                ]);
            } catch {
                reason = undefined;
            }
            return reason === undefined
                ? message
                : `${message} Last error in the daemon log: ${reason}`;
        };
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                void withReason("Timed out while starting the local daemon.").then((message) => {
                    reject(new Error(message));
                });
            }, timeoutMs);
            timer.unref();
        });
        const crashLoop = new Promise<never>((_, reject) => {
            const describeCrashLoop = options.describeCrashLoop;
            if (describeCrashLoop === undefined) return;
            let checking = false;
            poll = setInterval(() => {
                if (checking) return;
                checking = true;
                void describeCrashLoop()
                    .catch(() => undefined)
                    .then(async (exit) => {
                        if (exit === undefined) return;
                        if (poll !== undefined) clearInterval(poll);
                        const message = await withReason(
                            `The local daemon failed to start (${exit}, repeatedly).`,
                        );
                        reject(
                            new AgentDaemonError(message, {
                                hint: "Run 'happy-agent status', and see the daemon log for the reason.",
                            }),
                        );
                    })
                    .finally(() => {
                        checking = false;
                    });
            }, DAEMON_START_SUPERVISOR_POLL_MS);
            poll.unref();
        });
        // A crash supervisor exits with a failure only once it has given up on a daemon that
        // keeps failing during startup; waiting out the full timeout after that tells nobody
        // anything. A clean exit is not a failure: the supervisor may have stood aside for a
        // daemon that another start launched, and readiness still decides.
        const failed = new Promise<never>((_, reject) => {
            onExit = (code, signal) => {
                if (code === 0 && signal === null) return;
                if (code === HAPPY_AGENT_NEWER_DATA_EXIT_CODE && signal === null) {
                    // Starting again cannot help; the caller exits with the same status.
                    const fallback = describeHappyAgentNewerData(undefined);
                    void (options.describeRefusal?.() ?? Promise.resolve(fallback))
                        .catch(() => fallback)
                        .then((message) => {
                            reject(
                                new AgentDaemonError(message, {
                                    exitCode: HAPPY_AGENT_NEWER_DATA_EXIT_CODE,
                                }),
                            );
                        });
                    return;
                }
                if (code === AGENT_SOCKET_IN_USE_EXIT_CODE && signal === null) {
                    reject(
                        new AgentDaemonError(
                            "The local daemon could not start because another process already serves its socket.",
                            { exitCode: AGENT_SOCKET_IN_USE_EXIT_CODE },
                        ),
                    );
                    return;
                }
                const exit = signal === null ? `exit code ${String(code)}` : `signal ${signal}`;
                void withReason(`The local daemon failed to start (${exit}).`).then((message) => {
                    reject(
                        new AgentDaemonError(message, {
                            hint: "Run 'happy-agent status', and see the daemon log for the reason.",
                        }),
                    );
                });
            };
            if (child.exitCode !== null || child.signalCode !== null) {
                onExit(child.exitCode, child.signalCode);
            } else {
                child.once("exit", onExit);
            }
        });
        const result = await Promise.race([readiness, timeout, failed, crashLoop]);
        child.unref();
        return result;
    } catch (error) {
        await terminateSpawnedDaemon(child);
        throw error;
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (poll !== undefined) clearInterval(poll);
        if (onExit !== undefined) child.removeListener("exit", onExit);
    }
}

async function terminateSpawnedDaemon(child: SpawnedAgentDaemonProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
        let forceTimer: NodeJS.Timeout | undefined;
        let reapTimer: NodeJS.Timeout | undefined;
        const finish = () => {
            if (forceTimer !== undefined) clearTimeout(forceTimer);
            if (reapTimer !== undefined) clearTimeout(reapTimer);
            child.removeListener("exit", onExit);
            resolve();
        };
        const onExit = () => finish();
        child.once("exit", onExit);
        forceTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
                signalSpawnedDaemon(child, "SIGKILL");
            }
        }, DAEMON_CHILD_TERMINATION_TIMEOUT_MS / 2);
        reapTimer = setTimeout(finish, DAEMON_CHILD_TERMINATION_TIMEOUT_MS);
        forceTimer.unref();
        reapTimer.unref();
        signalSpawnedDaemon(child, "SIGTERM");
    });
}

/**
 * The spawned process may be a crash supervisor whose stalled daemon is its child. Both share
 * the detached process group, so a failed start signals the group and leaves neither behind.
 */
function signalSpawnedDaemon(child: SpawnedAgentDaemonProcess, signal: NodeJS.Signals): void {
    if (process.platform !== "win32" && child.pid !== undefined) {
        try {
            process.kill(-child.pid, signal);
            return;
        } catch {
            // Not a group leader, or already gone; signal the process itself.
        }
    }
    child.kill(signal);
}

export async function waitForReady(
    client: Pick<HappyAgentClient, "getHealth">,
    initialTimeoutMs = 5_000,
    signal?: AbortSignal,
    options: {
        /**
         * Whether a crash supervisor is alive to restart the daemon. While it is, a socket that
         * stops answering mid-start is a restart in progress, not the end: the caller's
         * supervision ends the wait, and `signal` stops the polling. Without this, the backoff
         * between restarts outlasted the short liveness deadline and a daemon failing during
         * startup was reported as "stopped responding", hiding its error. Once it returns false
         * the ordinary deadlines apply again.
         */
        readonly supervised?: () => boolean;
    } = {},
): Promise<HealthResponse> {
    const supervised = options.supervised ?? (() => false);
    let deadline = Date.now() + initialTimeoutMs;
    let observedStarting = false;
    let recoveredAfterStartingFailure = false;
    let wasSupervised = false;
    for (;;) {
        if (supervised()) {
            wasSupervised = true;
        } else {
            // Supervision just ended: nothing will restart this daemon, so whatever serves the
            // socket now, perhaps a daemon another start launched, gets the short liveness window.
            if (wasSupervised) deadline = Date.now() + 5_000;
            wasSupervised = false;
            if (Date.now() >= deadline) break;
        }
        if (signal?.aborted === true) throw new Error("Stopped waiting for the local daemon.");
        let health: HealthResponse;
        try {
            health = await client.getHealth();
        } catch {
            // The socket may not be accepting connections yet.
            if (observedStarting && !recoveredAfterStartingFailure) {
                recoveredAfterStartingFailure = true;
                deadline = Date.now() + 5_000;
            }
            await delay(50);
            continue;
        }
        assertCompatibleProtocol(health);
        if (health.ready) return health;
        observedStarting = true;
        deadline = Date.now() + 5_000;
        await delay(50);
    }

    if (observedStarting) {
        throw new Error("The local daemon stopped responding while it was starting.");
    }
    throw new Error("Timed out while waiting for the local daemon.");
}

async function resolveReadyHealth(
    client: HappyAgentClient,
    health: HealthResponse,
): Promise<HealthResponse> {
    assertCompatibleProtocol(health);
    if (health.ready) return health;
    return waitForReady(client);
}

function assertCompatibleProtocol(health: HealthResponse): void {
    if (health.version.protocol >= HAPPY_AGENT_MIN_PROTOCOL_VERSION) return;
    throw new AgentDaemonError(
        `The running daemon uses protocol ${String(health.version.protocol)}, but this client requires protocol ${String(HAPPY_AGENT_MIN_PROTOCOL_VERSION)} or newer.`,
        { hint: "Update the daemon to a compatible version." },
    );
}

function daemonVersionsMatch(identity: AgentDaemonIdentity, health: HealthResponse): boolean {
    return (
        health.version.protocol >= HAPPY_AGENT_MIN_PROTOCOL_VERSION &&
        health.version.daemon === identity.version
    );
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}
