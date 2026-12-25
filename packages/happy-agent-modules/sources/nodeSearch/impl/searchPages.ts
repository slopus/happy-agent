import { SEARCH_PAGE_IDS, type SearchPageId } from "@slopus/happy-agent-client";

import type { SearchHit } from "../../utils/searchHit.js";
import { rankBySearchWords, searchQueryWords } from "../../utils/searchWords.js";

/** Every page's English name, as the apps show it. */
const PAGE_NAMES: Record<SearchPageId, string> = {
    spaces: "Spaces",
    plugins: "Plugins",
    automations: "Automations",
    widgets: "Widgets",
    artifacts: "Artifacts",
    activity: "Activity",
    handbook: "Handbook",
    memory: "Memory",
    files: "Files",
};

/**
 * The pages a caller can open on this daemon: artifacts, the Feed as Activity, and the vaults as
 * Files. It serves no Spaces, plugins, automations, widgets, handbook, or memory.
 */
const SERVED_PAGES: readonly SearchPageId[] = ["artifacts", "activity", "files"];

/**
 * The served pages whose name or `pageId` the query's words start, name matches first, each
 * group in the API's page order.
 */
export function searchPages(q: string): SearchHit<"page">[] {
    const words = searchQueryWords(q);
    if (words.length === 0) return [];
    const served = SEARCH_PAGE_IDS.filter((pageId) => SERVED_PAGES.includes(pageId));
    const byName = new Set(
        served.filter((pageId) => rankBySearchWords([PAGE_NAMES[pageId]], words).length > 0),
    );
    const byId = served.filter(
        (pageId) => !byName.has(pageId) && rankBySearchWords([pageId], words).length > 0,
    );
    return [...served.filter((pageId) => byName.has(pageId)), ...byId].map((pageId) => ({
        type: "page",
        key: `page:${pageId}`,
        pageId,
        name: PAGE_NAMES[pageId],
    }));
}
