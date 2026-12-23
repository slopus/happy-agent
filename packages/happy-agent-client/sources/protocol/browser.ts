/**
 * The personal browser: the owner's own Chrome on a profile of its own, run by the daemon and
 * shown live to every desktop and phone viewing it. There is one per daemon.
 */

/**
 * - `stopped`: no Chrome runs; opening a viewer stream starts it.
 * - `starting` / `stopping`: on the way.
 * - `running`: headless, streamed, and taking input.
 * - `window`: open as an ordinary Chrome window on the computer; nothing is streamed until it
 *   closes.
 * - `unavailable`: no supported browser is installed; `message` says what to do.
 */
export type BrowserStatus =
    | "stopped"
    | "starting"
    | "running"
    | "window"
    | "stopping"
    | "unavailable";

export interface BrowserTab {
    id: string;
    url: string;
    title: string;
    loading: boolean;
    faviconUrl: string | null;
    canGoBack: boolean;
    canGoForward: boolean;
    /** The tab whose page opened this one, such as a sign-in popup. */
    openerId: string | null;
}

export interface BrowserViewerInfo {
    id: string;
    name: string | null;
    /** True for the viewer whose input the browser follows. */
    controlling: boolean;
}

/** Native browser UI a viewer cannot see in the picture, asked of the viewer instead. */
export type BrowserPrompt =
    | {
          id: string;
          tabId: string;
          type: "dialog";
          dialog: "alert" | "confirm" | "prompt" | "beforeunload";
          message: string;
          defaultPrompt: string | null;
          url: string;
      }
    | {
          id: string;
          tabId: string;
          type: "select";
          options: {
              index: number;
              label: string;
              value: string;
              disabled: boolean;
              group: string | null;
          }[];
          selectedIndex: number;
      }
    | {
          id: string;
          tabId: string;
          type: "file";
          multiple: boolean;
          accept: string | null;
      };

export interface BrowserDownload {
    id: string;
    tabId: string | null;
    fileName: string;
    url: string;
    state: "inProgress" | "completed" | "canceled";
    receivedBytes: number;
    totalBytes: number | null;
}

export interface BrowserCrash {
    message: string;
    /** Epoch milliseconds. */
    at: number;
    /** True while the browser is being started again because viewers are watching. */
    restarting: boolean;
}

export interface BrowserState {
    status: BrowserStatus;
    application: { name: string; version: string } | null;
    message?: string;
    /** Increases with every change; drop a snapshot older than the one shown. */
    revision: number;
    activeTabId: string | null;
    tabs: BrowserTab[];
    viewers: BrowserViewerInfo[];
    controllerId: string | null;
    prompts: BrowserPrompt[];
    downloads: BrowserDownload[];
    crash: BrowserCrash | null;
}

/** Every browser route answers with the state after the change. */
export interface BrowserResponse {
    browser: BrowserState;
}

/** `POST /v0/browser/tabs` */
export interface BrowserNewTabRequest {
    /** A web address, a host, or search text. Defaults to a blank page. */
    url?: string;
    /** Defaults to true. */
    activate?: boolean;
}

export interface BrowserNewTabResponse {
    tab: BrowserTab;
    browser: BrowserState;
}

/** `POST /v0/browser/prompts/:promptId` — the answer that fits the prompt's type. */
export type BrowserPromptAnswer =
    | { accept: boolean; promptText?: string }
    | { index: number | null }
    | { uploadIds: string[] };

export interface BrowserUpload {
    id: string;
    name: string;
    size: number;
}

/** Alt=1, Ctrl=2, Meta=4, Shift=8. */
export type BrowserModifiers = number;

/** Everything a viewer sends on its stream. */
export type BrowserViewerMessage =
    | { type: "viewport"; width: number; height: number; deviceScaleFactor: number }
    | { type: "ack"; frameId: number }
    | { type: "control" }
    | {
          type: "mouse";
          action: "down" | "up" | "move";
          /** 0 to 1 across the last frame image. */
          x: number;
          y: number;
          button?: "left" | "middle" | "right" | "none";
          clickCount?: number;
          modifiers?: BrowserModifiers;
      }
    | {
          type: "wheel";
          x: number;
          y: number;
          deltaX: number;
          deltaY: number;
          modifiers?: BrowserModifiers;
      }
    | {
          type: "key";
          action: "down" | "up";
          key: string;
          code: string;
          keyCode?: number;
          text?: string;
          modifiers?: BrowserModifiers;
          commands?: string[];
      }
    | { type: "text"; text: string }
    | { type: "copy" | "cut"; requestId: string }
    | { type: "paste"; text: string };

export interface BrowserFocusMessage {
    type: "focus";
    tabId: string;
    /** True when typing now goes into a field: raise the keyboard. */
    editable: boolean;
    /** "password", "email", "text", "textarea", "contenteditable", and other input types. */
    inputType: string | null;
    inputMode: string | null;
    autocomplete: string | null;
    /** The origin of the frame holding the field: an iframe's own, not the top page's. */
    origin: string;
}

/** Every JSON message the daemon sends on a viewer stream. */
export type BrowserDaemonMessage =
    | { type: "hello"; protocol: number; viewerId: string; browser: BrowserState }
    | { type: "browser"; browser: BrowserState }
    | BrowserFocusMessage
    | { type: "clipboard"; requestId: string; text: string }
    | { type: "error"; code: string; message: string }
    | { type: "ping" };

export interface BrowserFrameHeader {
    /** Acknowledge it with `{ type: "ack", frameId }` once drawn. */
    frameId: number;
    tabId: string;
    /** The JPEG's size in pixels. */
    width: number;
    height: number;
    /** The page area it shows, in CSS pixels. */
    viewportWidth: number;
    viewportHeight: number;
    timestamp: number;
}

export interface BrowserFrame {
    header: BrowserFrameHeader;
    jpeg: Uint8Array;
}

/** One item read from a viewer stream: a JSON message or a frame. */
export type BrowserStreamItem =
    | { kind: "message"; message: BrowserDaemonMessage }
    | { kind: "frame"; frame: BrowserFrame };
