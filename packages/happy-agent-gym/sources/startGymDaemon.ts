import type { StartHappyAgentDaemonOptions } from "@slopus/happy-agent";
import { startDaemonWithListener, type BindExternalListener } from "../../happy-agent/dist/main.js";
import { bindAgentHttpServer } from "../../happy-agent/dist/socket/AgentSocket.js";

/** Exercise the ordinary standalone API and bearer file on a private ephemeral TCP listener.
 * Team fixtures still use the real team binding and authentication from machine configuration.
 * `bindExternal` replaces how the external transport's listener binds, for tests that need it. */
export async function startGymDaemon(
    options: StartHappyAgentDaemonOptions,
    previousPort = 0,
    bindExternal?: BindExternalListener,
) {
    const daemon = await startDaemonWithListener(
        options,
        (prepared) => bindAgentHttpServer(prepared, "127.0.0.1", previousPort),
        bindExternal,
    );
    if (!daemon.httpUrl || new URL(daemon.httpUrl).hostname !== "127.0.0.1") {
        await daemon.close();
        throw new Error("A gym requires a loopback HTTP listener.");
    }
    return Object.assign(daemon, { httpUrl: daemon.httpUrl });
}
