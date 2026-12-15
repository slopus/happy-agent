import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";

import { execFileHidden, spawnHidden } from "../../happy-agent/sources/utils/hiddenChildProcess.js";
import { readEndpoint } from "../perf/endpoint.js";

it("publishes only a private endpoint and credential path for the Desktop session gym", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "perf-endpoint-"));
    const manifest = join(scratch, "daemon.json");
    const node = process.env.HAPPY_GYM_NODE ?? "node";
    const env = {
        ...process.env,
        TMPDIR: scratch,
        TEMP: scratch,
        TMP: scratch,
        PERF_HAPPY_HOME: join(scratch, "installation", ".happy"),
        PERF_SCRATCH: scratch,
    };
    const child = spawnHidden(node, ["--import", "tsx", "perf/serve.ts"], {
        env,
        stdio: ["ignore", "ignore", "inherit"],
    });
    const exited = once(child, "exit");
    try {
        const text = await vi.waitFor(() => readFile(manifest, "utf8"), { timeout: 30_000 });
        const endpoint = readEndpoint(text);
        expect(Object.keys(endpoint).sort()).toEqual(["httpUrl", "readyMs", "tokenPath"]);
        expect(endpoint.httpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
        expect(endpoint.readyMs).toBeGreaterThan(0);
        const token = (await readFile(endpoint.tokenPath, "utf8")).trim();
        expect(token.length).toBeGreaterThan(0);
        expect(text).not.toContain(token);
        if (process.platform !== "win32") {
            expect((await stat(manifest)).mode & 0o777).toBe(0o600);
            expect((await stat(endpoint.tokenPath)).mode & 0o077).toBe(0);
        }
        const url = `${endpoint.httpUrl}/v0/bootstrap/desktop`;
        const rejected = await fetch(url, { signal: AbortSignal.timeout(5000) });
        expect(rejected.status).toBe(401);
        await rejected.arrayBuffer();
        const accepted = await fetch(url, {
            headers: { authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(5000),
        });
        expect(accepted.status).toBe(200);
        await accepted.arrayBuffer();
        const { stdout } = await promisify(execFileHidden)(
            node,
            ["--import", "tsx", "perf/benchOpen.ts"],
            {
                env: {
                    ...env,
                    PERF_HTTP_URL: endpoint.httpUrl,
                    PERF_TOKEN: endpoint.tokenPath,
                    PERF_REPEATS: "1",
                },
                timeout: 15_000,
            },
        );
        expect(stdout).toContain("desktop bootstrap");
    } finally {
        const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
        child.kill("SIGTERM");
        try {
            await exited;
        } finally {
            clearTimeout(timer);
            await rm(scratch, { recursive: true, force: true });
        }
    }
}, 60_000);

it("rejects foreign origins and inline credentials before sending a perf request", () => {
    const valid = {
        httpUrl: "http://127.0.0.1:12345",
        readyMs: 1,
        tokenPath: join(tmpdir(), "token"),
    };
    for (const patch of [
        { httpUrl: "https://example.com" },
        { httpUrl: "http://127.0.0.1:0" },
        { httpUrl: "http://127.0.0.1:65536" },
        { tokenPath: "relative" },
        { token: "not-allowed" },
    ]) {
        expect(() => readEndpoint(JSON.stringify({ ...valid, ...patch }))).toThrow();
    }
});
