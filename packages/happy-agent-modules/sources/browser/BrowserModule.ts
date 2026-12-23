import { createWriteStream } from "node:fs";
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";

import type { AgentModule } from "@slopus/happy-agent-base";
import { createId } from "@paralleldrive/cuid2";
import { Value } from "@sinclair/typebox/value";
import { asyncLock, delay, detach, isAbortedError, type Context } from "@steve.kite/stdlib";

import type { ConfigModule } from "../config/index.js";
import {
    BROWSER_IDLE_SHUTDOWN_MS,
    BROWSER_MAX_UPLOAD_BYTES,
    BROWSER_STREAM_PROTOCOL,
    BrowserError,
    browserViewerMessageSchema,
    type BrowserCrash,
    type BrowserPromptAnswer,
    type BrowserState,
    type BrowserStatus,
    type BrowserTab,
    type BrowserUpload,
    type BrowserViewerMessage,
    type BrowserViewerSink,
} from "./Browser.js";
import {
    installedBrowserLauncher,
    type BrowserApplication,
    type BrowserExit,
    type BrowserLaunch,
    type BrowserLauncher,
} from "./BrowserLauncher.js";
import { headlessBrowserArguments, windowBrowserArguments } from "./impl/browserLaunchArguments.js";
import { browserNavigationUrl } from "./impl/browserNavigationUrl.js";
import {
    browserProfileOwner,
    isProcessAlive,
    prepareBrowserProfile,
} from "./impl/browserProfile.js";
import { BrowserSession, type BrowserSessionFrame } from "./impl/BrowserSession.js";
import { BrowserViewer } from "./impl/BrowserViewer.js";
import { CdpConnection } from "./impl/CdpConnection.js";
import { keepAwake } from "./impl/keepAwake.js";

/** A viewer as its transport holds it. */
export interface BrowserViewerHandle {
    readonly id: string;
    /** One message from the viewer, exactly as it arrived; invalid ones are answered with an error. */
    message(message: unknown): void;
    /** The transport closed. */
    close(): void;
}

export interface BrowserModuleOptions {
    /** How long the browser runs with nobody watching. */
    readonly idleShutdownMs?: number;
    readonly platform?: NodeJS.Platform;
}

const STATE_BROADCAST_MS = 30;
const PING_MS = 15_000;
const STOP_GRACE_MS = 5_000;
const WINDOW_POLL_MS = 2_000;
const UPLOAD_RETENTION_MS = 60 * 60_000;
const DOWNLOAD_RETENTION_MS = 24 * 60 * 60_000;
const MAX_RESTARTS = 5;
/** A browser that ran this long before crashing earns its restart attempts back. */
const STABLE_RUN_MS = 60_000;
const MAX_SCREENCAST_WIDTH = 2_560;
const MAX_SCREENCAST_HEIGHT = 1_600;
const DEFAULT_VIEWPORT = { width: 1280, height: 800 };

/**
 * The personal browser: the person's own Chrome, run by the daemon on a profile of its own.
 *
 * The person signs in to their accounts in it once and then sees the same live session in the
 * desktop sidebar and on their phone. The daemon owns it, not the desktop app, so it keeps
 * running with every window closed, and a phone reaches it through the same API as everything
 * else.
 *
 * It runs headless and is drawn by its viewers from screencast frames, so it never steals focus
 * or shows a second Dock icon. When the person needs what headless cannot do — Google sign-in,
 * installing an extension, a passkey — `openWindow` stops it and opens the same profile as an
 * ordinary Chrome window, without any automation; closing that window brings the headless
 * browser back.
 *
 * Chrome starts when the first viewer arrives and stops after fifteen minutes without one. The
 * profile keeps the person signed in and the tabs come back on the next start. Nothing here is
 * durable state of the daemon's own: the profile is Chrome's, and everything else is live.
 */
export class BrowserModule implements AgentModule {
    readonly name = "browser";

