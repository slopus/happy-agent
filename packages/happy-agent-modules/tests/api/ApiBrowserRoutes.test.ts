import { mkdtemp, rm } from "node:fs/promises";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createRootContext, type Context } from "@steve.kite/stdlib";
import { afterEach, expect, it, vi } from "vitest";

import { ApiModule } from "../../sources/api/ApiModule.js";
import { BrowserModule } from "../../sources/browser/index.js";
import { ConfigModule } from "../../sources/config/index.js";
import { TeamAuthenticationError, withTeamUser } from "../../sources/team/index.js";
import { fakeLauncher } from "../browser/fakeChrome.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function browserApi() {
    const directory = await mkdtemp(join(tmpdir(), "browser-api-"));
    const ctx = createRootContext().named("browser-api-test");
    const subscribe = () => () => undefined;
    const passive = new Proxy({}, { get: () => subscribe }) as never;
    const version = "01991f3a-5c1e-7000-8000-2f9a1b3c4d5e";
    const team = {
        enabled: true,
        onProfileUpdated: subscribe,
        onDraftUpdated: subscribe,
        authenticationMethods: () => [],
        authenticate: async (context: Context, authorization: string) => {
            if (authorization !== "Bearer owner" && authorization !== "Bearer member")
                throw new TeamAuthenticationError();
            return withTeamUser(context, {
                id: "userone",
                authentication: "workos",
                subject: "user_fixture",
                firstName: "Test",
                lastName: null,
                email: "test@example.com",
                isOwner: authorization === "Bearer owner",
                photo: null,
                createdAt: 0,
                updatedAt: 0,
                version,
            });
        },
    };
    const launcher = fakeLauncher();
    const browser = BrowserModule.withLauncher(
        await ConfigModule.load(join(directory, ".happy")),
        launcher,
        { platform: "darwin" },
    );
    // Every collaborator but the few these routes touch is inert; the browser is the last one.
    const args: unknown[] = Array.from({ length: ApiModule.length }, () => passive);
    args[1] = {
        onDefaultModelChanged: subscribe,
        onProviderServiceTiersChanged: subscribe,
        configuration: {
            paths: { tokenPath: join(directory, "token") },
            values: { features: { workspaces: false } },
        },
    };
    args[2] = { subscribe };
    args[11] = { onPending: subscribe, onAppend: subscribe, onToolSpawn: subscribe };
    args[22] = team;
    args[ApiModule.length - 1] = browser;
    const api = new (ApiModule as unknown as new (...values: unknown[]) => ApiModule)(...args);
    await api.beforeStart(ctx, {} as never);
    await api.markReady();
    cleanups.push(async () => {
        await browser.close();
        await api.close();
        await rm(directory, { recursive: true, force: true });
    });

    const call = async (
        method: string,
        path: string,
        options: { authorization?: string; body?: unknown } = {},
    ) => {
        const socket = new Socket();
        cleanups.push(async () => void socket.destroy());
        const request = new IncomingMessage(socket);
        request.method = method;
        request.url = path;
        request.headers = {
            authorization: options.authorization ?? "Bearer owner",
            ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        };
        if (options.body !== undefined) request.push(JSON.stringify(options.body));
        request.push(null);
        const response = new ServerResponse(request);
        const written: Buffer[] = [];
        vi.spyOn(response, "write").mockImplementation((chunk: unknown) => {
            written.push(Buffer.from(chunk as Uint8Array));
            return true;
        });
        const end = vi.spyOn(response, "end").mockImplementation(() => response);
        await api.handleRequest(ctx, request, response);
        const body = end.mock.calls[0]?.[0];
        return {
            status: response.statusCode,
            headers: response.getHeaders(),
            json: () => JSON.parse(String(body)) as Record<string, unknown>,
            written,
            close: () => response.emit("close"),
        };
    };
    return { api, browser, launcher, call };
}

it("serves the browser to its owner and refuses everyone else", async () => {
    const { call } = await browserApi();

    const owner = await call("GET", "/v0/browser");
    expect(owner.status).toBe(200);
    expect(owner.json()).toMatchObject({ browser: { status: "stopped", tabs: [] } });

    const member = await call("GET", "/v0/browser", { authorization: "Bearer member" });
    expect(member.status).toBe(403);
    expect(member.json()).toMatchObject({ code: "forbidden" });
    expect((await call("GET", "/v0/browser", { authorization: "Bearer nobody" })).status).toBe(401);
});

