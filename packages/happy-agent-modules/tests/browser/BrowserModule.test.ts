import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createRootContext } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConfigModule } from "../../sources/config/index.js";
import {
    BrowserError,
    BrowserModule,
    type BrowserDaemonMessage,
    type BrowserFrameHeader,
    type BrowserState,
    type BrowserViewerSink,
} from "../../sources/browser/index.js";
import { readMacOSVersion } from "../../sources/browser/impl/completeClientHints.js";
import { fakeJpeg, fakeLauncher, type FakeChrome } from "./fakeChrome.js";

const roots: string[] = [];
const modules: BrowserModule[] = [];

afterEach(async () => {
    await Promise.all(modules.splice(0).map(async (module) => await module.close()));
    await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

const ctx = createRootContext().named("browser-test");

async function browserModule(
    launcher: ReturnType<typeof fakeLauncher>,
    options: { idleShutdownMs?: number } = {},
): Promise<{ module: BrowserModule; config: ConfigModule }> {
    const root = await mkdtemp(join(tmpdir(), "happy-browser-"));
    roots.push(root);
    const config = await ConfigModule.load(join(root, ".happy"));
    const module = BrowserModule.withLauncher(config, launcher, { platform: "darwin", ...options });
    modules.push(module);
    return { module, config };
}

interface RecordedViewer extends BrowserViewerSink {
    readonly messages: BrowserDaemonMessage[];
    readonly frames: { header: BrowserFrameHeader; jpeg: Buffer }[];
    closedWith: string | undefined;
    latest(): BrowserState | undefined;
}

function recordingSink(): RecordedViewer {
    const messages: BrowserDaemonMessage[] = [];
    const frames: { header: BrowserFrameHeader; jpeg: Buffer }[] = [];
    const sink: RecordedViewer = {
        messages,
        frames,
        closedWith: undefined,
        bufferedAmount: 0,
        sendMessage: (message) => messages.push(message),
        sendFrame: (packet) => {
            const buffer = Buffer.from(packet);
            const length = buffer.readUInt32BE(0);
            frames.push({
                header: JSON.parse(buffer.subarray(4, 4 + length).toString()) as BrowserFrameHeader,
                jpeg: buffer.subarray(4 + length),
            });
        },
        close: (reason) => {
            sink.closedWith = reason;
        },
        latest: () => {
            for (let at = messages.length - 1; at >= 0; at -= 1) {
                const message = messages[at]!;
                if (message.type === "browser" || message.type === "hello") return message.browser;
            }
            return undefined;
        },
    };
    return sink;
}

async function runningBrowser(
    options: { restore?: readonly string[]; idleShutdownMs?: number } = {},
) {
    const launcher = fakeLauncher({ restore: options.restore ?? ["https://example.com/"] });
    const { module, config } = await browserModule(launcher, options);
    const sink = recordingSink();
    const viewer = module.openViewer(ctx, "Desktop", sink);
    await vi.waitFor(() => expect(module.state().status).toBe("running"));
    await vi.waitFor(() => expect(module.state().tabs.length).toBeGreaterThan(0));
    const chrome = launcher.launches[0]!;
    const tabId = module.state().activeTabId!;
    await vi.waitFor(() => expect(chrome.sessionOf(tabId)).toBeDefined());
    return { launcher, module, config, sink, viewer, chrome, tabId };
}

function screencastFrame(chrome: FakeChrome, tabId: string, frame: number): void {
    chrome.emit(
        "Page.screencastFrame",
        {
            data: fakeJpeg(2000, 1600).toString("base64"),
            sessionId: frame,
            metadata: { deviceWidth: 1000, deviceHeight: 800, timestamp: frame },
        },
        chrome.sessionOf(tabId),
    );
}

describe("BrowserModule", () => {
    it("reports no browser cleanly when none is installed", async () => {
        const { module } = await browserModule(fakeLauncher({ application: undefined }));

        await expect(module.start(ctx)).rejects.toMatchObject({ code: "browser_unavailable" });
        expect(module.state()).toMatchObject({
            status: "unavailable",
            message: "No browser was found. Install Google Chrome to use the browser in Happy.",
            application: null,
        });
    });

    it("starts headless on the pipe with the real screen and its own private profile", async () => {
        const { chrome, config, sink } = await runningBrowser();

        expect(chrome.pipe).toBe(true);
        expect(chrome.args).toContain("--headless");
        expect(chrome.args).toContain("--remote-debugging-pipe");
        expect(chrome.args).toContain("--disable-blink-features=AutomationControlled");
        expect(chrome.args.some((arg) => arg.startsWith("--remote-debugging-port"))).toBe(false);
        expect(chrome.args).toContain(
            "--screen-info={0,0 3456x2234 devicePixelRatio=2 colorDepth=30 isInternal=true workAreaLeft=0 workAreaTop=76 workAreaRight=0 workAreaBottom=186}",
        );
        // Even a request that leaves before a target is caught carries no HeadlessChrome.
        expect(chrome.args).toContain(
            "--user-agent=Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
        );
        const profile = join(config.browserHome, "profiles", "default");
        expect(chrome.args).toContain(`--user-data-dir=${profile}`);
        expect((await stat(config.browserHome)).mode & 0o777).toBe(0o700);
        expect((await stat(profile)).mode & 0o777).toBe(0o700);
        const preferences = JSON.parse(
            await readFile(join(profile, "Default", "Preferences"), "utf8"),
        ) as Record<string, Record<string, unknown> | boolean>;
        expect(preferences.credentials_enable_service).toBe(false);
        expect(preferences.profile).toMatchObject({ password_manager_enabled: false });
        expect(sink.messages[0]).toMatchObject({ type: "hello", protocol: 1 });
    });

    it("dresses every page as the windowed Chrome it is before any script runs, without Runtime.enable", async () => {
        const { chrome, module } = await runningBrowser();
        const tabId = (await module.newTab(ctx, { url: "example.org" })).tab.id;
        const sessionId = await vi.waitFor(() => {
            const session = chrome.sessionOf(tabId);
            expect(
                chrome.sent("Runtime.runIfWaitingForDebugger").map((c) => c.sessionId),
            ).toContain(session);
            return session!;
        });

        const onSession = chrome.commands.filter((command) => command.sessionId === sessionId);
        const order = onSession.map((command) => command.method);
        const userAgent = onSession.find((c) => c.method === "Emulation.setUserAgentOverride")!;
        expect(userAgent.params.userAgent).toContain("Chrome/158.0.0.0");
        expect(userAgent.params.userAgent).not.toContain("HeadlessChrome");
        expect(userAgent.params.userAgentMetadata).toMatchObject({
            brands: [
                { brand: "Google Chrome", version: "158" },
                { brand: "Chromium", version: "158" },
                { brand: "Not=A?Brand", version: "24" },
            ],
            fullVersionList: [
                { brand: "Google Chrome", version: "158.0.8127.108" },
                { brand: "Chromium", version: "158.0.8127.108" },
                { brand: "Not=A?Brand", version: "24.0.0.0" },
            ],
            platform: "macOS",
            platformVersion: await readMacOSVersion("darwin"),
            mobile: false,
        });
        // Chrome leaves these empty under `--user-agent`; a windowed Chrome would send them.
        expect(userAgent.params.userAgentMetadata).toMatchObject({
            architecture: expect.stringMatching(/^(arm|x86)$/) as unknown,
            bitness: "64",
            platformVersion: expect.stringMatching(/^\d+(\.\d+)+$/) as unknown,
        });
        expect(order.indexOf("Runtime.addBinding")).toBeLessThan(
            order.indexOf("Page.addScriptToEvaluateOnNewDocument"),
        );
        expect(order.indexOf("Page.addScriptToEvaluateOnNewDocument")).toBeLessThan(
            order.indexOf("Runtime.runIfWaitingForDebugger"),
        );
        expect(chrome.sent("Runtime.enable")).toEqual([]);
        // Client hints come from a secure page Chrome answers itself, never from the network.
        const [probe] = chrome.sent("Fetch.enable");
        expect(probe!.params).toEqual({
            patterns: [{ urlPattern: "https://client-hints.invalid/" }],
        });
        expect(chrome.sent("Fetch.fulfillRequest").map((c) => c.sessionId)).toEqual([
            probe!.sessionId,
        ]);
        // The tab opens blank and loads its address only once it is dressed, so even its first
        // request carries the desktop User-Agent and Client Hints.
        expect(chrome.sent("Target.createTarget").at(-1)!.params.url).toBe("about:blank");
        expect(chrome.sent("Page.navigate").map((c) => [c.sessionId, c.params.url])).toEqual([
            [probe!.sessionId, "https://client-hints.invalid/"],
            [sessionId, "https://example.org/"],
        ]);
        expect(order.indexOf("Runtime.runIfWaitingForDebugger")).toBeLessThan(
            order.indexOf("Page.navigate"),
        );
    });

    it("reloads a tab Chrome restored before it could be dressed", async () => {
        const { chrome, tabId } = await runningBrowser({ restore: ["https://example.com/"] });
        await vi.waitFor(() =>
            expect(chrome.sent("Page.reload").map((c) => c.sessionId)).toContain(
                chrome.sessionOf(tabId),
            ),
        );
    });

    it("shows Chrome the tab it streams after a restore, so the screencast is not blank", async () => {
        const { chrome, tabId } = await runningBrowser({
            restore: ["https://example.com/a", "https://example.com/b"],
        });
        // Chrome paints only the tab it shows; the one it restored as shown may be another.
        expect(chrome.sent("Target.activateTarget").at(-1)!.params).toEqual({ targetId: tabId });
        await vi.waitFor(() =>
            expect(chrome.sent("Page.startScreencast").at(-1)?.sessionId).toBe(
                chrome.sessionOf(tabId),
            ),
        );
    });

    it("streams a new active tab once, even when its attach races the activation", async () => {
        const { chrome, module } = await runningBrowser();
        // Activation takes long enough for the new tab's attach to switch the screencast in the
        // meantime, and that switch is still stopping the old one when activation goes on.
        const later = (ms: number) => async () =>
            await new Promise((resolve) => setTimeout(() => resolve(undefined), ms));
        chrome.handlers.set("Target.activateTarget", later(30));
        chrome.handlers.set("Page.stopScreencast", later(40));
        for (let round = 0; round < 5; round += 1) {
            const { tab } = await module.newTab(ctx, {
                url: `https://example.org/${String(round)}`,
                activate: true,
            });
            await vi.waitFor(() =>
                expect(chrome.sent("Page.startScreencast").at(-1)?.sessionId).toBe(
                    chrome.sessionOf(tab.id),
                ),
            );
        }
        // Chrome refuses a second screencast on a tab; none was ever asked for.
        const live = new Set<string>();
        for (const command of chrome.commands) {
            const session = command.sessionId ?? "";
            if (command.method === "Page.stopScreencast") live.delete(session);
            if (command.method !== "Page.startScreencast") continue;
            expect(live.has(session)).toBe(false);
            live.add(session);
        }
    });

    it("shows the tab that was shown before a restart, not a blank one", async () => {
        const urls = ["https://example.com/a", "https://example.com/b", "about:blank"];
        const first = await runningBrowser({ restore: urls });
        const a = first.module.state().tabs.find((tab) => tab.url === urls[0])!;
        await first.module.activateTab(ctx, a.id);
        await first.module.stop(ctx);
        const launcher = fakeLauncher({ restore: urls });
        const module = BrowserModule.withLauncher(first.config, launcher, { platform: "darwin" });
        modules.push(module);

        await module.start(ctx);

        const state = module.state();
        expect(state.tabs.find((tab) => tab.id === state.activeTabId)?.url).toBe(urls[0]);
    });

    it("opens the saved tabs when Chrome restored none", async () => {
        const first = await runningBrowser({ restore: ["https://example.com/a"] });
        await first.module.stop(ctx);
        const launcher = fakeLauncher({ restore: [] });
        const module = BrowserModule.withLauncher(first.config, launcher, { platform: "darwin" });
        modules.push(module);

        await module.start(ctx);

        expect(launcher.launches[0]!.sent("Page.navigate").map((c) => c.params.url)).toContain(
            "https://example.com/a",
        );
    });

    it("keeps at most two frames in flight per viewer and always delivers the newest", async () => {
        const { chrome, sink, viewer, tabId } = await runningBrowser();
        viewer.message({ type: "viewport", width: 1000, height: 800, deviceScaleFactor: 2 });
        // The screencast follows the largest viewer, in device pixels.
        await vi.waitFor(() =>
            expect(chrome.sent("Page.startScreencast").at(-1)!.params).toMatchObject({
                format: "jpeg",
                maxWidth: 2000,
                maxHeight: 1600,
            }),
        );

        for (const frame of [1, 2, 3, 4]) screencastFrame(chrome, tabId, frame);
        // The first frame goes out at once; of the three behind it only the newest is kept.
        await vi.waitFor(() =>
            expect(sink.frames.map((frame) => frame.header.timestamp)).toEqual([1_000, 4_000]),
        );
        expect(sink.frames[1]!.header).toMatchObject({
            tabId,
            width: 2000,
            height: 1600,
            viewportWidth: 1000,
            viewportHeight: 800,
        });
        // Chrome is not asked for more while the only viewer is saturated.
        const acks = chrome.sent("Page.screencastFrameAck").length;
        expect(acks).toBe(1);

        viewer.message({ type: "ack", frameId: sink.frames[0]!.header.frameId });
        await vi.waitFor(() => expect(chrome.sent("Page.screencastFrameAck").length).toBe(2));
        screencastFrame(chrome, tabId, 5);
        await vi.waitFor(() => expect(sink.frames.length).toBe(3));
    });

    it("maps frame-relative input to page coordinates and makes the sender the controller", async () => {
        const { chrome, module, sink, viewer, tabId } = await runningBrowser();
        const phone = recordingSink();
        module.openViewer(ctx, "Phone", phone);
        viewer.message({ type: "viewport", width: 1000, height: 800, deviceScaleFactor: 2 });
        await vi.waitFor(() =>
            expect(chrome.sent("Page.startScreencast").at(-1)!.params.maxWidth).toBe(2000),
        );
        screencastFrame(chrome, tabId, 1);
        await vi.waitFor(() => expect(sink.frames.length).toBe(1));

        viewer.message({
            type: "mouse",
            action: "down",
            x: 0.5,
            y: 0.25,
            button: "left",
            clickCount: 1,
        });
        viewer.message({ type: "mouse", action: "move", x: 0.6, y: 0.25 });
        viewer.message({
            type: "key",
            action: "down",
            key: "a",
            code: "KeyA",
            keyCode: 65,
            modifiers: 4,
        });
        viewer.message({ type: "key", action: "down", key: "Enter", code: "Enter", keyCode: 13 });
        viewer.message({ type: "text", text: "Привет 👋" });

        await vi.waitFor(() => expect(chrome.sent("Input.insertText").length).toBe(1));
        const [down, move] = chrome.sent("Input.dispatchMouseEvent");
        expect(down!.params).toMatchObject({
            type: "mousePressed",
            x: 500,
            y: 200,
            button: "left",
            buttons: 1,
        });
        expect(move!.params).toMatchObject({
            type: "mouseMoved",
            x: 600,
            button: "left",
            buttons: 1,
        });
        const [selectAll, enter] = chrome.sent("Input.dispatchKeyEvent");
        expect(selectAll!.params).toMatchObject({
            type: "rawKeyDown",
            commands: ["selectAll"],
            windowsVirtualKeyCode: 65,
        });
        expect(selectAll!.params.text).toBeUndefined();
        expect(enter!.params).toMatchObject({
            type: "keyDown",
            text: "\r",
            windowsVirtualKeyCode: 13,
        });
        expect(chrome.sent("Input.insertText")[0]!.params.text).toBe("Привет 👋");
        await vi.waitFor(() => {
            const state = phone.latest()!;
            expect(state.controllerId).toBe(viewer.id);
            expect(state.viewers.find((each) => each.id === viewer.id)!.controlling).toBe(true);
        });
    });

    it("shows every viewer the new size after a hand-off, even when Chrome paints nothing", async () => {
        const { chrome, module, sink: phone, viewer: phoneViewer, tabId } = await runningBrowser();
        phoneViewer.message({ type: "viewport", width: 402, height: 672, deviceScaleFactor: 3 });
        phoneViewer.message({ type: "control" });
        screencastFrame(chrome, tabId, 1);
        await vi.waitFor(() => expect(phone.frames.length).toBeGreaterThan(0));
        await new Promise((resolve) => setTimeout(resolve, 600));
        // The phone has drawn everything it was sent.
        for (const frame of phone.frames)
            phoneViewer.message({ type: "ack", frameId: frame.header.frameId });
        const captures = chrome.sent("Page.captureScreenshot").length;
        const phoneBefore = phone.frames.length;

        // The page is still: Chrome sends no frame for the resize, as it may not.
        const desk = recordingSink();
        const deskViewer = module.openViewer(ctx, "Desk", desk);
        deskViewer.message({ type: "viewport", width: 1200, height: 800, deviceScaleFactor: 1 });
        deskViewer.message({ type: "control" });

        await vi.waitFor(() => expect(desk.frames.at(-1)?.header.viewportWidth).toBe(1200));
        await vi.waitFor(() => expect(phone.frames.length).toBeGreaterThan(phoneBefore));
        expect(phone.frames.at(-1)!.header.viewportWidth).toBe(1200);
        expect(chrome.sent("Page.captureScreenshot").length).toBeGreaterThan(captures);
    });

    it("keeps a viewer whose frame cannot be scaled, and sends that frame as it is", async () => {
        const { chrome, sink, viewer, tabId } = await runningBrowser();
        viewer.message({ type: "viewport", width: 400, height: 320, deviceScaleFactor: 1 });
        // Five times wider than the viewer, and not a JPEG sharp can decode.
        screencastFrame(chrome, tabId, 1);
        await vi.waitFor(() => expect(sink.frames).toHaveLength(1));
        expect(sink.frames[0]!.header).toMatchObject({ width: 2000, height: 1600 });
        expect(sink.closedWith).toBeUndefined();
    });

    it("never shows a frame after a newer one, even when it was cropped late", async () => {
        const { chrome, sink, viewer, tabId } = await runningBrowser();
        viewer.message({ type: "viewport", width: 390, height: 700, deviceScaleFactor: 2 });
        await vi.waitFor(() =>
            expect(chrome.sent("Emulation.setDeviceMetricsOverride")).toHaveLength(1),
        );
        const sharp = (await import("sharp")).default;
        const jpeg = async (width: number) =>
            (
                await sharp({
                    create: { width, height: 1400, channels: 3, background: "#ffffff" },
                })
                    .jpeg()
                    .toBuffer()
            ).toString("base64");
        const session = chrome.sessionOf(tabId);
        const [wide, narrow] = [await jpeg(1000), await jpeg(780)];
        // The first shows the whole window and must be cropped; the second needs nothing and is
        // ready first. A stale picture last would stay on screen while the page is still.
        chrome.emit(
            "Page.screencastFrame",
            {
                data: wide,
                sessionId: 1,
                metadata: { deviceWidth: 500, deviceHeight: 700, timestamp: 1 },
            },
            session,
        );
        chrome.emit(
            "Page.screencastFrame",
            {
                data: narrow,
                sessionId: 2,
                metadata: { deviceWidth: 390, deviceHeight: 700, timestamp: 2 },
            },
            session,
        );
        await vi.waitFor(() => expect(sink.frames.at(-1)?.header.timestamp).toBe(2000));
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(sink.frames.map((frame) => frame.header.timestamp)).toEqual([2000]);
    });

    it("resizes the window one viewport at a time, ending at the latest", async () => {
        const { chrome, viewer } = await runningBrowser();
        await vi.waitFor(() =>
            expect(chrome.sent("Browser.setWindowBounds").length).toBeGreaterThan(0),
        );
        const before = chrome.sent("Browser.setWindowBounds").length;
        for (const width of [700, 800, 900, 1000, 1100])
            viewer.message({ type: "viewport", width, height: 700, deviceScaleFactor: 2 });
        await vi.waitFor(() =>
            expect(chrome.sent("Browser.setWindowBounds").at(-1)!.params.bounds).toMatchObject({
                width: 1100,
            }),
        );
        await new Promise((resolve) => setTimeout(resolve, 200));
        const burst = chrome.sent("Browser.setWindowBounds").slice(before);
        // Overlapping resizes could finish out of order; a burst collapses into the newest.
        expect(burst.length).toBeLessThanOrEqual(2);
        expect(burst.at(-1)!.params.bounds).toMatchObject({ width: 1100 });
    });

    it("narrows the page, not the window, for a viewer narrower than any Chrome window", async () => {
        const { chrome, sink, viewer, tabId } = await runningBrowser();
        viewer.message({ type: "viewport", width: 390, height: 700, deviceScaleFactor: 2 });
        await vi.waitFor(() =>
            expect(chrome.sent("Emulation.setDeviceMetricsOverride").at(-1)?.params).toEqual({
                width: 390,
                height: 700,
                deviceScaleFactor: 0,
                mobile: false,
            }),
        );
        expect(chrome.sent("Browser.setWindowBounds").at(-1)!.params.bounds).toMatchObject({
            width: 500,
        });

        // Chrome sends the whole 500-wide window; viewers get the page at its top left.
        const sharp = (await import("sharp")).default;
        const window = await sharp({
            create: { width: 1000, height: 1400, channels: 3, background: "#ffffff" },
        })
            .jpeg()
            .toBuffer();
        chrome.emit(
            "Page.screencastFrame",
            {
                data: window.toString("base64"),
                sessionId: 1,
                metadata: { deviceWidth: 500, deviceHeight: 700, timestamp: 1 },
            },
            chrome.sessionOf(tabId),
        );
        await vi.waitFor(() =>
            expect(sink.frames.at(-1)?.header).toMatchObject({
                width: 780,
                height: 1400,
                viewportWidth: 390,
                viewportHeight: 700,
            }),
        );

        viewer.message({ type: "viewport", width: 1000, height: 700, deviceScaleFactor: 2 });
        await vi.waitFor(() =>
            expect(chrome.sent("Emulation.clearDeviceMetricsOverride")).toHaveLength(1),
        );
        expect(chrome.sent("Browser.setWindowBounds").at(-1)!.params.bounds).toMatchObject({
            width: 1000,
        });
    });

    it("answers copy from the page's selection", async () => {
        const { sink, viewer } = await runningBrowser();
        viewer.message({ type: "copy", requestId: "r1" });
        await vi.waitFor(() =>
            expect(sink.messages).toContainEqual({ type: "clipboard", requestId: "r1", text: "" }),
        );
    });

    it("refuses addresses that are not web pages and searches for plain text", async () => {
        const { chrome, module, tabId } = await runningBrowser();
        for (const url of [
            "file:///etc/passwd",
            "chrome://settings",
            "javascript:alert(1)",
            "devtools://x",
        ])
            await expect(module.navigate(ctx, tabId, url)).rejects.toMatchObject({
                code: "invalid_request",
            });
        await module.navigate(ctx, tabId, "how do passkeys work");
        await module.navigate(ctx, tabId, "news.ycombinator.com");
        const tabSession = chrome.sessionOf(tabId);
        const pages = chrome.sent("Page.navigate").filter((c) => c.sessionId === tabSession);
        expect(pages.map((c) => c.params.url)).toEqual([
            "https://www.google.com/search?q=how%20do%20passkeys%20work",
            "https://news.ycombinator.com/",
        ]);
    });

    it("turns a JavaScript dialog into a question and returns the answer to the page", async () => {
        const { chrome, module, tabId } = await runningBrowser();
        chrome.emit(
            "Page.javascriptDialogOpening",
            {
                url: "https://example.com/",
                message: "Leave?",
                type: "confirm",
                hasBrowserHandler: true,
            },
            chrome.sessionOf(tabId),
        );
        const prompt = await vi.waitFor(() => {
            const [first] = module.state().prompts;
            expect(first).toMatchObject({
                type: "dialog",
                dialog: "confirm",
                message: "Leave?",
                tabId,
            });
            return first!;
        });

        await module.answerPrompt(ctx, prompt.id, { accept: true });

        expect(chrome.sent("Page.handleJavaScriptDialog")[0]).toMatchObject({
            params: { accept: true },
            sessionId: chrome.sessionOf(tabId),
        });
        expect(module.state().prompts).toEqual([]);
        await expect(module.answerPrompt(ctx, prompt.id, { accept: true })).rejects.toBeInstanceOf(
            BrowserError,
        );
    });

    it("offers a <select> popup to the viewer and applies the choice in the isolated world", async () => {
        const { chrome, module, tabId } = await runningBrowser();
        chrome.emit(
            "Runtime.bindingCalled",
            {
                name: "__happyReport",
                executionContextId: 77,
                payload: JSON.stringify({
                    type: "select",
                    selectId: 3,
                    selectedIndex: 0,
                    options: [
                        { label: "One", value: "1", disabled: false, group: null },
                        { label: "Two", value: "2", disabled: false, group: null },
                    ],
                }),
            },
            chrome.sessionOf(tabId),
        );
        const prompt = await vi.waitFor(() => {
            const [first] = module.state().prompts;
            expect(first).toMatchObject({ type: "select", selectedIndex: 0 });
            return first!;
        });

        await module.answerPrompt(ctx, prompt.id, { index: 1 });

        expect(chrome.sent("Runtime.evaluate").at(-1)).toMatchObject({
            params: { expression: "globalThis.__happyChoose(3, 1)", contextId: 77 },
        });
    });

    it("tells viewers when an editable field is focused, with its frame's origin", async () => {
        const { chrome, sink, tabId } = await runningBrowser();
        chrome.emit(
            "Runtime.bindingCalled",
            {
                name: "__happyReport",
                executionContextId: 12,
                payload: JSON.stringify({
                    type: "focus",
                    editable: true,
                    inputType: "password",
                    inputMode: null,
                    autocomplete: "current-password",
                    origin: "https://accounts.example.com",
                }),
            },
            chrome.sessionOf(tabId),
        );
        await vi.waitFor(() =>
            expect(sink.messages).toContainEqual({
                type: "focus",
                tabId,
                editable: true,
                inputType: "password",
                inputMode: null,
                autocomplete: "current-password",
                origin: "https://accounts.example.com",
            }),
        );
    });

    it("binds each new document's isolated world, since Chrome binds only worlds that exist", async () => {
        const { chrome, tabId } = await runningBrowser();
        const sessionId = chrome.sessionOf(tabId);
        /** What the session was sent from naming the frame's world onwards. */
        const connection = (frameId: string) => {
            const onSession = chrome.commands.filter((c) => c.sessionId === sessionId);
            const at = onSession.findIndex(
                (c) => c.method === "Page.createIsolatedWorld" && c.params.frameId === frameId,
            );
            return at < 0 ? [] : onSession.slice(at, at + 3).map((c) => [c.method, c.params]);
        };
        const connected = (frameId: string) => [
            ["Page.createIsolatedWorld", { frameId, worldName: "happy" }],
            ["Runtime.addBinding", { name: "__happyReport", executionContextName: "happy" }],
            [
                "Runtime.evaluate",
                { expression: "globalThis.__happyStart?.()", contextId: 900, returnByValue: true },
            ],
        ];
        // The document the tab opened with, which never reports `frameNavigated`.
        await vi.waitFor(() => expect(connection(tabId)).toEqual(connected(tabId)));
        chrome.emit(
            "Page.frameNavigated",
            { frame: { id: "child-frame", parentId: tabId, url: "https://example.org/frame" } },
            sessionId,
        );
        await vi.waitFor(() => expect(connection("child-frame")).toEqual(connected("child-frame")));
        expect(chrome.sent("Runtime.enable")).toEqual([]);
    });

    it("sets an uploaded file on the page's file chooser", async () => {
        const { chrome, module, tabId } = await runningBrowser();
        chrome.emit(
            "Page.fileChooserOpened",
            { frameId: tabId, mode: "selectSingle", backendNodeId: 42 },
            chrome.sessionOf(tabId),
        );
        const prompt = await vi.waitFor(() => {
            const [first] = module.state().prompts;
            expect(first).toMatchObject({ type: "file", multiple: false });
            return first!;
        });
        const upload = await module.upload(
            ctx,
            "../../report.pdf",
            (async function* () {
                yield Buffer.from("%PDF-1.7");
            })(),
        );
        expect(upload).toMatchObject({ name: "report.pdf", size: 8 });

        await module.answerPrompt(ctx, prompt.id, { uploadIds: [upload.id] });

        const [set] = chrome.sent("DOM.setFileInputFiles");
        expect(set!.params.backendNodeId).toBe(42);
        expect(String((set!.params.files as string[])[0])).toMatch(
            /uploads\/[a-z0-9]+\/report\.pdf$/,
        );
    });

    it("makes a popup an ordinary tab and shows it", async () => {
        const { chrome, module, tabId } = await runningBrowser();
        const popupId = chrome.openPopup(tabId, "https://accounts.google.com/o/oauth2");
        await vi.waitFor(() => expect(module.state().activeTabId).toBe(popupId));
        expect(module.state().tabs.find((tab) => tab.id === popupId)!.openerId).toBe(tabId);

        chrome.targets.delete(popupId);
        chrome.emit("Target.targetDestroyed", { targetId: popupId });
        await vi.waitFor(() => expect(module.state().activeTabId).toBe(tabId));
    });

    it("restarts a crashed browser while someone watches, and says so", async () => {
        const { launcher, module, chrome } = await runningBrowser();

        chrome.exit({ signal: "SIGSEGV" });

        await vi.waitFor(() =>
            expect(module.state().crash).toMatchObject({
                message: "The browser was stopped by SIGSEGV.",
                restarting: true,
            }),
        );
        expect(module.state().status).toBe("starting");
        await vi.waitFor(() => expect(module.state().status).toBe("running"), { timeout: 5_000 });
        expect(launcher.launches.length).toBe(2);
        expect(module.state().crash).toBeNull();
    });

    it("shuts down when nobody has watched for the idle time", async () => {
        const { module, viewer, chrome } = await runningBrowser({ idleShutdownMs: 20 });
        viewer.close();
        await vi.waitFor(() => expect(module.state().status).toBe("stopped"));
        expect(chrome.sent("Browser.close").length).toBe(1);
        expect(module.state().crash).toBeNull();
    });

    it("opens the profile as a real window, and goes back to headless when it closes", async () => {
        const { launcher, module } = await runningBrowser();

        const state = await module.openWindow(ctx);

        expect(state.status).toBe("window");
        expect(launcher.launches[0]!.sent("Browser.close").length).toBe(1);
        const window = launcher.launches[1]!;
        expect(window.pipe).toBe(false);
        expect(
            window.args.some((arg) => /headless|remote-debugging|AutomationControlled/.test(arg)),
        ).toBe(false);
        await expect(module.navigate(ctx, "x", "example.com")).rejects.toMatchObject({
            code: "browser_in_window",
        });

        window.exit({ code: 0 });

        await vi.waitFor(() => expect(module.state().status).toBe("running"));
        expect(launcher.launches.length).toBe(3);
    });
});