    readonly #config: ConfigModule;
    #launcher: BrowserLauncher;
    #idleShutdownMs: number;
    #platform: NodeJS.Platform;
    readonly #lock = asyncLock();
    readonly #viewers = new Map<string, BrowserViewer>();
    readonly #uploads = new Map<string, BrowserUpload & { readonly path: string }>();
    #status: BrowserStatus = "stopped";
    #application: BrowserApplication | undefined;
    #version = "";
    #message: string | undefined;
    #crash: BrowserCrash | null = null;
    #revision = 0;
    #launch: BrowserLaunch | undefined;
    #session: BrowserSession | undefined;
    #startedAt = 0;
    #restarts = 0;
    /** The Chrome open as a window: one this daemon started, or one it found holding the profile. */
    #window: { readonly pid: number | undefined; readonly launch?: BrowserLaunch } | undefined;
    #windowWatch: ReturnType<typeof setInterval> | undefined;
    #controllerId: string | undefined;
    #sizeSourceId: string | undefined;
    #lastFrame: BrowserSessionFrame | undefined;
    #frameHeld = false;
    #broadcast: ReturnType<typeof setTimeout> | undefined;
    #saveTabs: ReturnType<typeof setTimeout> | undefined;
    #idle: ReturnType<typeof setTimeout> | undefined;
    #ping: ReturnType<typeof setInterval> | undefined;
    #releaseAwake: (() => void) | undefined;
    #lifetime: Context | undefined;
    #tabsWritten: Promise<void> = Promise.resolve();
    #closed = false;

    constructor(config: ConfigModule) {
        this.#config = config;
        this.#launcher = installedBrowserLauncher;
        this.#idleShutdownMs = BROWSER_IDLE_SHUTDOWN_MS;
        this.#platform = process.platform;
    }

    /**
     * A module whose machine boundary is replaced. Real Chrome cannot start inside the agent's
     * own sandbox, so a test drives the module against a fake browser on a fake pipe instead.
     */
    static withLauncher(
        config: ConfigModule,
        launcher: BrowserLauncher,
        options: BrowserModuleOptions = {},
    ): BrowserModule {
        const module = new BrowserModule(config);
        module.#launcher = launcher;
        module.#idleShutdownMs = options.idleShutdownMs ?? BROWSER_IDLE_SHUTDOWN_MS;
        module.#platform = options.platform ?? process.platform;
        return module;
    }

    // State

