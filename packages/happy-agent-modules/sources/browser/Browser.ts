import { Type, type Static } from "@sinclair/typebox";

/**
 * The personal browser, as everyone outside this module sees it.
 *
 * There is one browser per installation: the person's own Chrome, on a profile of its own, signed
 * in to their own accounts. Every viewer — the desktop sidebar, a phone — sees the same live
 * session, so the state below is not per viewer. Frames and input travel over a viewer stream;
 * the state travels over that stream and over `GET /v0/browser`.
 */

/** The version of the viewer stream's message layer, sent in `hello`. */
export const BROWSER_STREAM_PROTOCOL = 1;
/** How long the browser keeps running with nobody watching and no agent using it. */
export const BROWSER_IDLE_SHUTDOWN_MS = 15 * 60_000;
/** Frames one viewer may have in flight; a viewer further behind gets only the newest frame. */
export const BROWSER_MAX_UNACKED_FRAMES = 2;
/** The largest file one upload may carry. */
export const BROWSER_MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
/** Messages one `POST /v0/browser/viewers/:viewerId/messages` may carry. */
export const BROWSER_MAX_MESSAGES_PER_POST = 64;
/** The largest text one `text` or `paste` message may carry. */
export const BROWSER_MAX_TEXT_LENGTH = 256 * 1024;
export const BROWSER_MAX_URL_LENGTH = 8_192;
const MAX_ID_LENGTH = 128;
const MAX_NAME_LENGTH = 128;

const exact = { additionalProperties: false } as const;
const id = Type.String({ minLength: 1, maxLength: MAX_ID_LENGTH });

/**
 * - `stopped`: no Chrome runs. Opening a viewer stream starts it.
 * - `starting` / `stopping`: on the way.
 * - `running`: headless, streamed to viewers, accepting input.
 * - `window`: the profile is open as an ordinary Chrome window on this computer. Nothing is
 *   streamed; closing that window brings the browser back.
 * - `unavailable`: no supported browser is installed on this computer.
 */
export const browserStatusSchema = Type.Union([
    Type.Literal("stopped"),
    Type.Literal("starting"),
    Type.Literal("running"),
    Type.Literal("window"),
    Type.Literal("stopping"),
    Type.Literal("unavailable"),
]);
export type BrowserStatus = Static<typeof browserStatusSchema>;

export const browserApplicationInfoSchema = Type.Object(
    {
        /** Human-readable, such as "Google Chrome". */
        name: Type.String(),
        version: Type.String(),
    },
    exact,
);
export type BrowserApplicationInfo = Static<typeof browserApplicationInfoSchema>;

export const browserTabSchema = Type.Object(
    {
        id,
        url: Type.String(),
        title: Type.String(),
        loading: Type.Boolean(),
        faviconUrl: Type.Union([Type.String(), Type.Null()]),
        canGoBack: Type.Boolean(),
        canGoForward: Type.Boolean(),
        /** The tab whose page opened this one, such as a sign-in popup. */
        openerId: Type.Union([id, Type.Null()]),
    },
    exact,
);
export type BrowserTab = Static<typeof browserTabSchema>;

export const browserViewerInfoSchema = Type.Object(
    {
        id,
        name: Type.Union([Type.String({ maxLength: MAX_NAME_LENGTH }), Type.Null()]),
        controlling: Type.Boolean(),
    },
    exact,
);
export type BrowserViewerInfo = Static<typeof browserViewerInfoSchema>;

/** Native browser UI a viewer cannot see in the picture, asked of the viewer instead. */
export const browserPromptSchema = Type.Union([
    Type.Object(
        {
            id,
            tabId: id,
            type: Type.Literal("dialog"),
            dialog: Type.Union([
                Type.Literal("alert"),
                Type.Literal("confirm"),
                Type.Literal("prompt"),
                Type.Literal("beforeunload"),
            ]),
            message: Type.String(),
            defaultPrompt: Type.Union([Type.String(), Type.Null()]),
            url: Type.String(),
        },
        exact,
    ),
    Type.Object(
        {
            id,
            tabId: id,
            type: Type.Literal("select"),
            options: Type.Array(
                Type.Object(
                    {
                        index: Type.Integer({ minimum: 0 }),
                        label: Type.String(),
                        value: Type.String(),
                        disabled: Type.Boolean(),
                        group: Type.Union([Type.String(), Type.Null()]),
                    },
                    exact,
                ),
            ),
            selectedIndex: Type.Integer({ minimum: -1 }),
        },
        exact,
    ),
    Type.Object(
        {
            id,
            tabId: id,
            type: Type.Literal("file"),
            multiple: Type.Boolean(),
            accept: Type.Union([Type.String(), Type.Null()]),
        },
        exact,
    ),
]);
export type BrowserPrompt = Static<typeof browserPromptSchema>;

