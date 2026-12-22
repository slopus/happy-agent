import type { Server } from "node:http";
import { once } from "node:events";
import { randomBytes } from "node:crypto";

import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

const portSchema = Type.Integer({ minimum: 1, maximum: 65535 });
const testPath = "happy-plugin-test:";
const testCredential = Type.String({ pattern: "^test\\.[A-Za-z0-9_-]{32}$" });
const testPort = Type.String({ pattern: "^[1-9][0-9]{0,4}$" });

// A test host can run in a different process from the SDK. Both the endpoint and its
// credential must be test-only. A daemon token must never be sent to a TCP listener.
export function pluginHttpTarget({ socketPath, token }: { socketPath: string; token: string }) {
    if (!socketPath.startsWith(testPath)) return { socketPath };
    if (!Value.Check(testCredential, token))
        throw new Error("Expected a plugin test host credential.");
    const suffix = socketPath.slice(testPath.length);
    Value.Assert(testPort, suffix);
    const port = Number(suffix);
    Value.Assert(portSchema, port);
    return { host: "127.0.0.1", port };
}

export function testHostToken(): string {
    return `test.${randomBytes(24).toString("base64url")}`;
}

export async function listenForPluginTests(server: Server): Promise<string> {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test listener port.");
    return `${testPath}${address.port}`;
}
