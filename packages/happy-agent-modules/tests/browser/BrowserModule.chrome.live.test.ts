import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createRootContext } from "@steve.kite/stdlib";
import { afterAll, describe, expect, it } from "vitest";

import { ConfigModule } from "../../sources/config/index.js";
import {
    BrowserModule,
    type BrowserDaemonMessage,
    type BrowserFrameHeader,
    type BrowserViewerHandle,
} from "../../sources/browser/index.js";
import { readMacOSVersion } from "../../sources/browser/impl/completeClientHints.js";
import { readMainScreen } from "../../sources/browser/impl/readMainScreen.js";

/*
 * Starts the installed Chrome for real, so it runs only when asked:
 *
 *   HAPPY_BROWSER_CHROME=1 pnpm vitest run --config vitest.live.config.ts tests/browser/BrowserModule.chrome.live.test.ts
 *
 * Chrome cannot start inside the agent sandbox; run it with full access.
 */
const enabled = process.env.HAPPY_BROWSER_CHROME === "1" && process.platform === "darwin";

const PAGE = `<!doctype html><title>Smoke</title>
<input id="field" style="position:fixed;left:0;top:0;width:100vw;height:200px;font-size:40px">
<button onclick="window.open('/popup')"
    style="position:fixed;left:0;top:300px;width:100vw;height:100px">Popup</button>
<script>
// The same server under another origin, so the frame runs out of process.
const frame = document.createElement("iframe");
frame.src = location.origin.replace("127.0.0.1", "localhost") + "/frame";
frame.style = "position:fixed;left:0;top:450px;width:100vw;height:150px;border:0";
document.body.append(frame);
field.addEventListener("input", () => {
    if (field.value === "hello") fetch("/typed", { method: "POST", body: field.value });
});
const worker = new Worker(URL.createObjectURL(new Blob([
    "postMessage({ userAgent: navigator.userAgent, brands: navigator.userAgentData && navigator.userAgentData.brands })",
])));
worker.onmessage = async (event) => {
    const high = await navigator.userAgentData.getHighEntropyValues(
        ["platform", "platformVersion", "architecture", "model", "fullVersionList"]);
    const report = {
        userAgent: navigator.userAgent,
        webdriver: navigator.webdriver,
        brands: navigator.userAgentData.brands,
        high,
        platform: navigator.platform,
        languages: navigator.languages,
        plugins: navigator.plugins.length,
        chrome: typeof window.chrome,
        screen: {
            width: screen.width, height: screen.height,
            availWidth: screen.availWidth, availHeight: screen.availHeight,
            colorDepth: screen.colorDepth,
        },
        devicePixelRatio,
        window: { innerWidth, innerHeight, outerWidth, outerHeight },
        notification: Notification.permission,
        worker: event.data,
    };
    fetch("/report", { method: "POST", body: JSON.stringify(report) });
    addEventListener("resize", () => fetch("/resized", {
        method: "POST",
        body: JSON.stringify({
            window: [innerWidth, innerHeight, outerWidth, outerHeight],
            screen: [screen.width, screen.height, screen.availWidth, screen.availHeight],
            devicePixelRatio,
            mobile: navigator.userAgentData.mobile,
            touch: navigator.maxTouchPoints,
        }),
    }));
    setTimeout(() => fetch("/late", {
        method: "POST",
        body: JSON.stringify([innerWidth, innerHeight, outerWidth, outerHeight]),
    }), 2000);
};
</script>`;

const FRAME = `<!doctype html><input id="field" type="email"
    style="position:fixed;inset:0;width:100%;height:100%;font-size:40px">
<script>
field.addEventListener("input", () => {
    if (field.value === "framed") fetch("/frame-typed", { method: "POST", body: field.value });
});
</script>`;

const ctx = createRootContext().named("browser-chrome-test");
const cleanup: (() => Promise<void>)[] = [];

afterAll(async () => {
    for (const each of cleanup.reverse()) await each();
});

