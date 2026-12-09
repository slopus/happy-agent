import { PassThrough } from "node:stream";

import type {
    BrowserApplication,
    BrowserExit,
    BrowserLaunch,
    BrowserLauncher,
    BrowserScreen,
} from "../../sources/browser/index.js";

export interface FakeCommand {
    readonly id: number;
    readonly method: string;
    readonly params: Record<string, unknown>;
    readonly sessionId?: string;
}

/** The smallest JPEG header `jpegSize` reads: SOI, then a SOF0 for the given size. */
/** An answer Chrome refuses with an error instead of a result. */
class FakeRefusal {
    constructor(readonly message: string) {}
}

export function fakeJpeg(width: number, height: number): Buffer {
    return Buffer.from([
        0xff,
        0xd8,
        0xff,
        0xc0,
        0x00,
        0x11,
        0x08,
        height >> 8,
        height & 0xff,
        width >> 8,
        width & 0xff,
        0x03,
        0x01,
        0x22,
        0x00,
        0x02,
        0x11,
        0x01,
        0x03,
        0x11,
        0x01,
        0xff,
        0xd9,
    ]);
}

/**
 * One fake Chrome on the other end of a real pipe: it reads NUL-delimited commands from the
 * daemon and answers them, keeping just enough target state to look like a browser.
 */
export class FakeChrome {
    readonly commands: FakeCommand[] = [];
    readonly args: readonly string[];
    readonly pipe: boolean;
    readonly input = new PassThrough();
    readonly output = new PassThrough();
    readonly targets = new Map<
        string,
        { type: string; url: string; title: string; openerId?: string }
    >();
    readonly sessions = new Map<string, string>();
    /** Sessions intercepting requests, and those whose intercepted page was answered. */
    readonly #intercepting = new Set<string>();
    readonly #secure = new Set<string>();
    readonly #casting = new Set<string>();
    #nextTarget = 1;
    #nextSession = 1;
    #autoAttach = false;
    #buffer = "";
    #resolveExit!: (exit: BrowserExit) => void;
    readonly exited: Promise<BrowserExit>;
    readonly pid: number;
    /**
     * Overrides for single methods; return `undefined` to fall through to the default, or a
     * promise to answer later, with the default when it resolves to `undefined`.
     */
    readonly handlers = new Map<string, (command: FakeCommand) => unknown>();

