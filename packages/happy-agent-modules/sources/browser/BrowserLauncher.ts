import type { Readable, Writable } from "node:stream";

import { spawnHidden } from "../utils/hiddenChildProcess.js";
import { findBrowserApplication, type BrowserApplication } from "./impl/findBrowserApplication.js";
import { readMainScreen, type BrowserScreen } from "./impl/readMainScreen.js";

export type { BrowserApplication } from "./impl/findBrowserApplication.js";
export type { BrowserScreen } from "./impl/readMainScreen.js";

export interface BrowserExit {
    readonly code: number | null;
    readonly signal: string | null;
    /** The end of what the browser wrote to standard error, for a crash message. */
    readonly stderr: string;
}

/** One started browser process. */
export interface BrowserLaunch {
    readonly pid: number | undefined;
    /** The DevTools pipe — Chrome reads fd 3 and writes fd 4. Absent for a window launch. */
    readonly pipe: { readonly input: Writable; readonly output: Readable } | undefined;
    readonly exited: Promise<BrowserExit>;
    kill(signal: NodeJS.Signals): void;
}

/**
 * The machine boundary of the personal browser: which browser is installed, what the main screen
 * is, and starting the process.
 *
 * Production always uses `installedBrowserLauncher`. The one other implementation is a test's,
 * given through `BrowserModule.withLauncher`, because real Chrome cannot start inside the agent's
 * own sandbox.
 */
export interface BrowserLauncher {
    application(): Promise<BrowserApplication | undefined>;
    screen(): Promise<BrowserScreen>;
    launch(
        application: BrowserApplication,
        args: readonly string[],
        options: { readonly pipe: boolean },
    ): BrowserLaunch;
}

export const installedBrowserLauncher: BrowserLauncher = {
    application: async () => await findBrowserApplication(),
    screen: async () => await readMainScreen(),
    launch: (application, args, options) => {
        const child = spawnHidden(application.executable, [...args], {
            stdio: options.pipe
                ? ["ignore", "ignore", "pipe", "pipe", "pipe"]
                : ["ignore", "ignore", "pipe"],
            // A window belongs to the person: it survives a daemon restart.
            detached: !options.pipe,
        });
        if (!options.pipe) child.unref();
        let stderr = "";
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => {
            stderr = `${stderr}${chunk}`.slice(-2_000);
        });
        const exited = new Promise<BrowserExit>((resolve) => {
            let settled = false;
            const finish = (code: number | null, signal: string | null, message?: string) => {
                if (settled) return;
                settled = true;
                resolve({ code, signal, stderr: (message ?? stderr).trim() });
            };
            child.once("error", (error) => finish(null, null, error.message));
            child.once("exit", (code, signal) => finish(code, signal));
        });
        return {
            pid: child.pid,
            pipe: options.pipe
                ? {
                      input: child.stdio[3] as Writable,
                      output: child.stdio[4] as Readable,
                  }
                : undefined,
            exited,
            kill: (signal) => {
                if (child.exitCode === null && child.signalCode === null) child.kill(signal);
            },
        };
    },
};
