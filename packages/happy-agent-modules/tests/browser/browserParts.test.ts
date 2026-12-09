import { PassThrough } from "node:stream";

import { describe, expect, it } from "vitest";

import { encodeBrowserFramePacket, encodeBrowserRecord } from "../../sources/browser/index.js";
import { browserNavigationUrl } from "../../sources/browser/impl/browserNavigationUrl.js";
import { CdpConnection } from "../../sources/browser/impl/CdpConnection.js";
import { completeClientHints } from "../../sources/browser/impl/completeClientHints.js";
import { jpegSize } from "../../sources/browser/impl/jpegSize.js";
import { macEditingCommands } from "../../sources/browser/impl/macEditingCommands.js";
import { parseScreen } from "../../sources/browser/impl/readMainScreen.js";
import { fakeJpeg } from "./fakeChrome.js";

describe("browserNavigationUrl", () => {
    it.each([
        ["https://example.com/a?b=1", "https://example.com/a?b=1"],
        ["example.com", "https://example.com/"],
        ["mail.google.com/mail/u/0", "https://mail.google.com/mail/u/0"],
        ["localhost:3000", "http://localhost:3000/"],
        ["127.0.0.1:8080/x", "http://127.0.0.1:8080/x"],
        ["about:blank", "about:blank"],
        ["reddit", "https://www.google.com/search?q=reddit"],
        [
            "что такое passkey",
            "https://www.google.com/search?q=%D1%87%D1%82%D0%BE%20%D1%82%D0%B0%D0%BA%D0%BE%D0%B5%20passkey",
        ],
    ])("opens %s as %s", (input, expected) => {
        expect(browserNavigationUrl(input)).toBe(expected);
    });

    it.each([
        "file:///Users/me/.ssh/id_ed25519",
        "chrome://settings/passwords",
        "javascript:alert(document.cookie)",
        "devtools://devtools/bundled/inspector.html",
        "data:text/html,<script>1</script>",
        "chrome-extension://abc/popup.html",
        "view-source:https://example.com",
        "",
    ])("refuses %s", (input) => {
        expect(() => browserNavigationUrl(input)).toThrow(
            expect.objectContaining({ code: "invalid_request" }),
        );
    });
});

describe("macEditingCommands", () => {
    it("maps Mac editing shortcuts to the commands headless Chrome needs", () => {
        expect(macEditingCommands("KeyA", 4)).toEqual(["selectAll"]);
        expect(macEditingCommands("KeyZ", 4)).toEqual(["undo"]);
        expect(macEditingCommands("KeyZ", 4 | 8)).toEqual(["redo"]);
        expect(macEditingCommands("Backspace", 1)).toEqual(["deleteWordBackward"]);
        expect(macEditingCommands("ArrowLeft", 4 | 8)).toEqual([
            "moveToLeftEndOfLineAndModifySelection",
        ]);
        expect(macEditingCommands("KeyC", 4)).toEqual([]);
        expect(macEditingCommands("KeyA", 0)).toEqual([]);
    });
});

describe("stream encoding", () => {
    it("frames a header and a JPEG, and wraps both kinds of record", () => {
        const jpeg = fakeJpeg(640, 480);
        const packet = encodeBrowserFramePacket(
            {
                frameId: 7,
                tabId: "T1",
                width: 640,
                height: 480,
                viewportWidth: 320,
                viewportHeight: 240,
                timestamp: 1,
            },
            jpeg,
        );
        const length = packet.readUInt32BE(0);
        expect(JSON.parse(packet.subarray(4, 4 + length).toString())).toMatchObject({ frameId: 7 });
        expect(Buffer.compare(packet.subarray(4 + length), jpeg)).toBe(0);
        const record = encodeBrowserRecord(2, packet);
        expect(record[0]).toBe(2);
        expect(record.readUInt32BE(1)).toBe(packet.length);
        expect(jpegSize(jpeg)).toEqual({ width: 640, height: 480 });
        expect(jpegSize(Buffer.from("not a jpeg"))).toBeUndefined();
    });
});

describe("completeClientHints", () => {
    const empty = {
        brands: [
            { brand: "Chromium", version: "158" },
            { brand: "Not.A/Brand", version: "24" },
            { brand: "Google Chrome", version: "158" },
        ],
        fullVersionList: [],
        platform: "macOS",
        platformVersion: "",
        architecture: "",
        model: "",
        mobile: false,
        bitness: "",
        wow64: false,
    };

    it("fills what Chrome leaves empty under --user-agent", () => {
        expect(
            completeClientHints(empty, {
                fullVersion: "158.0.8127.108",
                platformVersion: "27.2.1",
                arch: "arm64",
            }),
        ).toMatchObject({
            fullVersionList: [
                { brand: "Chromium", version: "158.0.8127.108" },
                { brand: "Not.A/Brand", version: "24.0.0.0" },
                { brand: "Google Chrome", version: "158.0.8127.108" },
            ],
            platformVersion: "27.2.1",
            architecture: "arm",
            bitness: "64",
        });
        expect(
            completeClientHints(empty, {
                fullVersion: "158.0.1.2",
                platformVersion: "",
                arch: "x64",
            }),
        ).toMatchObject({ architecture: "x86", bitness: "64", platformVersion: "" });
    });

    it("keeps what Chrome did report", () => {
        const reported = {
            ...empty,
            fullVersionList: [{ brand: "Google Chrome", version: "158.0.9.9" }],
            platformVersion: "26.0.0",
            architecture: "x86",
            bitness: "64",
        };
        expect(
            completeClientHints(reported, {
                fullVersion: "158.0.8127.108",
                platformVersion: "27.2.1",
                arch: "arm64",
            }),
        ).toEqual(reported);
    });
});

describe("parseScreen", () => {
    it("reads AppKit's main screen and refuses nonsense", () => {
        expect(
            parseScreen(
                JSON.stringify({
                    width: 1728,
                    height: 1117,
                    workAreaLeft: 0,
                    workAreaTop: 38,
                    workAreaRight: 0,
                    workAreaBottom: 93,
                    deviceScaleFactor: 2,
                }),
            ),
        ).toEqual({
            width: 1728,
            height: 1117,
            workAreaLeft: 0,
            workAreaTop: 38,
            workAreaRight: 0,
            workAreaBottom: 93,
            deviceScaleFactor: 2,
            colorDepth: 30,
        });
        expect(() => parseScreen('{"width":-1}')).toThrow();
    });
});

describe("CdpConnection", () => {
    it("matches replies across split and joined pipe chunks and delivers session events", async () => {
        const toChrome = new PassThrough();
        const fromChrome = new PassThrough();
        const connection = new CdpConnection(toChrome, fromChrome);
        const events: unknown[] = [];
        connection.onEvent((event) => events.push(event));

        const reply = connection.send("Browser.getVersion");
        const sent = JSON.parse(String(toChrome.read()).replaceAll("\0", "")) as { id: number };
        const wire = `{"method":"Page.loadEventFired","params":{"timestamp":1},"sessionId":"S1"}\0${JSON.stringify({ id: sent.id, result: { product: "Chrome/158" } })}\0`;
        fromChrome.write(wire.slice(0, 20));
        fromChrome.write(wire.slice(20));

        await expect(reply).resolves.toEqual({ product: "Chrome/158" });
        expect(events).toEqual([
            { method: "Page.loadEventFired", params: { timestamp: 1 }, sessionId: "S1" },
        ]);

        const failing = connection.send("Page.navigate", { url: "x" }, "S1");
        fromChrome.end();
        await expect(failing).rejects.toThrow("closed");
        expect(connection.closed).toBe(true);
    });
});