export const browserDownloadSchema = Type.Object(
    {
        id,
        tabId: Type.Union([id, Type.Null()]),
        fileName: Type.String(),
        url: Type.String(),
        state: Type.Union([
            Type.Literal("inProgress"),
            Type.Literal("completed"),
            Type.Literal("canceled"),
        ]),
        receivedBytes: Type.Integer({ minimum: 0 }),
        totalBytes: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    },
    exact,
);
export type BrowserDownload = Static<typeof browserDownloadSchema>;

export const browserCrashSchema = Type.Object(
    {
        message: Type.String(),
        /** Epoch milliseconds. */
        at: Type.Integer(),
        /** True while the browser is being started again because viewers are still watching. */
        restarting: Type.Boolean(),
    },
    exact,
);
export type BrowserCrash = Static<typeof browserCrashSchema>;

export const browserStateSchema = Type.Object(
    {
        status: browserStatusSchema,
        application: Type.Union([browserApplicationInfoSchema, Type.Null()]),
        /** Human-readable status, such as why no browser is available. */
        message: Type.Optional(Type.String()),
        /** Increases with every change, so a viewer can drop a stale snapshot. */
        revision: Type.Integer({ minimum: 0 }),
        activeTabId: Type.Union([id, Type.Null()]),
        tabs: Type.Array(browserTabSchema),
        viewers: Type.Array(browserViewerInfoSchema),
        controllerId: Type.Union([id, Type.Null()]),
        prompts: Type.Array(browserPromptSchema),
        downloads: Type.Array(browserDownloadSchema),
        crash: Type.Union([browserCrashSchema, Type.Null()]),
    },
    exact,
);
export type BrowserState = Static<typeof browserStateSchema>;

/** Alt=1, Ctrl=2, Meta=4, Shift=8 — the bitmask the DevTools protocol uses. */
const modifiers = Type.Optional(Type.Integer({ minimum: 0, maximum: 15 }));
/** A point inside the last frame image, from 0 (left or top edge) to 1 (right or bottom edge). */
const coordinate = Type.Number({ minimum: 0, maximum: 1 });

export const browserViewerMessageSchema = Type.Union([
    Type.Object(
        {
            type: Type.Literal("viewport"),
            /** The viewer's display area in CSS pixels. */
            width: Type.Integer({ minimum: 100, maximum: 7680 }),
            height: Type.Integer({ minimum: 100, maximum: 4320 }),
            deviceScaleFactor: Type.Number({ minimum: 0.5, maximum: 4 }),
        },
        exact,
    ),
    Type.Object({ type: Type.Literal("ack"), frameId: Type.Integer({ minimum: 1 }) }, exact),
    Type.Object({ type: Type.Literal("control") }, exact),
    Type.Object(
        {
            type: Type.Literal("mouse"),
            action: Type.Union([Type.Literal("down"), Type.Literal("up"), Type.Literal("move")]),
            x: coordinate,
            y: coordinate,
            button: Type.Optional(
                Type.Union([
                    Type.Literal("left"),
                    Type.Literal("middle"),
                    Type.Literal("right"),
                    Type.Literal("none"),
                ]),
            ),
            clickCount: Type.Optional(Type.Integer({ minimum: 0, maximum: 3 })),
            modifiers,
        },
        exact,
    ),
    Type.Object(
        {
            type: Type.Literal("wheel"),
            x: coordinate,
            y: coordinate,
            deltaX: Type.Number({ minimum: -10_000, maximum: 10_000 }),
            deltaY: Type.Number({ minimum: -10_000, maximum: 10_000 }),
            modifiers,
        },
        exact,
    ),
    Type.Object(
        {
            type: Type.Literal("key"),
            action: Type.Union([Type.Literal("down"), Type.Literal("up")]),
            /** DOM `KeyboardEvent.key`, such as "Enter" or "a". */
            key: Type.String({ minLength: 1, maxLength: 64 }),
            /** DOM `KeyboardEvent.code`, such as "KeyA". */
            code: Type.String({ maxLength: 64 }),
            keyCode: Type.Optional(Type.Integer({ minimum: 0, maximum: 255 })),
            text: Type.Optional(Type.String({ maxLength: 16 })),
            modifiers,
            /** Editing commands, such as "selectAll"; derived from key and modifiers when absent. */
            commands: Type.Optional(
                Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 8 }),
            ),
        },
        exact,
    ),
    Type.Object(
        {
            type: Type.Literal("text"),
            text: Type.String({ minLength: 1, maxLength: BROWSER_MAX_TEXT_LENGTH }),
        },
        exact,
    ),
    Type.Object(
        {
            type: Type.Union([Type.Literal("copy"), Type.Literal("cut")]),
            requestId: Type.String({ minLength: 1, maxLength: MAX_ID_LENGTH }),
        },
        exact,
    ),
    Type.Object(
        {
            type: Type.Literal("paste"),
            text: Type.String({ maxLength: BROWSER_MAX_TEXT_LENGTH }),
        },
        exact,
    ),
]);
export type BrowserViewerMessage = Static<typeof browserViewerMessageSchema>;

