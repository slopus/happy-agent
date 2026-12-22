import { startDaemonWithListener } from "../dist/main.js";
import { createGymInferenceFromEnvironment } from "../dist/lifecycle/gymInference.js";
import { bindAgentHttpServer } from "../dist/socket/AgentSocket.js";

// Test process only. Keep the standalone runtime's normal token, shutdown and routing.
const daemon = await startDaemonWithListener(
    { happyHome: process.env.HAPPY_HOME_DIR, inference: createGymInferenceFromEnvironment() },
    (prepared) => bindAgentHttpServer(prepared, "127.0.0.1", Number(process.env.HAPPY_SMOKE_PORT)),
);
process.on("SIGTERM", () => {
    void daemon.close().then(
        () => process.exit(0),
        () => process.exit(1),
    );
});
