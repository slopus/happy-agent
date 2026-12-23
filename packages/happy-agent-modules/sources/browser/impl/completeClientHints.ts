import { readFile } from "node:fs/promises";

/** The Client Hints a page can ask for, as `Emulation.setUserAgentOverride` takes them. */
export interface ClientHints {
    readonly brands: readonly { brand: string; version: string }[];
    readonly fullVersionList: readonly { brand: string; version: string }[];
    readonly platform: string;
    readonly platformVersion: string;
    readonly architecture: string;
    readonly model: string;
    readonly mobile: boolean;
    readonly bitness: string;
    readonly wow64: boolean;
}

/**
 * Fills the high-entropy hints Chrome leaves empty. Launched with `--user-agent`, Chrome stops
 * vouching for its own full version, platform version, and architecture, and reports them as
 * empty strings; a windowed Chrome on this Mac would send the real ones. Values Chrome did report
 * are kept.
 */
export function completeClientHints(
    hints: ClientHints,
    machine: {
        /** Chrome's full version, such as `158.0.8127.108`. */
        readonly fullVersion: string;
        /** The macOS version, such as `27.2.1`; empty when unknown. */
        readonly platformVersion: string;
        readonly arch: NodeJS.Architecture;
    },
): ClientHints {
    const major = machine.fullVersion.split(".")[0] ?? "";
    // Real brands carry the browser's version; the made-up "Not A Brand" one keeps its own.
    const fullVersionList =
        hints.fullVersionList.length > 0 || machine.fullVersion === ""
            ? hints.fullVersionList
            : hints.brands.map(({ brand, version }) => ({
                  brand,
                  version: version === major ? machine.fullVersion : `${version}.0.0.0`,
              }));
    return {
        ...hints,
        fullVersionList,
        platformVersion: hints.platformVersion || machine.platformVersion,
        architecture:
            hints.architecture ||
            (machine.arch === "arm64" ? "arm" : machine.arch === "x64" ? "x86" : ""),
        bitness: hints.bitness || (machine.arch === "arm64" || machine.arch === "x64" ? "64" : ""),
    };
}

/** The macOS version a page'd see in `platformVersion`, from the system's own version file. */
export async function readMacOSVersion(platform = process.platform): Promise<string> {
    if (platform !== "darwin") return "";
    try {
        const plist = await readFile("/System/Library/CoreServices/SystemVersion.plist", "utf8");
        return (
            /<key>ProductVersion<\/key>\s*<string>([\d.]{1,32})<\/string>/.exec(plist)?.[1] ?? ""
        );
    } catch {
        return "";
    }
}
