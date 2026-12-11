import { parseHappyUrl } from "@slopus/happy-agent-client";

/**
 * Whether a direct card's `open` action or Markdown link may go to `url`: an absolute HTTPS URL
 * without a username or password, a navigation-only `happy://settings/…` page, or a Happy link to
 * an entity or a file by the grammar of the client's `parseHappyUrl` (artifacts with `?version`,
 * agents, workspaces, projects, surfaces, users, workspace services, and agent or workspace files
 * with `#L` lines). Instance links and `happy-file://` URLs are not taken. The same rule as Happy
 * Cloud's `hc_genui::action::safe_open_url`.
 */
export function safeChatGenUiUrl(url: string): boolean {
    if (/[\s\\\p{Cc}\uFEFF]/u.test(url)) return false;
    if (url.startsWith("happy://")) {
        if (url.startsWith("happy://settings/")) return settingsPage(url.slice(17));
        const link = parseHappyUrl(url);
        return link !== undefined && link.type !== "settings" && link.instanceId === undefined;
    }
    if (!/^https:\/\//i.test(url)) return false;
    try {
        const parsed = new URL(url);
        return (
            parsed.protocol === "https:" &&
            parsed.hostname !== "" &&
            parsed.username === "" &&
            parsed.password === ""
        );
    } catch {
        return false;
    }
}

/**
 * A settings route: path segments of letters, digits, `-`, `_` or `.`, never empty, `.` or `..`,
 * and an optional nonempty query without a fragment. Clients leave a page they do not have inert.
 */
function settingsPage(route: string): boolean {
    const at = route.indexOf("?");
    const path = at === -1 ? route : route.slice(0, at);
    const query = at === -1 ? undefined : route.slice(at + 1);
    return (
        path
            .split("/")
            .every((part) => part !== "." && part !== ".." && /^[A-Za-z0-9._-]+$/.test(part)) &&
        (query === undefined || (query !== "" && !query.includes("#")))
    );
}
