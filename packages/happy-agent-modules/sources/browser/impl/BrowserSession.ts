import { createId } from "@paralleldrive/cuid2";

import type { BrowserDownload, BrowserFocus, BrowserPrompt, BrowserTab } from "../Browser.js";
import { BrowserError } from "../Browser.js";
import { BROWSER_BINDING, BROWSER_PAGE_SCRIPT, BROWSER_WORLD } from "./browserPageScript.js";
import type { CdpConnection, CdpEvent } from "./CdpConnection.js";
import { completeClientHints, readMacOSVersion, type ClientHints } from "./completeClientHints.js";
import { jpegSize } from "./jpegSize.js";
import { macEditingCommands } from "./macEditingCommands.js";

/** One screencast picture of a tab, as Chrome painted it. */
export interface BrowserSessionFrame {
    readonly tabId: string;
    readonly jpeg: Buffer;
    readonly width: number;
    readonly height: number;
    readonly viewportWidth: number;
    readonly viewportHeight: number;
    readonly timestamp: number;
}

/** What a running session tells the module. */
export interface BrowserSessionObserver {
    changed(): void;
    frame(frame: BrowserSessionFrame): void;
    focus(focus: BrowserFocus): void;
}

export interface BrowserSessionOptions {
    readonly downloadsPath: string;
    readonly platform?: NodeJS.Platform;
    /** Reports a protocol failure nobody is waiting for. */
    readonly warn?: (message: string) => void;
}

interface Tab extends BrowserTab {
    sessionId: string | undefined;
    /** The isolated world of the tab's top frame, once it reported ready. */
    topContextId: number | undefined;
    /** The page's width when it is narrower than the window around it; see `MIN_WINDOW_WIDTH`. */
    narrowWidth?: number | undefined;
}

interface AttachedSession {
    readonly targetId: string;
    readonly type: string;
    /** The tab the target lives in. */
    readonly tabId: string;
}

type PendingPrompt =
    | { readonly prompt: BrowserPrompt & { type: "dialog" }; readonly sessionId: string }
    | {
          readonly prompt: BrowserPrompt & { type: "select" };
          readonly sessionId: string;
          readonly contextId: number;
          readonly selectId: number;
      }
    | {
          readonly prompt: BrowserPrompt & { type: "file" };
          readonly sessionId: string;
          readonly backendNodeId: number;
      };

/** Permission prompts are native UI nobody can see; they are answered no. */
const DENIED_PERMISSIONS = ["geolocation", "notifications", "camera", "microphone", "midi"];
const MAX_DOWNLOADS = 20;
const MOUSE_BUTTONS = { left: 1, right: 2, middle: 4, none: 0 } as const;
/** The headless window's height above its page, until it is measured. */
const DEFAULT_WINDOW_CHROME_HEIGHT = 87;
/**
 * The page the client hints are read from. `navigator.userAgentData` exists only in a secure
 * context, which a new tab's `about:blank` is not, so the probe loads this address and Chrome
 * answers it itself through `Fetch`; nothing leaves the computer.
 */
const CLIENT_HINTS_PROBE_URL = "https://client-hints.invalid/";
/**
 * Chrome keeps a window at least this wide. A narrower viewer, such as a phone held upright, gets
 * a window this wide with only the page narrowed inside it, as DevTools docked beside a page
 * would; the page stays desktop Chrome.
 */
const MIN_WINDOW_WIDTH = 500;
/**
 * How long a change of size or tab may go without a painted frame. Chrome paints a still page
 * only when something on it changes, and a resize alone does not always count, so viewers would
 * keep the old size's picture; one is then captured instead.
 */
const FRESH_FRAME_MS = 400;
/** How long a new tab waits to be dressed before it loads its address anyway. */
const SET_UP_TIMEOUT_MS = 10_000;

/**
 * One running headless Chrome, driven over its DevTools pipe.
 *
 * Every page target is caught before its first script runs (`waitForDebuggerOnStart`), given the
 * User-Agent and Client Hints of the windowed Chrome it really is, and the isolated-world page
 * script; only then is it let go. Tabs, their history and loading state, the active tab's
 * screencast, input, and the native UI a viewer cannot see — dialogs, `<select>` popups, file
 * choosers, downloads — are all here. Which viewers exist and what they receive is the module's.
 */
export class BrowserSession {
    readonly #connection: CdpConnection;
    readonly #observer: BrowserSessionObserver;
    readonly #options: BrowserSessionOptions;
    readonly #tabs = new Map<string, Tab>();
    readonly #sessions = new Map<string, AttachedSession>();
    readonly #prompts = new Map<string, PendingPrompt>();
    readonly #downloads = new Map<string, BrowserDownload>();
    readonly #internalTargets = new Set<string>();
    #probeSessionId: string | undefined;
    /** Page targets' setup, resolved once the target wears its User-Agent and Client Hints. */
    readonly #setUp = new Map<string, { promise: Promise<void>; resolve: () => void }>();
    #activeTabId: string | undefined;
    #userAgent = "";
    #clientHints: ClientHints | undefined;
    /** The size viewers want streamed, while any viewer watches. */
    #screencast: { maxWidth: number; maxHeight: number } | undefined;
    /** What Chrome is streaming now, which `#recast` brings in line with what is wanted. */
    #cast: { sessionId: string; maxWidth: number; maxHeight: number } | undefined;
    #casting: Promise<void> | undefined;
    #castAgain = false;
    /** The frame Chrome waits on: it paints the next only once this one is acknowledged. */
    #pending: { readonly sessionId: string; readonly frame: number } | undefined;
    /** Frames in the order Chrome sent them, so a frame cropped late never follows a newer one. */
    #frameSequence = 0;
    #deliveredSequence = 0;
    #freshFrame: ReturnType<typeof setTimeout> | undefined;
    #pressedButtons = 0;
    #lastFocus: { sessionId: string; contextId: number } | undefined;
    #viewport: { width: number; height: number } | undefined;
    #windowChromeHeight = DEFAULT_WINDOW_CHROME_HEIGHT;
    #resizing: Promise<void> | undefined;
    #resizeAgain = false;
    #product = "";
    #initializing = true;

