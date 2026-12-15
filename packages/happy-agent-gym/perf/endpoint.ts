import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute } from "node:path";

const endpoint = Type.Object(
    {
        httpUrl: Type.String({ pattern: "^http://127\\.0\\.0\\.1:[1-9][0-9]{0,4}$" }),
        tokenPath: Type.String(),
        readyMs: Type.Number({ minimum: 0 }),
    },
    { additionalProperties: false },
);

export type PerfEndpoint = Static<typeof endpoint>;

export function readEndpoint(text: string): PerfEndpoint {
    const value: unknown = JSON.parse(text);
    if (!Value.Check(endpoint, value) || !isAbsolute(value.tokenPath)) {
        throw new Error("Invalid local benchmark endpoint.");
    }
    loopbackAddress(value.httpUrl);
    return value;
}

export function loopbackAddress(origin: string) {
    const url = new URL(origin);
    if (
        url.hostname !== "127.0.0.1" ||
        url.protocol !== "http:" ||
        !Number(url.port) ||
        url.origin !== origin
    ) {
        throw new Error("Expected a benchmark listener on 127.0.0.1.");
    }
    return { host: url.hostname, port: Number(url.port) };
}

/** Readiness is published only once the entire private file is visible. */
export async function publishEndpoint(
    path: string,
    value: PerfEndpoint | { carrier: string; token: string; roundTripMs: string },
) {
    const temporary = `${path}.${randomUUID()}`;
    try {
        await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
        await rename(temporary, path);
    } finally {
        await rm(temporary, { force: true });
    }
}
