import { BROWSER_MAX_URL_LENGTH, BrowserError } from "../Browser.js";

/**
 * What a viewer typed into the address bar, as the URL to open.
 *
 * Only web pages are reachable from a viewer: `http:`, `https:`, and `about:blank`. A `file:`
 * URL would read this computer's files, and `chrome:`, `devtools:`, or `javascript:` would reach
 * the browser's own machinery or run script in whatever page is open, so they are refused rather
 * than searched for. Text that names a host opens it over HTTPS; anything else is a search.
 */
export function browserNavigationUrl(input: string): string {
    const text = input.trim();
    if (text.length === 0 || text.length > BROWSER_MAX_URL_LENGTH)
        throw new BrowserError("invalid_request", "Enter a web address or a search.");
    if (text === "about:blank") return text;
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text)?.[1]?.toLowerCase();
    if (scheme !== undefined && !looksLikeHostWithPort(text)) {
        if (scheme !== "http" && scheme !== "https")
            throw new BrowserError("invalid_request", "Only web pages can be opened here.");
        try {
            return new URL(text).href;
        } catch {
            throw new BrowserError("invalid_request", "That web address is invalid.");
        }
    }
    if (!/\s/.test(text) && looksLikeHost(text)) {
        try {
            const local = /^(localhost|127\.|\[::1\])/i.test(text);
            return new URL(`${local ? "http" : "https"}://${text}`).href;
        } catch {
            // Not a host after all; search for it.
        }
    }
    return `https://www.google.com/search?q=${encodeURIComponent(text)}`;
}

function looksLikeHost(text: string): boolean {
    const host = text.split(/[/?#]/, 1)[0]!;
    return (
        /^localhost(:\d+)?$/i.test(host) ||
        /^\[[0-9a-f:]+\](:\d+)?$/i.test(host) ||
        /^([a-z0-9-]+\.)+[a-z][a-z0-9-]*\.?(:\d+)?$/i.test(host) ||
        /^\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(host)
    );
}

/** `example.com:8080/path` parses as scheme `example.com`; it is a host with a port. */
function looksLikeHostWithPort(text: string): boolean {
    return /^[a-z0-9.-]+\.[a-z]{2,}:\d+/i.test(text) || /^localhost:\d+/i.test(text);
}