describe.skipIf(!enabled)("the installed Chrome", () => {
    it("looks like desktop Chrome to a page, streams frames and takes input", async () => {
        const posted = new Map<string, (body: string) => void>();
        const received = (path: string) =>
            new Promise<string>((resolve) => posted.set(path, resolve));
        const report = received("/report");
        const typed = received("/typed");
        const frameTyped = received("/frame-typed");
        const late = received("/late");
        /** The headers of the first request for each address, before anything could dress it. */
        const firstRequests = new Map<string, Record<string, unknown>>();
        const resized: Resized[] = [];
        const server: Server = createServer((request, response) => {
            const path = request.url ?? "";
            if (request.method === "GET" && !firstRequests.has(path))
                firstRequests.set(path, request.headers);
            if (request.method === "POST") {
                let body = "";
                request.on("data", (chunk: Buffer) => (body += chunk.toString()));
                request.on("end", () => {
                    if (path === "/resized") resized.push(JSON.parse(body) as Resized);
                    posted.get(path)?.(body);
                    response.end();
                });
                return;
            }
            response.setHeader("content-type", "text/html");
            response.end(path === "/frame" ? FRAME : PAGE);
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        cleanup.push(
            async () => await new Promise<void>((resolve) => server.close(() => resolve())),
        );
        const address = server.address();
        if (address === null || typeof address === "string") throw new Error("no address");
        const origin = `http://127.0.0.1:${String(address.port)}`;

        const root = await mkdtemp(join(tmpdir(), "happy-browser-chrome-"));
        cleanup.push(async () => await rm(root, { force: true, recursive: true }));
        const config = await ConfigModule.load(join(root, ".happy"));
        const browser = new BrowserModule(config);
        cleanup.push(async () => await browser.close());

        const messages: BrowserDaemonMessage[] = [];
        const frames: BrowserFrameHeader[] = [];
        let firstJpeg: Buffer | undefined;
        let handle: BrowserViewerHandle | undefined;
        handle = browser.openViewer(ctx, "smoke", {
            bufferedAmount: 0,
            sendMessage: (message) => messages.push(message),
            sendFrame: (packet) => {
                const buffer = Buffer.from(packet);
                const length = buffer.readUInt32BE(0);
                const header = JSON.parse(
                    buffer.subarray(4, 4 + length).toString(),
                ) as BrowserFrameHeader;
                frames.push(header);
                firstJpeg ??= buffer.subarray(4 + length);
                handle?.message({ type: "ack", frameId: header.frameId });
            },
            close: () => {},
        });
        // A viewer on this Mac fits its screen, so the window it asks for does too.
        const screen = await readMainScreen();
        const viewport = {
            width: Math.min(1200, screen.width - screen.workAreaLeft - screen.workAreaRight),
            height: Math.min(800, screen.height - screen.workAreaTop - screen.workAreaBottom - 100),
        };
        handle.message({ type: "viewport", ...viewport, deviceScaleFactor: 2 });

        await until(() => browser.state().status === "running", 30_000);
        await browser.newTab(ctx, { url: `${origin}/` });
        const page = JSON.parse(await report) as PageReport;
        console.log(JSON.stringify({ application: browser.state().application, page }, null, 2));

        expect(page.userAgent).not.toMatch(/Headless/i);
        expect(page.worker.userAgent).toBe(page.userAgent);
        expect(JSON.stringify(page.brands)).not.toMatch(/Headless/i);
        expect(JSON.stringify(page.worker.brands)).toBe(JSON.stringify(page.brands));
        expect(page.webdriver).toBe(false);
        expect(page.platform).toBe("MacIntel");
        expect(page.high.platform).toBe("macOS");
        // Under `--user-agent` Chrome leaves these empty; the module fills them in.
        expect(page.high.platformVersion).toBe(await readMacOSVersion());
        expect(page.high.architecture).toBe(process.arch === "arm64" ? "arm" : "x86");
        expect(page.high.fullVersionList.map((entry) => entry.version)).toContain(
            browser.state().application!.version,
        );
        expect(page.plugins).toBeGreaterThan(0);
        expect(page.chrome).toBe("object");
        expect(page.notification).toBe("denied");
        expect(page.screen.width).toBe(screen.width);
        expect(page.screen.height).toBe(screen.height);
        expect(page.screen.colorDepth).toBe(30);
        expect(page.devicePixelRatio).toBe(screen.deviceScaleFactor);
        expect(page.window.innerWidth).toBe(viewport.width);
        expect(page.window.innerHeight).toBe(viewport.height);
        expect(page.window.outerHeight).toBeGreaterThan(page.window.innerHeight);
        expect(page.window.outerWidth).toBeLessThanOrEqual(page.screen.availWidth);
        expect(page.window.outerHeight).toBeLessThanOrEqual(page.screen.availHeight);

        await until(() => frames.length > 0, 10_000);
        expect(firstJpeg?.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));

        handle.message({ type: "mouse", action: "down", x: 0.5, y: 0.1, button: "left" });
        handle.message({ type: "mouse", action: "up", x: 0.5, y: 0.1, button: "left" });
        await until(
            () => messages.some((message) => message.type === "focus" && message.editable),
            10_000,
        );
        const focus = messages.find((message) => message.type === "focus" && message.editable);
        expect(focus).toMatchObject({ inputType: "text", origin });
        handle.message({ type: "text", text: "hello" });
        expect(await typed).toBe("hello");

        // A field in a cross-origin frame speaks for itself, with its own origin.
        const frameY = 525 / viewport.height;
        const seen = messages.length;
        handle.message({ type: "mouse", action: "down", x: 0.5, y: frameY, button: "left" });
        handle.message({ type: "mouse", action: "up", x: 0.5, y: frameY, button: "left" });
        const frameOrigin = origin.replace("127.0.0.1", "localhost");
        const frameFocus = () =>
            messages
                .slice(seen)
                .filter((message) => message.type === "focus")
                .at(-1);
        await until(
            () => frameFocus()?.type === "focus" && frameFocus()!.origin === frameOrigin,
            10_000,
        );
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(frameFocus()).toMatchObject({
            editable: true,
            inputType: "email",
            origin: frameOrigin,
        });
        handle.message({ type: "text", text: "framed" });
        expect(await frameTyped).toBe("framed");

        // A popup the page opens: its very first request must not say it is headless either.
        const popupY = 350 / viewport.height;
        handle.message({ type: "mouse", action: "down", x: 0.5, y: popupY, button: "left" });
        handle.message({ type: "mouse", action: "up", x: 0.5, y: popupY, button: "left" });
        await until(() => firstRequests.has("/popup"), 10_000);
        for (const path of ["/", "/popup"]) {
            const headers = firstRequests.get(path)!;
            console.log(path, headers["user-agent"], headers["sec-ch-ua"]);
            expect(String(headers["user-agent"])).toBe(page.userAgent);
            expect(String(headers["sec-ch-ua"] ?? "")).not.toMatch(/Headless/i);
        }
        console.log(`frames received: ${String(frames.length)}`);
        // Once everything has settled, the window still holds exactly the viewer's page.
        const settled = JSON.parse(await late) as number[];
        expect(settled).toEqual([
            viewport.width,
            viewport.height,
            viewport.width,
            page.window.outerHeight,
        ]);

        // A phone held upright is narrower than any Chrome window: the page alone narrows, and
        // stays desktop Chrome on the real screen.
        handle.message({ type: "viewport", width: 390, height: 700, deviceScaleFactor: 3 });
        await until(() => resized.at(-1)?.window[0] === 390, 10_000);
        await new Promise((resolve) => setTimeout(resolve, 500));
        const narrow = resized.at(-1)!;
        console.log("narrow", JSON.stringify(narrow));
        expect(narrow.window.slice(0, 2)).toEqual([390, 700]);
        expect(narrow.window[2]).toBeGreaterThanOrEqual(390);
        // Chrome's metrics override also reports the whole screen as available, menu bar and Dock
        // included; nothing in the protocol keeps the work area, so that is accepted here.
        expect(narrow.screen.slice(0, 2)).toEqual([page.screen.width, page.screen.height]);
        expect(narrow.devicePixelRatio).toBe(page.devicePixelRatio);
        expect([narrow.mobile, narrow.touch]).toEqual([false, 0]);
        // Frames show the page, not the wider window around it.
        await new Promise((resolve) => setTimeout(resolve, 500));
        const narrowFrame = frames.at(-1)!;
        expect(narrowFrame.viewportWidth).toBe(390);
        expect(narrowFrame.width / narrowFrame.height).toBeCloseTo(390 / 700, 2);
        handle.message({ type: "viewport", ...viewport, deviceScaleFactor: 2 });
        await until(() => resized.at(-1)?.window[0] === viewport.width, 10_000);
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(resized.at(-1)!.window).toEqual([
            viewport.width,
            viewport.height,
            viewport.width,
            page.window.outerHeight,
        ]);

        // Stopped and started again, Chrome restores the tabs and the viewer sees them at once.
        for (let round = 1; round <= 3; round += 1) {
            await browser.stop(ctx);
            const before = frames.length;
            await browser.start(ctx);
            const tabs = browser.state().tabs.map((tab) => tab.url);
            expect(tabs).toContain(`${origin}/`);
            await until(() => frames.length > before, 10_000).catch(() => {
                throw new Error(
                    `No frames after restart ${String(round)}: ${JSON.stringify(tabs)}`,
                );
            });
        }
    }, 120_000);
});

interface Resized {
    window: number[];
    screen: number[];
    devicePixelRatio: number;
    mobile: boolean;
    touch: number;
}

interface PageReport {
    userAgent: string;
    webdriver: boolean;
    brands: unknown;
    high: {
        platform: string;
        platformVersion: string;
        architecture: string;
        fullVersionList: { brand: string; version: string }[];
    };
    platform: string;
    plugins: number;
    chrome: string;
    screen: {
        width: number;
        height: number;
        availWidth: number;
        availHeight: number;
        colorDepth: number;
    };
    devicePixelRatio: number;
    window: { innerWidth: number; innerHeight: number; outerWidth: number; outerHeight: number };
    notification: string;
    worker: { userAgent: string; brands: unknown };
}

async function until(check: () => boolean, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
        if (Date.now() > deadline) throw new Error("Timed out waiting for the browser.");
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}