    constructor(
        connection: CdpConnection,
        observer: BrowserSessionObserver,
        options: BrowserSessionOptions,
    ) {
        this.#connection = connection;
        this.#observer = observer;
        this.#options = options;
        connection.onEvent((event) => this.#handle(event));
    }

    /** Chrome's own product string, such as `HeadlessChrome/158.0.8127.108`. */
    get product(): string {
        return this.#product;
    }

    get activeTabId(): string | null {
        return this.#activeTabId ?? null;
    }

    tabs(): BrowserTab[] {
        return [...this.#tabs.values()].map(
            ({ sessionId: _session, topContextId: _context, ...tab }) => ({ ...tab }),
        );
    }

    prompts(): BrowserPrompt[] {
        return [...this.#prompts.values()].map((pending) => pending.prompt);
    }

    downloads(): BrowserDownload[] {
        return [...this.#downloads.values()];
    }

    /** Takes over a browser that has just started and opens `restore` when it shows no page. */
    async initialize(restore: readonly string[], activeUrl?: string): Promise<void> {
        const version = await this.#send<{ product: string; userAgent: string }>(
            "Browser.getVersion",
        );
        this.#product = version.product;
        this.#userAgent = version.userAgent.replace("HeadlessChrome/", "Chrome/");
        this.#clientHints = await this.#readClientHints();
        await this.#send("Browser.setDownloadBehavior", {
            behavior: "allowAndName",
            downloadPath: this.#options.downloadsPath,
            eventsEnabled: true,
        });
        await Promise.allSettled(
            DENIED_PERMISSIONS.map(
                async (name) =>
                    await this.#send("Browser.setPermission", {
                        permission: { name },
                        setting: "denied",
                    }),
            ),
        );
        await this.#send("Target.setDiscoverTargets", { discover: true });
        await this.#send("Target.setAutoAttach", {
            autoAttach: true,
            waitForDebuggerOnStart: true,
            flatten: true,
        });
        const { targetInfos } = await this.#send<{ targetInfos: TargetInfo[] }>(
            "Target.getTargets",
        );
        for (const info of targetInfos) this.#addTab(info);
        const pages = [...this.#tabs.values()].filter((tab) => !isBlank(tab.url));
        if (pages.length === 0 && restore.length > 0) {
            for (const tab of this.#tabs.values()) await this.closeTab(tab.id);
            for (const url of restore) await this.newTab(url, false);
        }
        if (this.#tabs.size === 0) await this.newTab("about:blank", true);
        // The tab that was shown before, else the last web page; Chrome's target list does not say
        // which tab it shows. Chrome paints only the tab it shows, and after a restore that need
        // not be this one, so the pick is activated in Chrome too, or its screencast stays blank.
        const tabs = [...this.#tabs.values()];
        const active =
            this.#activeTabId ??
            (activeUrl === undefined ? undefined : tabs.find((tab) => tab.url === activeUrl)?.id) ??
            tabs.findLast((tab) => !isBlank(tab.url))?.id ??
            tabs.at(-1)?.id;
        this.#activeTabId = undefined;
        if (active !== undefined) await this.activateTab(active);
        this.#initializing = false;
        this.#observer.changed();
    }

    // Tabs

    /**
     * Opens a tab on `about:blank` and loads `url` only once the tab is dressed. Chrome does not
     * hold a tab `Target.createTarget` opens with an address, so its first request would leave
     * with headless Client Hints before the module could reach it.
     */
    async newTab(url: string, activate: boolean): Promise<string> {
        const { targetId } = await this.#send<{ targetId: string }>("Target.createTarget", {
            url: "about:blank",
        });
        this.#addTab({ targetId, type: "page", url, title: "" });
        if (activate) await this.activateTab(targetId);
        if (!isBlank(url)) {
            const timeout = new Promise<void>((resolve) =>
                setTimeout(resolve, SET_UP_TIMEOUT_MS).unref(),
            );
            await Promise.race([this.#targetSetUp(targetId).promise, timeout]);
            await this.#send("Page.navigate", { url }, this.#tabSession(targetId));
        }
        return targetId;
    }

    async closeTab(tabId: string): Promise<void> {
        this.#tab(tabId);
        await this.#send("Target.closeTarget", { targetId: tabId });
        this.#removeTab(tabId);
    }

    async activateTab(tabId: string): Promise<void> {
        this.#tab(tabId);
        if (this.#activeTabId === tabId) return;
        this.#activeTabId = tabId;
        this.#lastFocus = undefined;
        await this.#send("Target.activateTarget", { targetId: tabId }).catch(() => undefined);
        await this.#resize();
        await this.#recast();
        this.#observer.changed();
    }

    async navigate(tabId: string, url: string): Promise<void> {
        await this.#send("Page.navigate", { url }, this.#tabSession(tabId));
    }

    async goBack(tabId: string): Promise<void> {
        await this.#goInHistory(tabId, -1);
    }

    async goForward(tabId: string): Promise<void> {
        await this.#goInHistory(tabId, 1);
    }

    async reload(tabId: string): Promise<void> {
        await this.#send("Page.reload", {}, this.#tabSession(tabId));
    }

    async stopLoading(tabId: string): Promise<void> {
        await this.#send("Page.stopLoading", {}, this.#tabSession(tabId));
    }

    // Picture

    /**
     * Streams the active tab at no more than this size. Chrome paints only what changes, so a
     * still page costs nothing; each frame must be released with `releaseFrame` before Chrome
     * sends the next.
     */
    async setScreencastSize(maxWidth: number, maxHeight: number): Promise<void> {
        const current = this.#screencast;
        if (
            current !== undefined &&
            current.maxWidth === maxWidth &&
            current.maxHeight === maxHeight
        )
            return;
        this.#screencast = { maxWidth, maxHeight };
        await this.#recast();
    }

    async stopScreencast(): Promise<void> {
        this.#screencast = undefined;
        await this.#recast();
    }

    /** Lets Chrome paint the next frame. */
    releaseFrame(): void {
        const pending = this.#pending;
        if (pending === undefined) return;
        this.#pending = undefined;
        this.#ackFrame(pending.sessionId, pending.frame);
    }

    #ackFrame(sessionId: string, frame: number): void {
        void this.#send("Page.screencastFrameAck", { sessionId: frame }, sessionId).catch(
            () => undefined,
        );
    }

    /** Sizes the page to the controlling viewer: the window is resized, not emulated. */
    async setViewport(width: number, height: number): Promise<void> {
        this.#viewport = { width, height };
        await this.#resize();
    }

    // Input, always into the active tab

    async mouse(input: {
        action: "down" | "up" | "move";
        x: number;
        y: number;
        button: "left" | "middle" | "right" | "none";
        clickCount: number;
        modifiers: number;
    }): Promise<void> {
        const session = this.#activeSession();
        const bit = MOUSE_BUTTONS[input.button];
        if (input.action === "down") this.#pressedButtons |= bit;
        if (input.action === "up") this.#pressedButtons &= ~bit;
        await this.#send(
            "Input.dispatchMouseEvent",
            {
                type:
                    input.action === "down"
                        ? "mousePressed"
                        : input.action === "up"
                          ? "mouseReleased"
                          : "mouseMoved",
                x: input.x,
                y: input.y,
                button:
                    input.action === "move" ? pressedButton(this.#pressedButtons) : input.button,
                buttons: this.#pressedButtons,
                clickCount: input.action === "move" ? 0 : input.clickCount,
                modifiers: input.modifiers,
            },
            session,
        );
    }

    async wheel(input: {
        x: number;
        y: number;
        deltaX: number;
        deltaY: number;
        modifiers: number;
    }): Promise<void> {
        await this.#send(
            "Input.dispatchMouseEvent",
            { type: "mouseWheel", ...input },
            this.#activeSession(),
        );
    }

    async key(input: {
        action: "down" | "up";
        key: string;
        code: string;
        keyCode: number | undefined;
        text: string | undefined;
        modifiers: number;
        commands: readonly string[] | undefined;
    }): Promise<void> {
        // With ⌘ or ⌃ held, a key is a shortcut, not typing.
        const shortcut = (input.modifiers & (2 | 4)) !== 0;
        const text = shortcut
            ? undefined
            : (input.text ?? (input.key === "Enter" ? "\r" : undefined));
        const commands =
            input.commands ??
            ((this.#options.platform ?? process.platform) === "darwin" && input.action === "down"
                ? macEditingCommands(input.code, input.modifiers)
                : []);
        await this.#send(
            "Input.dispatchKeyEvent",
            {
                type:
                    input.action === "up" ? "keyUp" : text === undefined ? "rawKeyDown" : "keyDown",
                key: input.key,
                code: input.code,
                modifiers: input.modifiers,
                ...(input.keyCode === undefined
                    ? {}
                    : {
                          windowsVirtualKeyCode: input.keyCode,
                          nativeVirtualKeyCode: input.keyCode,
                      }),
                ...(text === undefined || input.action === "up"
                    ? {}
                    : { text, unmodifiedText: text }),
                ...(commands.length === 0 || input.action === "up" ? {} : { commands }),
            },
            this.#activeSession(),
        );
    }

    /** Committed text: IME, other alphabets, emoji, and autocorrect all arrive this way. */
    async insertText(text: string): Promise<void> {
        await this.#send("Input.insertText", { text }, this.#activeSession());
    }

    /** The selected text where the person is working, removed from the page for a cut. */
    async selection(cut: boolean): Promise<string> {
        const target = this.#selectionWorld();
        if (target === undefined) return "";
        const { result } = await this.#send<{ result: { value?: unknown } }>(
            "Runtime.evaluate",
            {
                expression: `globalThis.__happySelection(${cut ? "true" : "false"})`,
                contextId: target.contextId,
                returnByValue: true,
            },
            target.sessionId,
        );
        return typeof result.value === "string" ? result.value : "";
    }

    // Native UI

    async answerDialog(promptId: string, accept: boolean, promptText?: string): Promise<void> {
        const pending = this.#pendingPrompt(promptId, "dialog");
        this.#prompts.delete(promptId);
        this.#observer.changed();
        await this.#send(
            "Page.handleJavaScriptDialog",
            { accept, ...(promptText === undefined ? {} : { promptText }) },
            pending.sessionId,
        );
    }

    async answerSelect(promptId: string, index: number | null): Promise<void> {
        const pending = this.#pendingPrompt(promptId, "select");
        this.#prompts.delete(promptId);
        this.#observer.changed();
        await this.#send(
            "Runtime.evaluate",
            {
                expression: `globalThis.__happyChoose(${String(pending.selectId)}, ${index === null ? "null" : String(index)})`,
                contextId: pending.contextId,
                returnByValue: true,
            },
            pending.sessionId,
        );
    }

    async answerFile(promptId: string, paths: readonly string[]): Promise<void> {
        const pending = this.#pendingPrompt(promptId, "file");
        this.#prompts.delete(promptId);
        this.#observer.changed();
        if (paths.length === 0) return;
        await this.#send(
            "DOM.setFileInputFiles",
            {
                files: pending.prompt.multiple ? [...paths] : [paths[0]!],
                backendNodeId: pending.backendNodeId,
            },
            pending.sessionId,
        );
    }

    /** Closes the browser the way its window would, so the session is saved for next time. */
    async close(): Promise<void> {
        if (this.#freshFrame !== undefined) clearTimeout(this.#freshFrame);
        await this.#send("Browser.close");
    }

    // Events

    #handle(event: CdpEvent): void {
        const p = event.params;
        switch (event.method) {
            case "Target.targetCreated":
                this.#targetCreated(p.targetInfo as TargetInfo);
                return;
            case "Target.targetInfoChanged":
                this.#targetInfoChanged(p.targetInfo as TargetInfo);
                return;
            case "Target.targetDestroyed":
                this.#removeTab(String(p.targetId));
                return;
            case "Target.attachedToTarget":
                void this.#attached(
                    String(p.sessionId),
                    p.targetInfo as TargetInfo,
                    p.waitingForDebugger === true,
                    event.sessionId,
                ).catch((error: unknown) => this.#warn("attach", error));
                return;
            case "Target.detachedFromTarget":
                this.#detached(String(p.sessionId));
                return;
            case "Page.frameStartedLoading":
            case "Page.frameStoppedLoading":
                this.#loading(String(p.frameId), event.method === "Page.frameStartedLoading");
                return;
            case "Page.frameNavigated": {
                const frame = p.frame as { id: string; parentId?: string };
                if (frame.parentId === undefined) this.#navigated(frame.id, true);
                void this.#connectWorld(event.sessionId, frame.id).catch((error: unknown) =>
                    this.#warn("connect world", error),
                );
                return;
            }
            case "Page.navigatedWithinDocument":
                this.#navigated(String(p.frameId), false);
                return;
            case "Page.javascriptDialogOpening":
                this.#dialogOpened(event.sessionId, p);
                return;
            case "Page.javascriptDialogClosed":
                this.#dialogClosed(event.sessionId);
                return;
            case "Page.fileChooserOpened":
                void this.#fileChooserOpened(event.sessionId, p).catch((error: unknown) =>
                    this.#warn("file chooser", error),
                );
                return;
            case "Page.screencastFrame":
                this.#screencastFrame(event.sessionId, p);
                return;
            case "Runtime.bindingCalled":
                if (p.name === BROWSER_BINDING)
                    this.#report(event.sessionId, Number(p.executionContextId), String(p.payload));
                return;
            case "Browser.downloadWillBegin":
                this.#downloadBegan(p);
                return;
            case "Browser.downloadProgress":
                this.#downloadProgressed(p);
                return;
            case "Fetch.requestPaused":
                if (event.sessionId !== undefined && event.sessionId === this.#probeSessionId)
                    void this.#send(
                        "Fetch.fulfillRequest",
                        {
                            requestId: p.requestId,
                            responseCode: 200,
                            responseHeaders: [{ name: "Content-Type", value: "text/html" }],
                            body: "",
                        },
                        event.sessionId,
                    ).catch((error: unknown) => this.#warn("client hints page", error));
                return;
        }
    }

    #targetCreated(info: TargetInfo): void {
        if (info.type !== "page" || this.#internalTargets.has(info.targetId)) return;
        const isNew = !this.#tabs.has(info.targetId);
        this.#addTab(info);
        // A page another page opened — `window.open`, "Sign in with Google" — is a tab the person
        // is meant to look at now.
        if (isNew && !this.#initializing && info.openerId !== undefined)
            void this.activateTab(info.targetId).catch((error: unknown) =>
                this.#warn("activate popup", error),
            );
    }

    #targetInfoChanged(info: TargetInfo): void {
        const tab = this.#tabs.get(info.targetId);
        if (tab === undefined) return;
        if (tab.url === info.url && tab.title === info.title) return;
        tab.url = info.url;
        tab.title = info.title;
        this.#observer.changed();
    }

    #addTab(info: TargetInfo): void {
        if (info.type !== "page" || this.#internalTargets.has(info.targetId)) return;
        if (this.#tabs.has(info.targetId)) return;
        this.#tabs.set(info.targetId, {
            id: info.targetId,
            url: info.url,
            title: info.title,
            loading: false,
            faviconUrl: null,
            canGoBack: false,
            canGoForward: false,
            openerId:
                info.openerId !== undefined && this.#tabs.has(info.openerId) ? info.openerId : null,
            sessionId: undefined,
            topContextId: undefined,
        });
        this.#observer.changed();
    }

    #targetSetUp(targetId: string): { promise: Promise<void>; resolve: () => void } {
        let setUp = this.#setUp.get(targetId);
        if (setUp === undefined) {
            let resolve!: () => void;
            const promise = new Promise<void>((done) => (resolve = done));
            setUp = { promise, resolve };
            this.#setUp.set(targetId, setUp);
        }
        return setUp;
    }

    #removeTab(tabId: string): void {
        this.#setUp.get(tabId)?.resolve();
        this.#setUp.delete(tabId);
        const tab = this.#tabs.get(tabId);
        if (tab === undefined) return;
        this.#tabs.delete(tabId);
        for (const [id, pending] of this.#prompts)
            if (pending.prompt.tabId === tabId) this.#prompts.delete(id);
        if (this.#activeTabId === tabId) {
            const next =
                (tab.openerId !== null && this.#tabs.has(tab.openerId)
                    ? tab.openerId
                    : undefined) ?? [...this.#tabs.keys()].at(-1);
            this.#activeTabId = undefined;
            // The tab's target is gone, and its screencast with it.
            if (this.#cast?.sessionId === tab.sessionId) this.#cast = undefined;
            this.#pending = undefined;
            if (next !== undefined)
                void this.activateTab(next).catch((error: unknown) =>
                    this.#warn("activate next tab", error),
                );
        }
        this.#observer.changed();
    }

    async #attached(
        sessionId: string,
        info: TargetInfo,
        waiting: boolean,
        parentSessionId: string | undefined,
    ): Promise<void> {
        if (this.#internalTargets.has(info.targetId)) return;
        const parent =
            parentSessionId === undefined ? undefined : this.#sessions.get(parentSessionId);
        const tabId = info.type === "page" ? info.targetId : (parent?.tabId ?? info.targetId);
        this.#sessions.set(sessionId, { targetId: info.targetId, type: info.type, tabId });
        const userAgent = {
            userAgent: this.#userAgent,
            ...(this.#clientHints === undefined ? {} : { userAgentMetadata: this.#clientHints }),
            ...((this.#options.platform ?? process.platform) === "darwin"
                ? { platform: "MacIntel" }
                : {}),
        };
        const commands: Promise<unknown>[] = [];
        const send = (method: string, params: Record<string, unknown> = {}) => {
            commands.push(this.#send(method, params, sessionId));
        };
        if (info.type === "page" || info.type === "iframe") {
            if (info.type === "page") {
                this.#addTab(info);
                const tab = this.#tabs.get(info.targetId);
                if (tab !== undefined) tab.sessionId = sessionId;
            }
            send("Emulation.setUserAgentOverride", userAgent);
            send("Page.enable");
            send("Runtime.addBinding", {
                name: BROWSER_BINDING,
                executionContextName: BROWSER_WORLD,
            });
            send("Page.addScriptToEvaluateOnNewDocument", {
                source: BROWSER_PAGE_SCRIPT,
                worldName: BROWSER_WORLD,
                runImmediately: true,
            });
            send("Page.setInterceptFileChooserDialog", { enabled: true });
            send("Target.setAutoAttach", {
                autoAttach: true,
                waitForDebuggerOnStart: true,
                flatten: true,
            });
        } else if (
            info.type === "worker" ||
            info.type === "service_worker" ||
            info.type === "shared_worker"
        ) {
            send("Network.setUserAgentOverride", userAgent);
            send("Target.setAutoAttach", {
                autoAttach: true,
                waitForDebuggerOnStart: true,
                flatten: true,
            });
        }
        send("Runtime.runIfWaitingForDebugger");
        const results = await Promise.allSettled(commands);
        for (const result of results)
            if (result.status === "rejected") this.#warn(`set up ${info.type}`, result.reason);
        if (info.type === "page") this.#targetSetUp(info.targetId).resolve();
        // A target opened with an address has usually committed it before `Page.enable`, so its
        // first document never reports `frameNavigated`; its world is connected here instead.
        if (info.type === "page" || info.type === "iframe")
            await this.#connectWorld(sessionId, info.targetId).catch((error: unknown) =>
                this.#warn("connect world", error),
            );
        if (info.type !== "page") return;
        // A page that was already running — a tab restored at startup — saw headless values
        // before it was caught; loading it again shows it the real ones.
        if (!waiting && isWeb(info.url))
            await this.#send("Page.reload", {}, sessionId).catch(() => undefined);
        await this.#refreshHistory(info.targetId);
        if (this.#activeTabId === info.targetId) {
            await this.#resize();
            await this.#recast();
        }
    }

    #detached(sessionId: string): void {
        const attached = this.#sessions.get(sessionId);
        this.#sessions.delete(sessionId);
        if (attached === undefined || attached.type !== "page") return;
        const tab = this.#tabs.get(attached.targetId);
        if (tab?.sessionId === sessionId) tab.sessionId = undefined;
    }

    #loading(frameId: string, loading: boolean): void {
        const tab = this.#tabs.get(frameId);
        if (tab === undefined || tab.loading === loading) return;
        tab.loading = loading;
        this.#observer.changed();
    }

    #navigated(frameId: string, newDocument: boolean): void {
        const tab = this.#tabs.get(frameId);
        if (tab === undefined) return;
        if (newDocument) {
            tab.faviconUrl = null;
            tab.topContextId = undefined;
        }
        void this.#refreshHistory(frameId).catch(() => undefined);
    }

    async #refreshHistory(tabId: string): Promise<void> {
        const tab = this.#tabs.get(tabId);
        if (tab?.sessionId === undefined) return;
        const history = await this.#send<{ currentIndex: number; entries: unknown[] }>(
            "Page.getNavigationHistory",
            {},
            tab.sessionId,
        );
        const canGoBack = history.currentIndex > 0;
        const canGoForward = history.currentIndex < history.entries.length - 1;
        if (tab.canGoBack === canGoBack && tab.canGoForward === canGoForward) return;
        tab.canGoBack = canGoBack;
        tab.canGoForward = canGoForward;
        this.#observer.changed();
    }

    async #goInHistory(tabId: string, step: -1 | 1): Promise<void> {
        const sessionId = this.#tabSession(tabId);
        const history = await this.#send<{
            currentIndex: number;
            entries: { id: number }[];
        }>("Page.getNavigationHistory", {}, sessionId);
        const entry = history.entries[history.currentIndex + step];
        if (entry === undefined) return;
        await this.#send("Page.navigateToHistoryEntry", { entryId: entry.id }, sessionId);
    }

    #dialogOpened(sessionId: string | undefined, p: Record<string, unknown>): void {
        const attached = sessionId === undefined ? undefined : this.#sessions.get(sessionId);
        if (attached === undefined || sessionId === undefined) return;
        const id = createId();
        const type = String(p.type);
        this.#prompts.set(id, {
            sessionId,
            prompt: {
                id,
                tabId: attached.tabId,
                type: "dialog",
                dialog:
                    type === "confirm" || type === "prompt" || type === "beforeunload"
                        ? type
                        : "alert",
                message: String(p.message ?? ""),
                defaultPrompt: typeof p.defaultPrompt === "string" ? p.defaultPrompt : null,
                url: String(p.url ?? ""),
            },
        });
        this.#observer.changed();
    }

    #dialogClosed(sessionId: string | undefined): void {
        let changed = false;
        for (const [id, pending] of this.#prompts)
            if (pending.prompt.type === "dialog" && pending.sessionId === sessionId) {
                this.#prompts.delete(id);
                changed = true;
            }
        if (changed) this.#observer.changed();
    }

    async #fileChooserOpened(
        sessionId: string | undefined,
        p: Record<string, unknown>,
    ): Promise<void> {
        const attached = sessionId === undefined ? undefined : this.#sessions.get(sessionId);
        if (attached === undefined || sessionId === undefined) return;
        const backendNodeId = Number(p.backendNodeId);
        let accept: string | null = null;
        try {
            const { node } = await this.#send<{ node: { attributes?: string[] } }>(
                "DOM.describeNode",
                { backendNodeId },
                sessionId,
            );
            const attributes = node.attributes ?? [];
            const at = attributes.indexOf("accept");
            if (at !== -1 && at % 2 === 0) accept = attributes[at + 1] ?? null;
        } catch {
            // The chooser is still offered without its accepted types.
        }
        const id = createId();
        this.#prompts.set(id, {
            sessionId,
            backendNodeId,
            prompt: {
                id,
                tabId: attached.tabId,
                type: "file",
                multiple: p.mode === "selectMultiple",
                accept,
            },
        });
        this.#observer.changed();
    }

    #screencastFrame(sessionId: string | undefined, p: Record<string, unknown>): void {
        const tab = this.#activeTabId === undefined ? undefined : this.#tabs.get(this.#activeTabId);
        const frameSession = Number(p.sessionId);
        if (sessionId === undefined || tab === undefined || tab.sessionId !== sessionId) {
            if (sessionId !== undefined) this.#ackFrame(sessionId, frameSession);
            return;
        }
        const jpeg = Buffer.from(String(p.data), "base64");
        const metadata = p.metadata as {
            deviceWidth: number;
            deviceHeight: number;
            timestamp?: number;
        };
        const size = jpegSize(jpeg);
        this.#pending = { sessionId, frame: frameSession };
        const sequence = ++this.#frameSequence;
        const deliver = (frame: BrowserSessionFrame) => {
            if (sequence <= this.#deliveredSequence) return;
            this.#deliveredSequence = sequence;
            this.#observer.frame(frame);
        };
        const frame: BrowserSessionFrame = {
            tabId: tab.id,
            jpeg,
            width: size?.width ?? 0,
            height: size?.height ?? 0,
            viewportWidth: Math.round(metadata.deviceWidth),
            viewportHeight: Math.round(metadata.deviceHeight),
            timestamp:
                typeof metadata.timestamp === "number"
                    ? Math.round(metadata.timestamp * 1000)
                    : Date.now(),
        };
        const narrowWidth = tab.narrowWidth;
        if (
            narrowWidth === undefined ||
            frame.viewportWidth <= narrowWidth ||
            frame.width === 0 ||
            frame.viewportHeight === 0
        ) {
            deliver(frame);
            return;
        }
        // Chrome reports the window around a narrowed page, and usually sends all of it. The page
        // is its top-left part, so that is what viewers get.
        const pageWidth = Math.round((narrowWidth * frame.height) / frame.viewportHeight);
        const page = { ...frame, viewportWidth: narrowWidth };
        if (frame.width <= pageWidth + 1) {
            deliver(page);
            return;
        }
        // A frame that arrives during the crop and is delivered first makes this one stale; it is
        // dropped then, and its acknowledgement was already sent for the newer one.
        void cropFrame(jpeg, pageWidth, frame.height).then(
            (cropped) => deliver({ ...page, jpeg: cropped, width: pageWidth }),
            (error: unknown) => {
                this.#warn("crop frame", error);
                deliver(frame);
            },
        );
    }

    /**
     * Gives a new document's isolated world its binding. Chrome adds a binding by itself only to
     * worlds that exist when it is added, unless `Runtime.enable` is on, which pages can detect.
     * Naming the world again returns the frame's existing one, or makes the one the page script
     * will run in.
     */
    async #connectWorld(sessionId: string | undefined, frameId: string): Promise<void> {
        if (sessionId === undefined || !this.#sessions.has(sessionId)) return;
        const { executionContextId } = await this.#send<{ executionContextId: number }>(
            "Page.createIsolatedWorld",
            { frameId, worldName: BROWSER_WORLD },
            sessionId,
        );
        await this.#send(
            "Runtime.addBinding",
            { name: BROWSER_BINDING, executionContextName: BROWSER_WORLD },
            sessionId,
        );
        await this.#send(
            "Runtime.evaluate",
            {
                expression: "globalThis.__happyStart?.()",
                contextId: executionContextId,
                returnByValue: true,
            },
            sessionId,
        );
    }

    #report(sessionId: string | undefined, contextId: number, payload: string): void {
        if (sessionId === undefined) return;
        const attached = this.#sessions.get(sessionId);
        if (attached === undefined) return;
        let message: Record<string, unknown>;
        try {
            message = JSON.parse(payload) as Record<string, unknown>;
        } catch {
            return;
        }
        const tab = this.#tabs.get(attached.tabId);
        switch (message.type) {
            case "ready":
                if (message.top === true && attached.type === "page" && tab !== undefined) {
                    tab.topContextId = contextId;
                    if (this.#activeTabId === tab.id) void this.#resize();
                }
                return;
            case "page":
                if (tab !== undefined && attached.type === "page") {
                    const faviconUrl =
                        typeof message.faviconUrl === "string" ? message.faviconUrl : null;
                    if (tab.faviconUrl !== faviconUrl) {
                        tab.faviconUrl = faviconUrl;
                        this.#observer.changed();
                    }
                }
                return;
            case "focus":
                if (message.editable === true) this.#lastFocus = { sessionId, contextId };
                this.#observer.focus({
                    type: "focus",
                    tabId: attached.tabId,
                    editable: message.editable === true,
                    inputType: nullableString(message.inputType),
                    inputMode: nullableString(message.inputMode),
                    autocomplete: nullableString(message.autocomplete),
                    origin: String(message.origin ?? ""),
                });
                return;
            case "select": {
                const id = createId();
                const options = Array.isArray(message.options) ? message.options : [];
                this.#prompts.set(id, {
                    sessionId,
                    contextId,
                    selectId: Number(message.selectId),
                    prompt: {
                        id,
                        tabId: attached.tabId,
                        type: "select",
                        options: options.slice(0, 5_000).map((raw: unknown, index) => {
                            const option = (raw ?? {}) as Record<string, unknown>;
                            return {
                                index,
                                label: String(option.label ?? "").slice(0, 1_000),
                                value: String(option.value ?? "").slice(0, 1_000),
                                disabled: option.disabled === true,
                                group: nullableString(option.group),
                            };
                        }),
                        selectedIndex: Number.isInteger(message.selectedIndex)
                            ? Math.max(-1, Number(message.selectedIndex))
                            : -1,
                    },
                });
                this.#observer.changed();
                return;
            }
        }
    }

    #downloadBegan(p: Record<string, unknown>): void {
        const id = String(p.guid);
        const frameId = String(p.frameId ?? "");
        this.#downloads.set(id, {
            id,
            tabId: this.#tabs.has(frameId) ? frameId : null,
            fileName: String(p.suggestedFilename ?? "download"),
            url: String(p.url ?? ""),
            state: "inProgress",
            receivedBytes: 0,
            totalBytes: null,
        });
        while (this.#downloads.size > MAX_DOWNLOADS)
            this.#downloads.delete(this.#downloads.keys().next().value!);
        this.#observer.changed();
    }

    #downloadProgressed(p: Record<string, unknown>): void {
        const download = this.#downloads.get(String(p.guid));
        if (download === undefined) return;
        const state = p.state === "completed" || p.state === "canceled" ? p.state : "inProgress";
        const total = Number(p.totalBytes);
        this.#downloads.set(download.id, {
            ...download,
            state,
            receivedBytes: Math.max(0, Math.round(Number(p.receivedBytes) || 0)),
            totalBytes: Number.isFinite(total) && total > 0 ? Math.round(total) : null,
        });
        // Progress arrives many times a second; viewers hear about the start and the end.
        if (state !== "inProgress") this.#observer.changed();
    }

    // Helpers

    /**
     * Makes sure viewers see the page as it is now: unless Chrome paints within
     * `FRESH_FRAME_MS`, the active tab is captured and sent as a frame. Asking again restarts
     * the wait.
     */
    #expectFreshFrame(): void {
        if (this.#freshFrame !== undefined) clearTimeout(this.#freshFrame);
        const baseline = this.#frameSequence;
        this.#freshFrame = setTimeout(() => {
            this.#freshFrame = undefined;
            if (this.#frameSequence !== baseline) return;
            void this.#captureFrame().catch((error: unknown) => this.#warn("capture frame", error));
        }, FRESH_FRAME_MS);
        this.#freshFrame.unref();
    }

    async #captureFrame(): Promise<void> {
        const cast = this.#cast;
        const tab = this.#activeTabId === undefined ? undefined : this.#tabs.get(this.#activeTabId);
        if (cast === undefined || tab === undefined || tab.sessionId !== cast.sessionId) return;
        // Ordered with Chrome's own frames: one painted meanwhile is newer and wins.
        const sequence = ++this.#frameSequence;
        const { cssVisualViewport } = await this.#send<{
            cssVisualViewport: { clientWidth: number; clientHeight: number };
        }>("Page.getLayoutMetrics", {}, cast.sessionId);
        const { data } = await this.#send<{ data: string }>(
            "Page.captureScreenshot",
            { format: "jpeg", quality: 75, optimizeForSpeed: true },
            cast.sessionId,
        );
        if (sequence <= this.#deliveredSequence || this.#cast !== cast) return;
        const jpeg = Buffer.from(data, "base64");
        const size = jpegSize(jpeg);
        this.#deliveredSequence = sequence;
        this.#observer.frame({
            tabId: tab.id,
            jpeg,
            width: size?.width ?? 0,
            height: size?.height ?? 0,
            viewportWidth: Math.round(cssVisualViewport.clientWidth),
            viewportHeight: Math.round(cssVisualViewport.clientHeight),
            timestamp: Date.now(),
        });
    }

    /**
     * Streams the active tab at the wanted size, one change at a time. Tab switches, attaches and
     * viewers all ask for it; overlapping changes could start a screencast twice on one tab,
     * which Chrome refuses, so asks during a change run it once more.
     */
    #recast(): Promise<void> {
        this.#castAgain = true;
        if (this.#casting === undefined) {
            const run = async () => {
                // Yield first, so `#casting` is set before a change that finishes at once ends.
                await Promise.resolve();
                try {
                    while (this.#castAgain) {
                        this.#castAgain = false;
                        await this.#applyScreencast();
                    }
                } finally {
                    this.#casting = undefined;
                }
            };
            this.#casting = run();
        }
        return this.#casting;
    }

    async #applyScreencast(): Promise<void> {
        const wanted = this.#screencast;
        const tab = this.#activeTabId === undefined ? undefined : this.#tabs.get(this.#activeTabId);
        const next =
            wanted === undefined || tab?.sessionId === undefined
                ? undefined
                : { sessionId: tab.sessionId, ...wanted };
        const cast = this.#cast;
        if (
            cast !== undefined &&
            next !== undefined &&
            cast.sessionId === next.sessionId &&
            cast.maxWidth === next.maxWidth &&
            cast.maxHeight === next.maxHeight
        )
            return;
        if (cast !== undefined) {
            this.#cast = undefined;
            this.#pending = undefined;
            await this.#send("Page.stopScreencast", {}, cast.sessionId).catch(() => undefined);
        }
        if (next === undefined) return;
        try {
            await this.#send(
                "Page.startScreencast",
                {
                    format: "jpeg",
                    quality: 75,
                    maxWidth: next.maxWidth,
                    maxHeight: next.maxHeight,
                    everyNthFrame: 1,
                },
                next.sessionId,
            );
            this.#cast = next;
            this.#expectFreshFrame();
        } catch (error: unknown) {
            this.#warn("start screencast", error);
        }
    }

    /**
     * Sizes the active tab to the viewport, one resize at a time. Viewers, tab switches and the
     * window measurement all ask for one; overlapping resizes could leave the window at an older
     * size, so asks during a resize run it once more with the latest viewport.
     */
    #resize(): Promise<void> {
        this.#resizeAgain = true;
        if (this.#resizing === undefined) {
            const run = async () => {
                // Yield first, so `#resizing` is set before a resize that finishes at once ends.
                await Promise.resolve();
                try {
                    while (this.#resizeAgain) {
                        this.#resizeAgain = false;
                        if (this.#activeTabId !== undefined)
                            await this.#applyViewport(this.#activeTabId);
                    }
                    this.#expectFreshFrame();
                } finally {
                    this.#resizing = undefined;
                }
            };
            this.#resizing = run();
        }
        return this.#resizing;
    }

    async #applyViewport(tabId: string): Promise<void> {
        const viewport = this.#viewport;
        if (viewport === undefined || !this.#tabs.has(tabId)) return;
        try {
            const { windowId } = await this.#send<{ windowId: number }>(
                "Browser.getWindowForTarget",
                { targetId: tabId },
            );
            await this.#send("Browser.setWindowBounds", {
                windowId,
                bounds: {
                    width: Math.max(viewport.width, MIN_WINDOW_WIDTH),
                    height: viewport.height + this.#windowChromeHeight,
                    windowState: "normal",
                },
            });
        } catch (error: unknown) {
            this.#warn("resize window", error);
        }
        const tab = this.#tabs.get(tabId);
        if (tab === undefined) return;
        await this.#narrow(tab, viewport.width < MIN_WINDOW_WIDTH ? viewport : undefined);
        await this.#measureWindow(tab);
    }

    /** Narrows the page inside its window to `width`, or lets it fill the window again. */
    async #narrow(tab: Tab, size: { width: number; height: number } | undefined): Promise<void> {
        if (tab.sessionId === undefined || (size === undefined && tab.narrowWidth === undefined))
            return;
        try {
            if (size === undefined) {
                await this.#send("Emulation.clearDeviceMetricsOverride", {}, tab.sessionId);
                tab.narrowWidth = undefined;
                return;
            }
            // Height, scale and screen stay the window's and the display's own (0 keeps each).
            await this.#send(
                "Emulation.setDeviceMetricsOverride",
                { width: size.width, height: size.height, deviceScaleFactor: 0, mobile: false },
                tab.sessionId,
            );
            tab.narrowWidth = size.width;
        } catch (error: unknown) {
            this.#warn("narrow page", error);
        }
    }

    /**
     * Learns how tall the window's own frame is, so the page gets exactly the controller's size
     * while the window around it keeps the outer and inner sizes of a real one.
     */
    async #measureWindow(tab: Tab): Promise<void> {
        const viewport = this.#viewport;
        if (
            viewport === undefined ||
            this.#activeTabId !== tab.id ||
            tab.sessionId === undefined ||
            tab.topContextId === undefined
        )
            return;
        const { sessionId, topContextId } = tab;
        const read = async () => {
            const { result } = await this.#send<{ result: { value?: unknown } }>(
                "Runtime.evaluate",
                {
                    expression: "globalThis.__happyViewport()",
                    contextId: topContextId,
                    returnByValue: true,
                },
                sessionId,
            );
            return String(result.value);
        };
        try {
            // Mid-resize a page can report the new outer size with the old inner one; only two
            // matching readings describe the window as it is.
            // A background tab's frame says nothing about the window the viewer is shown.
            const first = await read();
            await new Promise((resolve) => setTimeout(resolve, 100));
            if ((await read()) !== first || this.#activeTabId !== tab.id) return;
            const [, innerHeight, , outerHeight] = JSON.parse(first) as number[];
            const chrome = (outerHeight ?? 0) - (innerHeight ?? 0);
            if (
                innerHeight !== viewport.height &&
                chrome >= 0 &&
                chrome < 400 &&
                chrome !== this.#windowChromeHeight
            ) {
                this.#windowChromeHeight = chrome;
                void this.#resize();
            }
        } catch {
            // The page may be between documents; the next activation measures again.
        }
    }

    async #readClientHints(): Promise<ClientHints | undefined> {
        let targetId: string | undefined;
        try {
            ({ targetId } = await this.#send<{ targetId: string }>("Target.createTarget", {
                url: "about:blank",
                background: true,
            }));
            this.#internalTargets.add(targetId);
            const { sessionId } = await this.#send<{ sessionId: string }>("Target.attachToTarget", {
                targetId,
                flatten: true,
            });
            this.#probeSessionId = sessionId;
            await this.#send(
                "Fetch.enable",
                { patterns: [{ urlPattern: CLIENT_HINTS_PROBE_URL }] },
                sessionId,
            );
            await this.#send("Page.navigate", { url: CLIENT_HINTS_PROBE_URL }, sessionId);
            const hints = await this.#evaluateClientHints(sessionId);
            const rename = (list: readonly { brand: string; version: string }[] | undefined) =>
                (list ?? []).map((entry) =>
                    entry.brand === "HeadlessChrome" ? { ...entry, brand: "Google Chrome" } : entry,
                );
            return completeClientHints(
                {
                    brands: rename(hints.brands),
                    fullVersionList: rename(hints.fullVersionList),
                    platform: hints.platform ?? "",
                    platformVersion: hints.platformVersion ?? "",
                    architecture: hints.architecture ?? "",
                    model: hints.model ?? "",
                    mobile: hints.mobile === true,
                    bitness: hints.bitness ?? "",
                    wow64: hints.wow64 === true,
                },
                {
                    fullVersion: this.#product.split("/")[1] ?? "",
                    platformVersion: await readMacOSVersion(this.#options.platform),
                    arch: process.arch,
                },
            );
        } catch (error: unknown) {
            this.#warn("read client hints", error);
            return undefined;
        } finally {
            this.#probeSessionId = undefined;
            if (targetId !== undefined)
                await this.#send("Target.closeTarget", { targetId }).catch(() => undefined);
        }
    }

    /** Waits for the probe page to commit, then reads every client hint a site could ask for. */
    async #evaluateClientHints(sessionId: string): Promise<ClientHints> {
        for (let attempt = 0; attempt < 50; attempt += 1) {
            const { frameTree } = await this.#send<{ frameTree: { frame: { id: string } } }>(
                "Page.getFrameTree",
                {},
                sessionId,
            );
            const { executionContextId } = await this.#send<{ executionContextId: number }>(
                "Page.createIsolatedWorld",
                { frameId: frameTree.frame.id, worldName: `${BROWSER_WORLD}-probe` },
                sessionId,
            );
            const { result } = await this.#send<{ result: { value?: unknown } }>(
                "Runtime.evaluate",
                {
                    expression: `location.href === ${JSON.stringify(CLIENT_HINTS_PROBE_URL)} && navigator.userAgentData ? navigator.userAgentData.getHighEntropyValues(["architecture", "bitness", "model", "platformVersion", "fullVersionList", "wow64"]).then((v) => JSON.stringify(v)) : null`,
                    contextId: executionContextId,
                    awaitPromise: true,
                    returnByValue: true,
                },
                sessionId,
            );
            if (typeof result.value === "string") return JSON.parse(result.value) as ClientHints;
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        throw new Error("The client hints page did not load.");
    }

    #tab(tabId: string): Tab {
        const tab = this.#tabs.get(tabId);
        if (tab === undefined) throw new BrowserError("not_found", "That tab is not open.");
        return tab;
    }

    #tabSession(tabId: string): string {
        const tab = this.#tab(tabId);
        if (tab.sessionId === undefined)
            throw new BrowserError("not_found", "That tab is still opening.");
        return tab.sessionId;
    }

    #activeSession(): string {
        if (this.#activeTabId === undefined) throw new BrowserError("not_found", "No tab is open.");
        return this.#tabSession(this.#activeTabId);
    }

    #selectionWorld(): { sessionId: string; contextId: number } | undefined {
        const focus = this.#lastFocus;
        if (focus !== undefined && this.#sessions.has(focus.sessionId)) return focus;
        const tab = this.#activeTabId === undefined ? undefined : this.#tabs.get(this.#activeTabId);
        if (tab?.sessionId === undefined || tab.topContextId === undefined) return undefined;
        return { sessionId: tab.sessionId, contextId: tab.topContextId };
    }

    #pendingPrompt<Type extends BrowserPrompt["type"]>(
        promptId: string,
        type: Type,
    ): Extract<PendingPrompt, { prompt: { type: Type } }> {
        const pending = this.#prompts.get(promptId);
        if (pending === undefined || pending.prompt.type !== type)
            throw new BrowserError("not_found", "That question is no longer open.");
        return pending as Extract<PendingPrompt, { prompt: { type: Type } }>;
    }

    async #send<Result = Record<string, unknown>>(
        method: string,
        params: Record<string, unknown> = {},
        sessionId?: string,
    ): Promise<Result> {
        return await this.#connection.send<Result>(method, params, sessionId);
    }

    #warn(what: string, error: unknown): void {
        this.#options.warn?.(
            `browser:${what.replaceAll(" ", "-")} ${error instanceof Error ? error.message : String(error)}`,
        );
    }
}

interface TargetInfo {
    readonly targetId: string;
    readonly type: string;
    readonly url: string;
    readonly title: string;
    readonly openerId?: string;
}

async function cropFrame(jpeg: Buffer, width: number, height: number): Promise<Buffer> {
    const sharp = (await import("sharp")).default;
    return await sharp(jpeg)
        .extract({ left: 0, top: 0, width, height })
        .jpeg({ quality: 75 })
        .toBuffer();
}

function isBlank(url: string): boolean {
    return url === "" || url === "about:blank" || url.startsWith("chrome://newtab");
}

function isWeb(url: string): boolean {
    return url.startsWith("http://") || url.startsWith("https://");
}

function nullableString(value: unknown): string | null {
    return typeof value === "string" ? value.slice(0, 256) : null;
}

function pressedButton(buttons: number): "left" | "middle" | "right" | "none" {
    if (buttons & 1) return "left";
    if (buttons & 2) return "right";
    if (buttons & 4) return "middle";
    return "none";
}
