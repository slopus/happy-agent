import type { BrowserApplication } from "./findBrowserApplication.js";
import type { BrowserScreen } from "./readMainScreen.js";

/**
 * The headless browser: streamed to viewers and driven over the DevTools pipe.
 *
 * - `--remote-debugging-pipe` and never a port, so no other local process can take the cookies.
 * - `AutomationControlled` off, so `navigator.webdriver` stays false.
 * - No throttling: every viewer is remote, and Chrome would otherwise treat the page as hidden.
 * - `--screen-info` gives pages the real main display instead of headless's 800×600.
 * - `--user-agent` drops `HeadlessChrome` from every request, including those that leave before
 *   the module can reach a target: a restored tab's first load, or a popup's.
 */
export function headlessBrowserArguments(
    profile: string,
    screen: BrowserScreen,
    application: BrowserApplication,
): string[] {
    const userAgent = desktopUserAgent(application);
    return [
        "--headless",
        `--user-data-dir=${profile}`,
        "--remote-debugging-pipe",
        "--disable-blink-features=AutomationControlled",
        "--no-first-run",
        "--no-default-browser-check",
        "--restore-last-session",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
        `--screen-info=${screenInfo(screen)}`,
        ...(userAgent === undefined ? [] : [`--user-agent=${userAgent}`]),
    ];
}

/**
 * The User-Agent the windowed browser sends on a Mac, from the bundle's version. Chrome reduces
 * it to the major version and a frozen macOS 10.15.7, so nothing else is needed; `undefined`
 * when the version is unknown, and the module's per-target override does the work alone.
 */
export function desktopUserAgent(application: BrowserApplication): string | undefined {
    const major = /^(\d{2,4})\./.exec(application.version)?.[1];
    if (major === undefined) return undefined;
    const chrome =
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) " +
        `Chrome/${major}.0.0.0 Safari/537.36`;
    return application.name === "Microsoft Edge" ? `${chrome} Edg/${major}.0.0.0` : chrome;
}

/**
 * The same profile as an ordinary Chrome window on this computer, for what headless cannot do:
 * signing in to Google, installing extensions, passkeys with Touch ID. No pipe and no automation
 * flags, so it is exactly the browser the person would start themselves.
 */
export function windowBrowserArguments(profile: string): string[] {
    return [
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--restore-last-session",
    ];
}

/**
 * Headless Chrome's `{x,y WxH key=value ...}` display description.
 *
 * Its lengths are physical pixels, which Chrome divides by `devicePixelRatio` before a page sees
 * them, so points are scaled up here.
 */
export function screenInfo(screen: BrowserScreen): string {
    const pixels = (points: number) => String(Math.round(points * screen.deviceScaleFactor));
    return (
        `{0,0 ${pixels(screen.width)}x${pixels(screen.height)}` +
        ` devicePixelRatio=${String(screen.deviceScaleFactor)}` +
        ` colorDepth=${String(screen.colorDepth)}` +
        ` isInternal=true` +
        ` workAreaLeft=${pixels(screen.workAreaLeft)}` +
        ` workAreaTop=${pixels(screen.workAreaTop)}` +
        ` workAreaRight=${pixels(screen.workAreaRight)}` +
        ` workAreaBottom=${pixels(screen.workAreaBottom)}}`
    );
}
