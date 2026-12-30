import { describe, expect, it } from "vitest";

import { outdatedLinuxDesktop } from "../../sources/linuxUpdateNotice/outdatedLinuxDesktop.js";

const LINUX = "X11; Linux x86_64";

/** What a packaged Happy sends, as Electron 45 builds it. */
function happy(version: string, system = LINUX, name = "Happy"): string {
    return `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) ${name}/${version} Chrome/156.0.8078.159 Electron/45.8.2 Safari/537.36`;
}

describe("outdatedLinuxDesktop", () => {
    it.each(["0.0.101", "2026.11.4", "2026.12.7", "2026.12.7-preview.33"])(
        "says Happy %s for Linux cannot update itself",
        (version) => {
            expect(outdatedLinuxDesktop(happy(version))).toBe(true);
            expect(outdatedLinuxDesktop(happy(version, "X11; Linux aarch64"))).toBe(true);
        },
    );

    it.each(["2026.12.8-preview.1", "2026.12.8", "2026.12.10", "2027.1.1", "2027.1.1-preview.2"])(
        "leaves Happy %s for Linux alone",
        (version) => expect(outdatedLinuxDesktop(happy(version))).toBe(false),
    );

    it.each([
        ["macOS", happy("2026.12.7", "Macintosh; Intel Mac OS X 10_15_7")],
        ["Windows", happy("2026.12.7", "Windows NT 10.0; Win64; x64")],
        ["a source build", happy("0.0.0", LINUX, "HappyDev")],
        ["an unversioned build", happy("0.0.0")],
        [
            "Chrome on Linux",
            `Mozilla/5.0 (${LINUX}) AppleWebKit/537.36 Chrome/156.0.0.0 Safari/537.36`,
        ],
        ["a command-line client", "curl/8.14.1"],
        ["a client that names nothing", undefined],
    ])("leaves %s alone", (_name, userAgent) => {
        expect(outdatedLinuxDesktop(userAgent)).toBe(false);
    });
});