export const browserFocusSchema = Type.Object(
    {
        type: Type.Literal("focus"),
        tabId: id,
        /** True when typing goes into a field, so a phone raises its keyboard. */
        editable: Type.Boolean(),
        /** "password", "email", "text", "textarea", "contenteditable", and the other input types. */
        inputType: Type.Union([Type.String(), Type.Null()]),
        inputMode: Type.Union([Type.String(), Type.Null()]),
        autocomplete: Type.Union([Type.String(), Type.Null()]),
        /** The origin of the frame holding the field — an iframe's own, not the top page's. */
        origin: Type.String(),
    },
    exact,
);
export type BrowserFocus = Static<typeof browserFocusSchema>;

/** Everything the daemon sends a viewer as JSON; frames travel separately as binary packets. */
export type BrowserDaemonMessage =
    | {
          type: "hello";
          protocol: number;
          viewerId: string;
          browser: BrowserState;
      }
    | { type: "browser"; browser: BrowserState }
    | BrowserFocus
    | { type: "clipboard"; requestId: string; text: string }
    | { type: "error"; code: string; message: string }
    | { type: "ping" };

/** The JSON header of one frame packet. */
export interface BrowserFrameHeader {
    frameId: number;
    tabId: string;
    /** JPEG size in pixels. */
    width: number;
    height: number;
    /** The page area the image shows, in CSS pixels. */
    viewportWidth: number;
    viewportHeight: number;
    timestamp: number;
}

export const browserPromptAnswerSchema = Type.Union([
    Type.Object(
        {
            accept: Type.Boolean(),
            promptText: Type.Optional(Type.String({ maxLength: BROWSER_MAX_TEXT_LENGTH })),
        },
        exact,
    ),
    Type.Object({ index: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]) }, exact),
    Type.Object({ uploadIds: Type.Array(id, { maxItems: 32 }) }, exact),
]);
export type BrowserPromptAnswer = Static<typeof browserPromptAnswerSchema>;

export const browserUploadSchema = Type.Object(
    { id, name: Type.String(), size: Type.Integer({ minimum: 0 }) },
    exact,
);
export type BrowserUpload = Static<typeof browserUploadSchema>;

/**
 * Where a viewer's frames and messages go. Each transport — a WebSocket, a streaming HTTP
 * response — supplies one; the messages are the same on both.
 */
export interface BrowserViewerSink {
    sendMessage(message: BrowserDaemonMessage): void;
    /** One frame packet, as `encodeBrowserFramePacket` built it. */
    sendFrame(packet: Uint8Array): void;
    /** Bytes the transport has accepted but not yet written. */
    readonly bufferedAmount: number;
    close(reason: string): void;
}

export type BrowserErrorCode =
    | "browser_unavailable"
    | "browser_in_window"
    | "invalid_request"
    | "not_found";

export class BrowserError extends Error {
    readonly code: BrowserErrorCode;

    constructor(code: BrowserErrorCode, message: string) {
        super(message);
        this.name = "BrowserError";
        this.code = code;
    }
}
