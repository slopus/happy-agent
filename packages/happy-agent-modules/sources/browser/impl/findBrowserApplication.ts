import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** One installed Chromium-family browser the personal browser can run. */
export interface BrowserApplication {
    /** Human-readable, such as "Google Chrome". */
    readonly name: string;
    readonly executable: string;
    /** From the application bundle; empty when it could not be read. */
    readonly version: string;
}

/**
 * Google Chrome first: it updates its own security fixes, which a bundled Chromium would not.
 * The others share its DevTools protocol and profile format.
 */
const MAC_APPLICATIONS = [
    { bundle: "Google Chrome.app", executable: "Google Chrome", name: "Google Chrome" },
    { bundle: "Microsoft Edge.app", executable: "Microsoft Edge", name: "Microsoft Edge" },
    { bundle: "Brave Browser.app", executable: "Brave Browser", name: "Brave Browser" },
    { bundle: "Chromium.app", executable: "Chromium", name: "Chromium" },
] as const;

/**
 * The browser this computer has, or `undefined` when it has none the personal browser supports.
 * Only macOS is supported for now; Linux and Windows answer `undefined`.
 */
export async function findBrowserApplication(
    platform: NodeJS.Platform = process.platform,
    roots: readonly string[] = ["/Applications", join(homedir(), "Applications")],
): Promise<BrowserApplication | undefined> {
    if (platform !== "darwin") return undefined;
    for (const candidate of MAC_APPLICATIONS) {
        for (const root of roots) {
            const bundle = join(root, candidate.bundle);
            const executable = join(bundle, "Contents", "MacOS", candidate.executable);
            try {
                await access(executable, constants.X_OK);
            } catch {
                continue;
            }
            return { name: candidate.name, executable, version: await bundleVersion(bundle) };
        }
    }
    return undefined;
}

async function bundleVersion(bundle: string): Promise<string> {
    try {
        const plist = await readFile(join(bundle, "Contents", "Info.plist"), "utf8");
        return (
            /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]{1,64})<\/string>/.exec(
                plist,
            )?.[1] ?? ""
        );
    } catch {
        return "";
    }
}