    constructor(args: readonly string[], pipe: boolean, pid: number, restore: readonly string[]) {
        this.args = args;
        this.pipe = pipe;
        this.pid = pid;
        this.exited = new Promise((resolve) => (this.#resolveExit = resolve));
        this.input.setEncoding("utf8");
        this.input.on("data", (chunk: string) => this.#receive(chunk));
        for (const url of restore) this.#createTarget(url, undefined);
    }

    /** The commands sent so far with this method. */
    sent(method: string): FakeCommand[] {
        return this.commands.filter((command) => command.method === method);
    }

    emit(method: string, params: Record<string, unknown>, sessionId?: string): void {
        this.output.write(
            `${JSON.stringify({ method, params, ...(sessionId === undefined ? {} : { sessionId }) })}\0`,
        );
    }

    /** A page opening another page, as `window.open` does. */
    openPopup(openerId: string, url: string): string {
        return this.#createTarget(url, openerId);
    }

    sessionOf(targetId: string): string | undefined {
        for (const [sessionId, target] of this.sessions) if (target === targetId) return sessionId;
        return undefined;
    }

    exit(exit: Partial<BrowserExit> = {}): void {
        this.output.end();
        this.#resolveExit({ code: exit.code ?? null, signal: exit.signal ?? null, stderr: "" });
    }

    #receive(chunk: string): void {
        this.#buffer += chunk;
        let end = this.#buffer.indexOf("\0");
        while (end !== -1) {
            const command = JSON.parse(this.#buffer.slice(0, end)) as FakeCommand;
            this.#buffer = this.#buffer.slice(end + 1);
            end = this.#buffer.indexOf("\0");
            this.commands.push(command);
            const result = this.handlers.get(command.method)?.(command) ?? this.#answer(command);
            const reply = (result: unknown) =>
                this.output.write(
                    `${JSON.stringify(
                        result instanceof FakeRefusal
                            ? { id: command.id, error: { code: -32000, message: result.message } }
                            : { id: command.id, result },
                    )}\0`,
                );
            // A handler may answer later, as Chrome does for slow commands.
            if (result instanceof Promise)
                void result.then((late: unknown) => reply(late ?? this.#answer(command)));
            else reply(result);
        }
    }

    #answer(command: FakeCommand): unknown {
        const params = command.params;
        switch (command.method) {
            case "Browser.getVersion":
                return {
                    product: "HeadlessChrome/158.0.8127.108",
                    userAgent:
                        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36",
                };
            case "Target.createTarget":
                return { targetId: this.#createTarget(String(params.url), undefined) };
            case "Target.attachToTarget":
                return { sessionId: this.#attach(String(params.targetId), false, false) };
            case "Target.setAutoAttach":
                if (command.sessionId === undefined && !this.#autoAttach) {
                    this.#autoAttach = true;
                    for (const [targetId, target] of this.targets)
                        if (target.type === "page" && this.sessionOf(targetId) === undefined)
                            setImmediate(() => this.#attach(targetId, false, true));
                }
                return {};
            case "Target.getTargets":
                return {
                    targetInfos: [...this.targets].map(([targetId, target]) => ({
                        targetId,
                        ...target,
                    })),
                };
            case "Target.closeTarget": {
                const targetId = String(params.targetId);
                this.targets.delete(targetId);
                setImmediate(() => this.emit("Target.targetDestroyed", { targetId }));
                return { success: true };
            }
            case "Page.getFrameTree": {
                const targetId = this.sessions.get(command.sessionId ?? "") ?? "";
                return { frameTree: { frame: { id: targetId } } };
            }
            case "Page.createIsolatedWorld":
                return { executionContextId: 900 };
            // Like Chrome, a tab streams at most one screencast at a time.
            case "Page.startScreencast": {
                const session = command.sessionId ?? "";
                if (this.#casting.has(session))
                    return new FakeRefusal("Screencast is already active");
                this.#casting.add(session);
                return {};
            }
            case "Page.stopScreencast":
                this.#casting.delete(command.sessionId ?? "");
                return {};
            case "Fetch.enable":
                this.#intercepting.add(command.sessionId ?? "");
                return {};
            case "Page.navigate":
                if (this.#intercepting.has(command.sessionId ?? ""))
                    setImmediate(() =>
                        this.emit(
                            "Fetch.requestPaused",
                            { requestId: "interception-1", request: { url: params.url } },
                            command.sessionId,
                        ),
                    );
                return { frameId: this.sessions.get(command.sessionId ?? "") };
            case "Fetch.fulfillRequest":
                this.#secure.add(command.sessionId ?? "");
                return {};
            case "Page.getLayoutMetrics":
                return { cssVisualViewport: { clientWidth: 1200, clientHeight: 800 } };
            case "Page.captureScreenshot":
                return { data: fakeJpeg(2400, 1600).toString("base64") };
            case "Page.getNavigationHistory":
                return { currentIndex: 1, entries: [{ id: 1 }, { id: 2 }, { id: 3 }] };
            case "Browser.getWindowForTarget":
                return { windowId: 1 };
            case "Runtime.evaluate": {
                const expression = String(params.expression);
                // Like `about:blank`, a page that is not a secure context has no `userAgentData`.
                if (
                    expression.includes("getHighEntropyValues") &&
                    !this.#secure.has(command.sessionId ?? "")
                )
                    return { result: { value: null } };
                // Launched with `--user-agent`, Chrome leaves the high-entropy hints empty.
                if (expression.includes("getHighEntropyValues"))
                    return {
                        result: {
                            value: JSON.stringify({
                                brands: [
                                    { brand: "HeadlessChrome", version: "158" },
                                    { brand: "Chromium", version: "158" },
                                    { brand: "Not=A?Brand", version: "24" },
                                ],
                                fullVersionList: [],
                                platform: "macOS",
                                platformVersion: "",
                                architecture: "",
                                model: "",
                                mobile: false,
                                bitness: "",
                                wow64: false,
                            }),
                        },
                    };
                if (expression.includes("__happySelection")) return { result: { value: "hello" } };
                return { result: {} };
            }
            case "Browser.close":
                setImmediate(() => this.exit({ code: 0 }));
                return {};
            default:
                return {};
        }
    }

    #createTarget(url: string, openerId: string | undefined): string {
        const targetId = `T${String(this.#nextTarget++).padStart(31, "0")}`;
        const target = {
            type: "page",
            url,
            title: "",
            ...(openerId === undefined ? {} : { openerId }),
        };
        this.targets.set(targetId, target);
        setImmediate(() => {
            this.emit("Target.targetCreated", { targetInfo: { targetId, ...target } });
            if (this.#autoAttach) this.#attach(targetId, true, true);
        });
        return targetId;
    }

    #attach(targetId: string, waiting: boolean, notify: boolean): string {
        const sessionId = `S${String(this.#nextSession++)}`;
        this.sessions.set(sessionId, targetId);
        const target = this.targets.get(targetId);
        if (notify && target !== undefined)
            this.emit("Target.attachedToTarget", {
                sessionId,
                targetInfo: { targetId, ...target },
                waitingForDebugger: waiting,
            });
        return sessionId;
    }
}

export const FAKE_SCREEN: BrowserScreen = {
    width: 1728,
    height: 1117,
    workAreaLeft: 0,
    workAreaTop: 38,
    workAreaRight: 0,
    workAreaBottom: 93,
    deviceScaleFactor: 2,
    colorDepth: 30,
};

/** A launcher whose every launch is a `FakeChrome`, kept in `launches` for the test to drive. */
export function fakeLauncher(
    options: {
        readonly application?: BrowserApplication | undefined;
        readonly restore?: readonly string[];
    } = {},
): BrowserLauncher & { readonly launches: FakeChrome[] } {
    const launches: FakeChrome[] = [];
    const application =
        "application" in options
            ? options.application
            : { name: "Google Chrome", executable: "/fake/chrome", version: "158.0.8127.108" };
    return {
        launches,
        application: async () => application,
        screen: async () => FAKE_SCREEN,
        launch: (_application, args, launchOptions): BrowserLaunch => {
            const chrome = new FakeChrome(
                args,
                launchOptions.pipe,
                40_000 + launches.length,
                launchOptions.pipe ? (options.restore ?? []) : [],
            );
            launches.push(chrome);
            return {
                pid: chrome.pid,
                pipe: launchOptions.pipe
                    ? { input: chrome.input, output: chrome.output }
                    : undefined,
                exited: chrome.exited,
                kill: () => chrome.exit({ signal: "SIGKILL" }),
            };
        },
    };
}