    state(): BrowserState {
        const session = this.#status === "running" ? this.#session : undefined;
        return {
            status: this.#status,
            application:
                this.#application === undefined
                    ? null
                    : {
                          name: this.#application.name,
                          version: this.#application.version || this.#version,
                      },
            ...(this.#message === undefined ? {} : { message: this.#message }),
            revision: this.#revision,
            activeTabId: session?.activeTabId ?? null,
            tabs: session?.tabs() ?? [],
            viewers: [...this.#viewers.values()].map((viewer) => ({
                id: viewer.id,
                name: viewer.name,
                controlling: viewer.id === this.#controllerId,
            })),
            controllerId: this.#controllerId ?? null,
            prompts: session?.prompts() ?? [],
            downloads: this.#session?.downloads() ?? [],
            crash: this.#crash,
        };
    }

    // Lifecycle

    /** Starts the headless browser. Starting one that runs, or is open as a window, changes nothing. */
    async start(ctx: Context): Promise<BrowserState> {
        this.#lifetime ??= detach(ctx).named("browser");
        await this.#lock.runInLock(ctx, async () => await this.#start(ctx));
        return this.state();
    }

    /** Stops the browser, including a window the person has open. The profile and tabs are kept. */
    async stop(ctx: Context): Promise<BrowserState> {
        await this.#lock.runInLock(ctx, async () => {
            this.#crash = null;
            await this.#stop(ctx, true);
        });
        return this.state();
    }

    /**
     * Opens the profile as an ordinary Chrome window on this computer, for what headless cannot
     * do. One profile can only be open in one Chrome, so the headless browser stops first.
     */
    async openWindow(ctx: Context): Promise<BrowserState> {
        await this.#lock.runInLock(ctx, async () => {
            if (this.#status === "window") return;
            const application = await this.#findApplication();
            await this.#stop(ctx, false);
            await this.#prepareFolders();
            await prepareBrowserProfile(this.#profile);
            const launch = this.#launcher.launch(
                application,
                windowBrowserArguments(this.#profile),
                { pipe: false },
            );
            const window = { pid: launch.pid, launch };
            this.#window = window;
            this.#setStatus("window");
            void launch.exited.then(() => {
                if (this.#window === window) void this.#windowClosed();
            });
        });
        return this.state();
    }

    // Tabs

    async newTab(
        ctx: Context,
        input: { readonly url?: string; readonly activate?: boolean },
    ): Promise<{ tab: BrowserTab; browser: BrowserState }> {
        const session = await this.#running(ctx);
        const url = input.url === undefined ? "about:blank" : browserNavigationUrl(input.url);
        const tabId = await session.newTab(url, input.activate ?? true);
        const tab = session.tabs().find((candidate) => candidate.id === tabId);
        if (tab === undefined) throw new BrowserError("not_found", "The new tab closed at once.");
        return { tab, browser: this.state() };
    }

    async closeTab(ctx: Context, tabId: string): Promise<BrowserState> {
        await (await this.#running(ctx)).closeTab(tabId);
        return this.state();
    }

    async activateTab(ctx: Context, tabId: string): Promise<BrowserState> {
        await (await this.#running(ctx)).activateTab(tabId);
        return this.state();
    }

    async navigate(ctx: Context, tabId: string, url: string): Promise<BrowserState> {
        const target = browserNavigationUrl(url);
        await (await this.#running(ctx)).navigate(tabId, target);
        return this.state();
    }

    async goBack(ctx: Context, tabId: string): Promise<BrowserState> {
        await (await this.#running(ctx)).goBack(tabId);
        return this.state();
    }

    async goForward(ctx: Context, tabId: string): Promise<BrowserState> {
        await (await this.#running(ctx)).goForward(tabId);
        return this.state();
    }

    async reload(ctx: Context, tabId: string): Promise<BrowserState> {
        await (await this.#running(ctx)).reload(tabId);
        return this.state();
    }

    async stopLoading(ctx: Context, tabId: string): Promise<BrowserState> {
        await (await this.#running(ctx)).stopLoading(tabId);
        return this.state();
    }

    // Native UI

    async answerPrompt(
        ctx: Context,
        promptId: string,
        answer: BrowserPromptAnswer,
    ): Promise<BrowserState> {
        const session = await this.#running(ctx);
        const prompt = session.prompts().find((candidate) => candidate.id === promptId);
        if (prompt === undefined)
            throw new BrowserError("not_found", "That question is no longer open.");
        if (prompt.type === "dialog" && "accept" in answer) {
            await session.answerDialog(promptId, answer.accept, answer.promptText);
        } else if (prompt.type === "select" && "index" in answer) {
            if (answer.index !== null && answer.index >= prompt.options.length)
                throw new BrowserError("invalid_request", "That option does not exist.");
            await session.answerSelect(promptId, answer.index);
        } else if (prompt.type === "file" && "uploadIds" in answer) {
            const paths = answer.uploadIds.map((id) => {
                const upload = this.#uploads.get(id);
                if (upload === undefined)
                    throw new BrowserError("not_found", "That uploaded file is gone.");
                return upload.path;
            });
            await session.answerFile(promptId, paths);
        } else {
            throw new BrowserError("invalid_request", "That answer does not fit the question.");
        }
        return this.state();
    }

    /** Keeps a file a viewer chose, so a page's file chooser can be given it. */
    async upload(
        ctx: Context,
        name: string,
        body: AsyncIterable<Uint8Array>,
    ): Promise<BrowserUpload> {
        void ctx;
        await this.#prepareFolders();
        await this.#pruneUploads();
        const id = createId();
        const fileName = safeFileName(name);
        const directory = join(this.#uploadsPath, id);
        await mkdir(directory, { mode: 0o700 });
        const path = join(directory, fileName);
        let size = 0;
        try {
            await pipeline(
                body,
                async function* (source: AsyncIterable<Uint8Array>) {
                    for await (const chunk of source) {
                        size += chunk.byteLength;
                        if (size > BROWSER_MAX_UPLOAD_BYTES)
                            throw new BrowserError(
                                "invalid_request",
                                "Files up to 100 MB can be uploaded.",
                            );
                        yield chunk;
                    }
                },
                createWriteStream(path, { mode: 0o600 }),
            );
        } catch (error: unknown) {
            await rm(directory, { force: true, recursive: true });
            throw error;
        }
        const upload = { id, name: fileName, size, path };
        this.#uploads.set(id, upload);
        return { id, name: fileName, size };
    }

    /** A finished download, for a viewer to fetch. */
    async download(
        ctx: Context,
        downloadId: string,
    ): Promise<{ path: string; fileName: string; size: number }> {
        void ctx;
        const download = this.#session?.downloads().find((item) => item.id === downloadId);
        if (
            download === undefined ||
            download.state !== "completed" ||
            !/^[\w-]+$/.test(downloadId)
        )
            throw new BrowserError("not_found", "That download is not available.");
        const path = join(this.#downloadsPath, downloadId);
        try {
            const information = await stat(path);
            return { path, fileName: download.fileName, size: information.size };
        } catch {
            throw new BrowserError("not_found", "That download is not available.");
        }
    }

    // Viewers

    /**
     * Adds a viewer behind one transport. The viewer exists until `close`; the first one starts
     * the browser, and the last one leaving starts the idle countdown.
     */
    openViewer(ctx: Context, name: string | null, sink: BrowserViewerSink): BrowserViewerHandle {
        if (this.#closed)
            throw new BrowserError("browser_unavailable", "The browser has shut down.");
        this.#lifetime ??= detach(ctx).named("browser");
        const lifetime = this.#lifetime;
        // Every close says why, in the log and to the viewer: the WebSocket close reason.
        const logged: BrowserViewerSink = {
            sendMessage: (message) => sink.sendMessage(message),
            sendFrame: (packet) => sink.sendFrame(packet),
            get bufferedAmount() {
                return sink.bufferedAmount;
            },
            close: (reason) => {
                lifetime.log.info(
                    `browser:viewer-closed id=${viewer.id} name=${JSON.stringify(viewer.name)} reason=${JSON.stringify(reason)}`,
                );
                sink.close(reason);
            },
        };
        const viewer: BrowserViewer = new BrowserViewer(name?.slice(0, 128) ?? null, logged, () =>
            this.#viewerReady(),
        );
        this.#viewers.set(viewer.id, viewer);
        if (this.#viewers.size === 1) {
            this.#releaseAwake = keepAwake(this.#platform);
            this.#ping = setInterval(() => {
                for (const each of this.#viewers.values()) each.send({ type: "ping" });
            }, PING_MS);
            this.#ping.unref();
        }
        this.#updateIdle();
        viewer.send({
            type: "hello",
            protocol: BROWSER_STREAM_PROTOCOL,
            viewerId: viewer.id,
            browser: this.state(),
        });
        this.#changed();
        if (this.#status === "stopped") {
            const lifetime = this.#lifetime;
            void this.start(lifetime).catch((error: unknown) => {
                if (!(error instanceof BrowserError))
                    lifetime.log.warn(`browser:start-failed ${describeError(error)}`);
            });
        }
        return {
            id: viewer.id,
            message: (message) => this.#viewerMessage(viewer, message),
            close: () => this.#closeViewer(viewer),
        };
    }

    /** Messages a viewer sent over `POST`, for the streaming HTTP transport. */
    viewerMessages(ctx: Context, viewerId: string, messages: readonly unknown[]): void {
        void ctx;
        const viewer = this.#viewers.get(viewerId);
        if (viewer === undefined || viewer.closed)
            throw new BrowserError("not_found", "That viewer is not connected.");
        for (const message of messages) this.#viewerMessage(viewer, message);
    }

    /** Ends every viewer and the browser. A window the person has open is left alone. */
    async close(): Promise<void> {
        if (this.#closed) return;
        this.#closed = true;
        for (const viewer of this.#viewers.values()) {
            viewer.close("Happy Agent is shutting down.");
            this.#closeViewer(viewer);
        }
        for (const timer of [this.#broadcast, this.#saveTabs, this.#idle])
            if (timer !== undefined) clearTimeout(timer);
        if (this.#windowWatch !== undefined) clearInterval(this.#windowWatch);
        // A start still under way finishes first, so nothing it launches outlives the module.
        const lifetime = this.#lifetime;
        if (lifetime !== undefined)
            await this.#lock.runInLock(lifetime, async () => {
                if (this.#launch !== undefined) await this.#stopHeadless(lifetime);
            });
        await this.#tabsWritten;
    }

    // Internals: lifecycle

    get #profile(): string {
        return join(this.#config.browserHome, "profiles", "default");
    }

    get #downloadsPath(): string {
        return join(this.#config.browserHome, "downloads");
    }

    get #uploadsPath(): string {
        return join(this.#config.browserHome, "uploads");
    }

    get #tabsPath(): string {
        return join(this.#config.browserHome, "tabs.json");
    }

    async #findApplication(): Promise<BrowserApplication> {
        this.#application ??= await this.#launcher.application();
        if (this.#application !== undefined) return this.#application;
        this.#message =
            this.#platform === "darwin"
                ? "No browser was found. Install Google Chrome to use the browser in Happy."
                : "The browser in Happy is available on macOS for now.";
        this.#setStatus("unavailable");
        throw new BrowserError("browser_unavailable", this.#message);
    }

    async #start(ctx: Context): Promise<void> {
        if (this.#closed)
            throw new BrowserError("browser_unavailable", "The browser has shut down.");
        if (this.#status === "running" || this.#status === "window") return;
        const application = await this.#findApplication();
        this.#message = undefined;
        this.#setStatus("starting");
        try {
            await this.#prepareFolders();
            const owner = await browserProfileOwner(this.#profile);
            if (owner !== undefined) {
                this.#watchWindow(owner);
                return;
            }
            await prepareBrowserProfile(this.#profile);
            const screen = await this.#launcher.screen();
            const launch = this.#launcher.launch(
                application,
                headlessBrowserArguments(this.#profile, screen, application),
                { pipe: true },
            );
            if (launch.pipe === undefined) throw new Error("The browser started without a pipe.");
            const connection = new CdpConnection(launch.pipe.input, launch.pipe.output);
            const lifetime = (this.#lifetime ??= detach(ctx).named("browser"));
            const session = new BrowserSession(
                connection,
                {
                    changed: () => this.#changed(),
                    frame: (frame) => this.#frame(frame),
                    focus: (focus) => {
                        for (const viewer of this.#viewers.values()) viewer.send(focus);
                    },
                },
                {
                    downloadsPath: this.#downloadsPath,
                    platform: this.#platform,
                    warn: (message) => lifetime.log.debug(message),
                },
            );
            this.#launch = launch;
            this.#session = session;
            this.#startedAt = Date.now();
            void launch.exited.then((exit) => this.#exited(launch, exit));
            try {
                const saved = await this.#savedTabs();
                await session.initialize(saved.urls, saved.active);
            } catch (error: unknown) {
                launch.kill("SIGKILL");
                throw error;
            }
            this.#version = session.product.split("/")[1] ?? "";
            this.#crash = null;
            this.#setStatus("running");
            await this.#applyViewport();
            await this.#updateScreencast();
            this.#updateIdle();
        } catch (error: unknown) {
            if (this.#status === "starting") {
                this.#launch = undefined;
                this.#session = undefined;
                this.#message = "The browser could not be started.";
                this.#setStatus("stopped");
            }
            if (error instanceof BrowserError) throw error;
            ctx.log.warn(`browser:start-failed ${describeError(error)}`);
            throw new BrowserError("browser_unavailable", "The browser could not be started.");
        }
    }

    async #stop(ctx: Context, includingWindow: boolean): Promise<void> {
        if (this.#status === "window") {
            if (!includingWindow) return;
            const window = this.#window;
            this.#window = undefined;
            if (this.#windowWatch !== undefined) clearInterval(this.#windowWatch);
            this.#windowWatch = undefined;
            if (window?.launch !== undefined) {
                window.launch.kill("SIGTERM");
                const exited = await Promise.race([
                    window.launch.exited.then(() => true),
                    delay(ctx, STOP_GRACE_MS).then(
                        () => false,
                        () => false,
                    ),
                ]);
                if (!exited) window.launch.kill("SIGKILL");
            } else if (window?.pid !== undefined) {
                await stopProcess(ctx, window.pid);
            }
            this.#setStatus("stopped");
            return;
        }
        if (this.#launch !== undefined) await this.#stopHeadless(ctx);
        if (this.#status !== "unavailable") this.#setStatus("stopped");
    }

    async #stopHeadless(ctx: Context): Promise<void> {
        const launch = this.#launch;
        const session = this.#session;
        if (launch === undefined) return;
        this.#setStatus("stopping");
        await this.#writeTabs();
        await session?.close().catch(() => undefined);
        const exited = await Promise.race([
            launch.exited.then(() => true),
            delay(ctx, STOP_GRACE_MS).then(
                () => false,
                () => false,
            ),
        ]);
        if (!exited) {
            launch.kill("SIGKILL");
            await launch.exited;
        }
        if (this.#launch === launch) {
            this.#launch = undefined;
            this.#session = undefined;
        }
        this.#lastFrame = undefined;
        this.#frameHeld = false;
    }

    #exited(launch: BrowserLaunch, exit: BrowserExit): void {
        if (this.#launch !== launch) return;
        this.#launch = undefined;
        this.#session = undefined;
        this.#lastFrame = undefined;
        this.#frameHeld = false;
        if (this.#status === "stopping" || this.#closed) return;
        if (Date.now() - this.#startedAt >= STABLE_RUN_MS) this.#restarts = 0;
        const restarting = this.#viewers.size > 0 && this.#restarts < MAX_RESTARTS;
        this.#crash = { message: describeExit(exit), at: Date.now(), restarting };
        this.#setStatus(restarting ? "starting" : "stopped");
        if (!restarting) return;
        const attempt = this.#restarts++;
        const lifetime = this.#lifetime!;
        void (async () => {
            try {
                await delay(lifetime, Math.min(30_000, 1_000 * 2 ** attempt));
                this.#status = "stopped";
                if (this.#viewers.size === 0 || this.#closed) {
                    if (this.#crash !== null) this.#crash = { ...this.#crash, restarting: false };
                    this.#changed();
                    return;
                }
                await this.start(lifetime);
            } catch (error: unknown) {
                if (isAbortedError(error)) return;
                if (this.#crash !== null) this.#crash = { ...this.#crash, restarting: false };
                this.#changed();
            }
        })();
    }

    #watchWindow(pid: number): void {
        const window = { pid };
        this.#window = window;
        this.#setStatus("window");
        if (this.#windowWatch !== undefined) clearInterval(this.#windowWatch);
        this.#windowWatch = setInterval(() => {
            if (isProcessAlive(pid)) return;
            if (this.#window === window) void this.#windowClosed();
        }, WINDOW_POLL_MS);
        this.#windowWatch.unref();
    }

    async #windowClosed(): Promise<void> {
        if (this.#windowWatch !== undefined) clearInterval(this.#windowWatch);
        this.#windowWatch = undefined;
        this.#window = undefined;
        if (this.#status !== "window") return;
        this.#setStatus("stopped");
        if (this.#viewers.size > 0 && !this.#closed && this.#lifetime !== undefined)
            await this.start(this.#lifetime).catch(() => undefined);
    }

    async #running(ctx: Context): Promise<BrowserSession> {
        if (this.#status === "window")
            throw new BrowserError(
                "browser_in_window",
                "The browser is open in a window on the computer.",
            );
        if (this.#status !== "running") await this.start(ctx);
        if ((this.#status as BrowserStatus) === "window")
            throw new BrowserError(
                "browser_in_window",
                "The browser is open in a window on the computer.",
            );
        const session = this.#session;
        if (this.#status !== "running" || session === undefined)
            throw new BrowserError("browser_unavailable", "The browser is not running.");
        return session;
    }

    #setStatus(status: BrowserStatus): void {
        if (this.#status === status) return;
        this.#status = status;
        this.#changed();
        this.#updateIdle();
    }

    #updateIdle(): void {
        const idle = this.#viewers.size === 0 && this.#status === "running" && !this.#closed;
        if (!idle) {
            if (this.#idle !== undefined) clearTimeout(this.#idle);
            this.#idle = undefined;
            return;
        }
        if (this.#idle !== undefined) return;
        this.#idle = setTimeout(() => {
            this.#idle = undefined;
            const lifetime = this.#lifetime;
            if (lifetime === undefined || this.#viewers.size > 0) return;
            void this.#lock
                .runInLock(lifetime, async () => {
                    if (this.#viewers.size === 0 && this.#status === "running")
                        await this.#stop(lifetime, false);
                })
                .catch(() => undefined);
        }, this.#idleShutdownMs);
        this.#idle.unref();
    }

    async #prepareFolders(): Promise<void> {
        const home = this.#config.browserHome;
        for (const path of [
            home,
            join(home, "profiles"),
            this.#profile,
            this.#downloadsPath,
            this.#uploadsPath,
        ]) {
            await mkdir(path, { recursive: true, mode: 0o700 });
            await chmod(path, 0o700);
        }
        await pruneFolder(this.#downloadsPath, DOWNLOAD_RETENTION_MS);
    }

    async #pruneUploads(): Promise<void> {
        const oldest = Date.now() - UPLOAD_RETENTION_MS;
        await pruneFolder(this.#uploadsPath, UPLOAD_RETENTION_MS);
        for (const [id, upload] of this.#uploads) {
            try {
                if ((await stat(upload.path)).mtimeMs < oldest) this.#uploads.delete(id);
            } catch {
                this.#uploads.delete(id);
            }
        }
    }

    async #savedTabs(): Promise<{ urls: string[]; active?: string }> {
        try {
            const value = JSON.parse(await readFile(this.#tabsPath, "utf8")) as {
                urls?: unknown;
                active?: unknown;
            };
            const urls = Array.isArray(value.urls)
                ? value.urls.filter((url): url is string => typeof url === "string").slice(0, 50)
                : [];
            return typeof value.active === "string" ? { urls, active: value.active } : { urls };
        } catch {
            return { urls: [] };
        }
    }

    /**
     * The open web pages, so the next start can bring them back if Chrome itself does not. Writes
     * run one after another, and the last one is awaited before the browser stops or the module
     * closes.
     */
    async #writeTabs(): Promise<void> {
        const tabs = this.#session?.tabs();
        if (tabs === undefined) return await this.#tabsWritten;
        const urls = tabs
            .map((tab) => tab.url)
            .filter((url) => url.startsWith("http://") || url.startsWith("https://"));
        const active = tabs.find((tab) => tab.id === this.#session?.activeTabId)?.url;
        const path = this.#tabsPath;
        const temporary = `${path}.${String(process.pid)}.tmp`;
        this.#tabsWritten = this.#tabsWritten.then(async () => {
            try {
                await writeFile(temporary, JSON.stringify({ urls, active }), { mode: 0o600 });
                await rename(temporary, path);
            } catch {
                // The tabs are a convenience; Chrome keeps its own session too.
            }
        });
        return await this.#tabsWritten;
    }

    // Internals: viewers and frames

    #changed(): void {
        this.#revision += 1;
        if (this.#status === "running") {
            this.#saveTabs ??= setTimeout(() => {
                this.#saveTabs = undefined;
                void this.#writeTabs();
            }, 1_000);
            this.#saveTabs.unref();
        }
        if (this.#broadcast !== undefined) return;
        this.#broadcast = setTimeout(() => {
            this.#broadcast = undefined;
            if (this.#viewers.size === 0) return;
            const browser = this.state();
            for (const viewer of this.#viewers.values()) viewer.send({ type: "browser", browser });
        }, STATE_BROADCAST_MS);
        this.#broadcast.unref();
    }

    #closeViewer(viewer: BrowserViewer): void {
        if (!this.#viewers.delete(viewer.id)) return;
        viewer.close("The viewer left.");
        if (this.#controllerId === viewer.id) this.#controllerId = undefined;
        if (this.#sizeSourceId === viewer.id) this.#sizeSourceId = this.#controllerId;
        if (this.#viewers.size === 0) {
            this.#releaseAwake?.();
            this.#releaseAwake = undefined;
            if (this.#ping !== undefined) clearInterval(this.#ping);
            this.#ping = undefined;
            void this.#session?.stopScreencast();
        } else {
            void this.#updateScreencast();
        }
        this.#viewerReady();
        this.#updateIdle();
        this.#changed();
    }

    #viewerMessage(viewer: BrowserViewer, raw: unknown): void {
        if (viewer.closed) return;
        if (!Value.Check(browserViewerMessageSchema, raw)) {
            viewer.send({
                type: "error",
                code: "invalid_request",
                message: "The viewer message is invalid.",
            });
            return;
        }
        const message = raw as BrowserViewerMessage;
        if (message.type === "ack") {
            viewer.ack(message.frameId);
            return;
        }
        if (message.type === "viewport") {
            const first = viewer.viewport === undefined;
            viewer.viewport = {
                width: message.width,
                height: message.height,
                deviceScaleFactor: message.deviceScaleFactor,
            };
            if (this.#controllerId === undefined || this.#controllerId === viewer.id)
                this.#sizeSourceId = viewer.id;
            void this.#applyViewport();
            void this.#updateScreencast();
            if (first && this.#lastFrame !== undefined) viewer.offer(this.#lastFrame);
            return;
        }
        this.#takeControl(viewer);
        if (message.type === "control") return;
        void this.#input(viewer, message).catch((error: unknown) => {
            viewer.send({
                type: "error",
                code: error instanceof BrowserError ? error.code : "input_failed",
                message:
                    error instanceof BrowserError
                        ? error.message
                        : "The browser did not take that input.",
            });
        });
    }

    #takeControl(viewer: BrowserViewer): void {
        if (this.#controllerId === viewer.id) return;
        this.#controllerId = viewer.id;
        this.#sizeSourceId = viewer.id;
        void this.#applyViewport();
        this.#changed();
    }

    async #input(
        viewer: BrowserViewer,
        message: Exclude<BrowserViewerMessage, { type: "ack" | "viewport" | "control" }>,
    ): Promise<void> {
        const session = this.#session;
        if (this.#status === "window")
            throw new BrowserError(
                "browser_in_window",
                "The browser is open in a window on the computer.",
            );
        if (this.#status !== "running" || session === undefined)
            throw new BrowserError("browser_unavailable", "The browser is not running yet.");
        const point = (x: number, y: number) => {
            const frame = this.#lastFrame;
            const width = frame?.viewportWidth ?? viewer.viewport?.width ?? DEFAULT_VIEWPORT.width;
            const height =
                frame?.viewportHeight ?? viewer.viewport?.height ?? DEFAULT_VIEWPORT.height;
            return { x: x * width, y: y * height };
        };
        switch (message.type) {
            case "mouse":
                await session.mouse({
                    action: message.action,
                    ...point(message.x, message.y),
                    button: message.button ?? (message.action === "move" ? "none" : "left"),
                    clickCount: message.clickCount ?? 1,
                    modifiers: message.modifiers ?? 0,
                });
                return;
            case "wheel":
                await session.wheel({
                    ...point(message.x, message.y),
                    deltaX: message.deltaX,
                    deltaY: message.deltaY,
                    modifiers: message.modifiers ?? 0,
                });
                return;
            case "key":
                await session.key({
                    action: message.action,
                    key: message.key,
                    code: message.code,
                    keyCode: message.keyCode,
                    text: message.text,
                    modifiers: message.modifiers ?? 0,
                    commands: message.commands,
                });
                return;
            case "text":
                await session.insertText(message.text);
                return;
            case "paste":
                if (message.text !== "") await session.insertText(message.text);
                return;
            case "copy":
            case "cut":
                viewer.send({
                    type: "clipboard",
                    requestId: message.requestId,
                    text: await session.selection(message.type === "cut"),
                });
                return;
        }
    }

    async #applyViewport(): Promise<void> {
        const source =
            this.#sizeSourceId === undefined ? undefined : this.#viewers.get(this.#sizeSourceId);
        const viewport = source?.viewport ?? DEFAULT_VIEWPORT;
        await this.#session
            ?.setViewport(Math.round(viewport.width), Math.round(viewport.height))
            .catch(() => undefined);
    }

    async #updateScreencast(): Promise<void> {
        const session = this.#session;
        if (session === undefined || this.#status !== "running") return;
        if (this.#viewers.size === 0) {
            await session.stopScreencast();
            return;
        }
        let width = 0;
        let height = 0;
        for (const viewer of this.#viewers.values()) {
            const viewport = viewer.viewport ?? { ...DEFAULT_VIEWPORT, deviceScaleFactor: 1 };
            width = Math.max(width, viewport.width * viewport.deviceScaleFactor);
            height = Math.max(height, viewport.height * viewport.deviceScaleFactor);
        }
        await session
            .setScreencastSize(
                Math.min(MAX_SCREENCAST_WIDTH, Math.round(width)),
                Math.min(MAX_SCREENCAST_HEIGHT, Math.round(height)),
            )
            .catch(() => undefined);
    }

    #frame(frame: BrowserSessionFrame): void {
        this.#lastFrame = frame;
        for (const viewer of this.#viewers.values()) viewer.offer(frame);
        const ready = [...this.#viewers.values()].some((viewer) => viewer.ready);
        // Chrome paints the next frame only once this one is released. While every viewer is
        // still busy, it stays held, so a slow viewer costs the browser nothing.
        if (ready) this.#session?.releaseFrame();
        else this.#frameHeld = true;
    }

    #viewerReady(): void {
        if (!this.#frameHeld) return;
        this.#frameHeld = false;
        this.#session?.releaseFrame();
    }
}

function describeExit(exit: BrowserExit): string {
    const how =
        exit.signal !== null
            ? `was stopped by ${exit.signal}`
            : `exited with code ${String(exit.code)}`;
    return `The browser ${how}.`;
}

function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** A file name the person would recognize, with nothing that could leave its folder. */
function safeFileName(name: string): string {
    const cleaned = basename(name.replaceAll("\\", "/"))
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .trim()
        .slice(0, 200);
    return cleaned === "" || cleaned === "." || cleaned === ".." ? "upload" : cleaned;
}

async function pruneFolder(folder: string, retentionMs: number): Promise<void> {
    const oldest = Date.now() - retentionMs;
    let entries: string[];
    try {
        entries = await readdir(folder);
    } catch {
        return;
    }
    for (const entry of entries) {
        const path = join(folder, entry);
        try {
            if ((await stat(path)).mtimeMs < oldest)
                await rm(path, { force: true, recursive: true });
        } catch {
            // Already gone.
        }
    }
}

/** Asks a window's Chrome to quit, and makes sure it does. */
async function stopProcess(ctx: Context, pid: number): Promise<void> {
    try {
        process.kill(pid, "SIGTERM");
    } catch {
        return;
    }
    const deadline = Date.now() + STOP_GRACE_MS;
    while (isProcessAlive(pid) && Date.now() < deadline) await delay(ctx, 100);
    if (isProcessAlive(pid)) {
        try {
            process.kill(pid, "SIGKILL");
        } catch {
            // It left on its own.
        }
    }
}