it("runs tabs through the API and refuses non-web addresses", async () => {
    const { call, launcher } = await browserApi();

    const opened = await call("POST", "/v0/browser/tabs", { body: { url: "example.com" } });
    expect(opened.status).toBe(200);
    const { tab } = opened.json() as { tab: { id: string } };
    // The tab opens blank and loads the address once it is dressed as desktop Chrome.
    expect(launcher.launches[0]!.sent("Page.navigate").at(-1)!.params.url).toBe(
        "https://example.com/",
    );
    await vi.waitFor(() => expect(launcher.launches[0]!.sessionOf(tab.id)).toBeDefined());
    await vi.waitFor(async () =>
        expect((await call("POST", `/v0/browser/tabs/${tab.id}/stop`)).status).toBe(200),
    );

    const refused = await call("POST", `/v0/browser/tabs/${tab.id}/navigate`, {
        body: { url: "file:///etc/hosts" },
    });
    expect(refused.status).toBe(400);
    expect(refused.json()).toMatchObject({ code: "invalid_request" });
    expect((await call("POST", "/v0/browser/start", { body: { extra: 1 } })).status).toBe(400);
    expect((await call("DELETE", "/v0/browser/tabs/nothere")).status).toBe(404);
});

it("streams a viewer over HTTP and takes its messages by POST", async () => {
    const { call, browser } = await browserApi();

    const stream = await call("GET", "/v0/browser/stream?name=MacBook");
    expect(stream.status).toBe(200);
    expect(stream.headers["content-type"]).toBe("application/vnd.happy.browser-stream");
    const first = stream.written[0]!;
    expect(first[0]).toBe(1);
    const hello = JSON.parse(first.subarray(5, 5 + first.readUInt32BE(1)).toString()) as {
        type: string;
        viewerId: string;
    };
    expect(hello.type).toBe("hello");
    await vi.waitFor(() => expect(browser.state().status).toBe("running"));

    const sent = await call("POST", `/v0/browser/viewers/${hello.viewerId}/messages`, {
        body: { messages: [{ type: "control" }] },
    });
    expect(sent.status).toBe(204);
    expect(browser.state().controllerId).toBe(hello.viewerId);

    stream.close();
    expect(browser.state().viewers).toEqual([]);
    const gone = await call("POST", `/v0/browser/viewers/${hello.viewerId}/messages`, {
        body: { messages: [] },
    });
    expect(gone.status).toBe(404);
});

it("answers a phone's WebSocket upgrade only for the owner", async () => {
    const { api } = await browserApi();
    const ctx = createRootContext().named("browser-socket-test");

    const refused = await api.prepareBrowserSocket(
        ctx,
        new URL("http://daemon/v0/browser/attach"),
        "Bearer member",
    );
    expect(refused).toMatchObject({ handled: true, rejection: { status: 403 } });
    const unrelated = await api.prepareBrowserSocket(
        ctx,
        new URL("http://daemon/v0/terminals"),
        "Bearer owner",
    );
    expect(unrelated).toEqual({ handled: false });

    const prepared = await api.prepareBrowserSocket(
        ctx,
        new URL("http://daemon/v0/browser/attach?name=iPhone"),
        "Bearer owner",
    );
    if (!("attach" in prepared)) throw new Error("The owner's upgrade was refused.");
    const sent: (string | Uint8Array)[] = [];
    const closed: number[] = [];
    const binding = prepared.attach({
        send: (data) => sent.push(data),
        close: (code) => closed.push(code),
        bufferedAmount: 0,
    });
    expect(JSON.parse(String(sent[0]))).toMatchObject({ type: "hello", protocol: 1 });
    binding.message("{not json");
    expect(JSON.parse(String(sent.at(-1)))).toMatchObject({
        type: "error",
        code: "invalid_request",
    });
    binding.message(undefined);
    expect(closed).toEqual([1003]);
    binding.closed();
});
