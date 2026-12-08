import { localAgentSocketPath } from "@slopus/happy-agent-compute";
import { homedir } from "node:os";
import { join } from "node:path";

import { resolveHappyHome } from "./resolveHappyHome.js";

/** Filesystem locations of the local Happy agent daemon. */
export interface HappyDaemonPaths {
    /** The daemon's private state directory, `<happyHome>/agent`. */
    readonly directory: string;
    /** Happy's private root, usually `~/.happy`. */
    readonly happyHome: string;
    /** Where the launcher captures the spawned daemon's stdout and stderr. */
    readonly logPath: string;
    /** Structured runtime and shutdown-step records. */
    readonly observationLogPath: string;
    /** The exact daemon process ID, persisted for status and forced termination. */
    readonly pidPath: string;
    readonly socketPath: string;
    readonly tokenPath: string;
}

export function getHappyDaemonPaths(
    environment: NodeJS.ProcessEnv = process.env,
    homeDirectory: string = homedir(),
): HappyDaemonPaths {
    const happyHome = resolveHappyHome(environment, homeDirectory);
    const directory = join(happyHome, "agent");
    return {
        directory,
        happyHome,
        logPath: join(directory, "daemon.log"),
        observationLogPath: join(directory, "observation", "agent.log"),
        pidPath: join(directory, "daemon.pid"),
        socketPath: localAgentSocketPath(directory),
        tokenPath: join(directory, "token"),
    };
}
