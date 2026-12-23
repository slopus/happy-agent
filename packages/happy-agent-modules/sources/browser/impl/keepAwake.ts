import type { ChildProcess } from "node:child_process";

import { spawnHidden } from "../../utils/hiddenChildProcess.js";

/**
 * Keeps the Mac from sleeping while someone is watching the browser from elsewhere.
 *
 * A phone watching the browser is not activity the Mac can see, so without this it would idle to
 * sleep under the person's thumb. `caffeinate -i` holds a power assertion against idle sleep only
 * — the display may still turn off — and `-w` ties it to the daemon, so the assertion can never
 * outlive the daemon that took it. Elsewhere this does nothing.
 *
 * Returns the call that releases it.
 */
export function keepAwake(platform: NodeJS.Platform = process.platform): () => void {
    if (platform !== "darwin") return () => undefined;
    let child: ChildProcess | undefined;
    try {
        child = spawnHidden("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], {
            stdio: "ignore",
        });
        child.on("error", () => undefined);
        child.unref();
    } catch {
        return () => undefined;
    }
    return () => {
        if (child?.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        child = undefined;
    };
}
