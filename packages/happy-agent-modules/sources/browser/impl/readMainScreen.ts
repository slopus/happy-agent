import { execFileHidden } from "../../utils/hiddenChildProcess.js";

/**
 * The computer's main display, as a Chrome window on it would report it to pages.
 *
 * Headless Chrome otherwise claims an 800×600 screen at one device pixel and 24-bit color, which
 * no Mac has; a page that compares screens sees a robot. Lengths are in points (CSS pixels).
 */
export interface BrowserScreen {
    readonly width: number;
    readonly height: number;
    /** The menu bar and Dock, as insets from each edge. */
    readonly workAreaLeft: number;
    readonly workAreaTop: number;
    readonly workAreaRight: number;
    readonly workAreaBottom: number;
    readonly deviceScaleFactor: number;
    readonly colorDepth: number;
}

/** A common MacBook screen, used when the real one cannot be read. */
export const FALLBACK_SCREEN: BrowserScreen = {
    width: 1512,
    height: 982,
    workAreaLeft: 0,
    workAreaTop: 33,
    workAreaRight: 0,
    workAreaBottom: 0,
    deviceScaleFactor: 2,
    colorDepth: 30,
};

const SCREEN_SCRIPT = `
ObjC.import("AppKit");
const screen = $.NSScreen.mainScreen;
const f = screen.frame;
const v = screen.visibleFrame;
JSON.stringify({
    width: f.size.width,
    height: f.size.height,
    workAreaLeft: v.origin.x - f.origin.x,
    workAreaBottom: v.origin.y - f.origin.y,
    workAreaRight: f.origin.x + f.size.width - (v.origin.x + v.size.width),
    workAreaTop: f.origin.y + f.size.height - (v.origin.y + v.size.height),
    deviceScaleFactor: screen.backingScaleFactor,
});
`;

/**
 * Reads the main display through AppKit. This needs the daemon's own, unsandboxed access to the
 * window server; a failure falls back to a typical MacBook rather than to headless defaults.
 */
export async function readMainScreen(platform = process.platform): Promise<BrowserScreen> {
    if (platform !== "darwin") return FALLBACK_SCREEN;
    try {
        const { stdout } = await new Promise<{ stdout: string }>((resolve, reject) => {
            execFileHidden(
                "/usr/bin/osascript",
                ["-l", "JavaScript", "-e", SCREEN_SCRIPT],
                { timeout: 5_000, encoding: "utf8" },
                (error, stdout) => (error === null ? resolve({ stdout }) : reject(error)),
            );
        });
        return parseScreen(stdout);
    } catch {
        return FALLBACK_SCREEN;
    }
}

export function parseScreen(output: string): BrowserScreen {
    const value = JSON.parse(output) as Record<string, unknown>;
    const length = (key: string, maximum: number): number => {
        const raw = value[key];
        if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > maximum)
            throw new Error(`The screen's ${key} is invalid.`);
        return Math.round(raw);
    };
    const width = length("width", 16_384);
    const height = length("height", 16_384);
    if (width < 320 || height < 240) throw new Error("The screen is too small.");
    const scale = value.deviceScaleFactor;
    return {
        width,
        height,
        workAreaLeft: length("workAreaLeft", width / 2),
        workAreaTop: length("workAreaTop", height / 2),
        workAreaRight: length("workAreaRight", width / 2),
        workAreaBottom: length("workAreaBottom", height / 2),
        deviceScaleFactor: typeof scale === "number" && scale >= 1 && scale <= 4 ? scale : 2,
        // Every display a current Mac drives reports 30 bits to pages; headless says 24.
        colorDepth: 30,
    };
}
