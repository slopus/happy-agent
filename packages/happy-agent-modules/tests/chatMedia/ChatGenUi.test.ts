import { readdirSync, readFileSync } from "node:fs";

import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";

import { compileChatGenUi } from "../../sources/chatMedia/impl/compileChatGenUi.js";
import { genUiTool } from "../../sources/chatMedia/tools/gen_ui.js";

const fixtures = new URL("../../../../docs/genui/", import.meta.url);
const source = readFileSync(new URL("examples/01-stats.genui.json", fixtures), "utf8");
const compiled: unknown = JSON.parse(
    readFileSync(new URL("render/compiled/01-stats.render.json", fixtures), "utf8"),
);
const documentOf = (root: unknown) => JSON.stringify({ genui: 1, fallback: "A view.", root });
const button = (action: unknown) => documentOf({ type: "button", label: "Continue", action });

describe("direct chat Gen UI", () => {
    it("takes the root node directly and retains component-specific fields", () => {
        const parameters = genUiTool().parameters;
        if (parameters === undefined) throw new Error("Gen UI requires a root node schema.");
        expect(parameters.additionalProperties).toBe(true);
        expect(Value.Check(parameters, { type: "text", text: "Hello" })).toBe(true);
        expect(
            Value.Check(parameters, { type: "stack", children: [{ type: "text", text: "Hello" }] }),
        ).toBe(true);
        for (const input of [
            null,
            [],
            "{}",
            {},
            { type: "" },
            { document: {} },
            { genui: 1, root: { type: "text", text: "Hello" } },
        ]) {
            expect(Value.Check(parameters, input)).toBe(false);
        }
    });

    it("matches the cross-platform compiler fixture exactly and is deterministic", () => {
        expect(compileChatGenUi(source)).toEqual({ type: "gen_ui", document: compiled });
        expect(compileChatGenUi(source)).toEqual(compileChatGenUi(source));
    });

    it("returns only a small confirmation to the model, not the render tree", () => {
        const result = genUiTool().toLLM({ shown: true, presentation: compileChatGenUi(source) });
        expect(JSON.stringify(result)).toContain("no artifact was created");
        expect(JSON.stringify(result)).toContain("revenue $1.24M");
        expect(JSON.stringify(result)).not.toContain("genuiRender");
    });

    it.each(["assets/photo.png", "https://example.com/photo.png", "file:///private/photo.png"])(
        "refuses image references without resolving %s",
        (src) => {
            expect(() =>
                compileChatGenUi(documentOf({ type: "image", src, alt: "Photo" })),
            ).toThrow(/root<image>\.src: pictures in cards are not turned on here yet/);
        },
    );

    it("refuses a raw image by its path, as every other picture", () => {
        expect(() =>
            compileChatGenUi(
                documentOf({
                    type: "raw",
                    root: { type: "image", props: { file: "a.png", alt: "A" } },
                }),
            ),
        ).toThrow(/root<raw>\.root<image>\.props\.file: pictures in cards are not turned on/);
    });

    it("holds raw elements to the same actions and links as components", () => {
        const raw = (element: unknown) =>
            documentOf({
                type: "card",
                children: [{ type: "raw", root: { type: "box", children: [element] } }],
            });
        expect(
            compileChatGenUi(
                raw({
                    type: "button",
                    props: { label: "Go", action: { type: "message", text: "Go" } },
                }),
            ).type,
        ).toBe("gen_ui");
        expect(() =>
            compileChatGenUi(
                raw({
                    type: "button",
                    props: { label: "Go", action: { type: "tool", name: "exec_command" } },
                }),
            ),
        ).toThrow(/raw\.1\.action: direct chat Gen UI supports only message, open, and copy/);
        expect(() =>
            compileChatGenUi(
                raw({
                    type: "text",
                    props: { spans: [{ text: "x", link: "javascript:alert(1)" }] },
                }),
            ),
        ).toThrow(/links may only be absolute HTTPS URLs/);
    });

    it("shows a diff, a horizontal bar chart and chart options", () => {
        for (const root of [
            { type: "diff", file: "a.ts", before: "a\n", after: "b\n" },
            {
                type: "chart",
                kind: "hbar",
                labels: ["a", "b"],
                series: [{ name: "s", values: [1, 2] }],
            },
            {
                type: "chart",
                kind: "line",
                labels: Array.from({ length: 120 }, (_, index) => String(index)),
                series: [{ name: "s", values: Array.from({ length: 120 }, (_, index) => index) }],
                format: { style: "percent", decimals: 0 },
                yMin: 0,
                yMax: 200,
                xTitle: "Minute",
                yTitle: "Load",
            },
        ]) {
            expect(compileChatGenUi(documentOf(root)).type).toBe("gen_ui");
        }
    });

    it("shows every card of the Gen UI guide as written", () => {
        const guide = readFileSync(new URL("../GENUI.md", fixtures), "utf8");
        let cards = 0;
        for (const block of guide.split("```json\n").slice(1)) {
            // Placeholders such as <agentId> stand for an ID the model fills in.
            const node = JSON.parse(
                block.slice(0, block.indexOf("```")).replaceAll("<agentId>", "a1"),
            ) as { type?: unknown };
            if (node.type === undefined) continue;
            expect(compileChatGenUi(documentOf(node)).type).toBe("gen_ui");
            cards += 1;
        }
        expect(cards).toBeGreaterThanOrEqual(6);
    });

    it("draws the example of every component page but the ones that only show pictures", () => {
        const components = new URL("components/", fixtures);
        const pictured: string[] = [];
        for (const page of readdirSync(components).sort()) {
            const text = readFileSync(new URL(page, components), "utf8");
            const block = text.split("## Example")[1]!.split("```json\n")[1]!;
            const example: unknown = JSON.parse(block.slice(0, block.indexOf("```")));
            try {
                compileChatGenUi(documentOf(example));
            } catch (error) {
                expect(String(error)).toContain("pictures in cards are not turned on");
                pictured.push(page);
            }
        }
        expect(pictured).toEqual(["gallery.md", "image.md", "stack.md"]);
    });

    it.each(["13-secret", "14-cluster-secret"])("refuses artifact-only %s actions", (name) => {
        const input = readFileSync(new URL(`examples/${name}.genui.json`, fixtures), "utf8");
        expect(() => compileChatGenUi(input)).toThrow(/supports only message, open, and copy/);
    });

    it("refuses plugins and tool execution", () => {
        expect(() =>
            compileChatGenUi(button({ type: "plugin", plugin: { id: "example" } })),
        ).toThrow(/supports only message, open, and copy/);
        expect(() =>
            compileChatGenUi(button({ type: "tool", name: "exec_command", input: {} })),
        ).toThrow(/supports only message, open, and copy/);
    });

    it.each([
        "http://example.com",
        "https:example.com",
        "javascript:alert(1)",
        "file:///etc/passwd",
        "https://person:pass@example.com",
        " https://example.com",
        "https://example.com/a b",
        "https://example.com\\other",
        "happy://settings",
        "happy://artifacts/",
        "happy://artifacts/a1/extra",
        "happy://agents/a1?version=2",
        "happy://artifacts/a1?version=0",
        "happy://artifacts/a1?version=01",
        "happy://artifacts/a.b",
        "happy://bots/b1",
        "happy://users/u1/files/a.txt",
        "happy://agents/a1/files/",
        "happy://agents/a1/files/../secrets",
        "happy://agents/a1/files/a//b",
        "happy://agents/a1/files/%2e%2e/x",
        "happy://agents/a1/files/a%2Fb",
        "happy://agents/a1/files/a%5Cb",
        "happy://agents/a1/files/a%00b",
        "happy://agents/a1/files/a%zz",
        "happy://agents/a1/files/a%FF",
        "happy://agents/a1/files/a.rs#L9-L4",
        "happy://agents/a1/files/a.rs#L0",
        "happy://agents/a1/files/a.rs#42",
        "happy://user:pass@agents/a1",
        "happy://abcdefghijklmnopqrstuvwx/artifacts/a1",
        "happy-file://agents/a1/a.txt",
        "HAPPY://artifacts/a1",
    ])("refuses unsafe open and Markdown links: %s", (url) => {
        expect(() => compileChatGenUi(button({ type: "open", url }))).toThrow(
            /open actions may only go to absolute HTTPS URLs/,
        );
        // The Markdown parser may preserve malformed links as text rather than a link.
        if (!url.includes(" ") && !url.includes(")") && !url.includes("\\")) {
            expect(() =>
                compileChatGenUi(documentOf({ type: "text", text: `[Read more](${url})` })),
            ).toThrow(/links may only be absolute HTTPS URLs/);
        }
    });

    it.each([
        "https://example.com/docs",
        "HTTPS://EXAMPLE.COM/docs?q=x#section",
        "happy://settings/providers",
        "happy://settings/providers/import?tab=keys",
        "happy://artifacts/a1b2c3",
        "happy://artifacts/a1b2c3?version=12",
        "happy://agents/ckixigb1dj2yjctcg302kyh5",
        "happy://surfaces/s_1-x",
        "happy://users/u1",
        "happy://workspaces/w1",
        "happy://projects/p1",
        "happy://workspaces/w1/services/api",
        "happy://agents/a1/files/src/main.rs",
        "happy://agents/a1/files/src/main.rs#L42",
        "happy://agents/a1/files/src/main.rs#L4-L9",
        "happy://agents/a1/files/My%20Notes/%C3%A9t%C3%A9.md",
        "happy://workspaces/w1/files/a.txt#L1",
    ])("opens and links HTTPS pages, settings pages and Happy links: %s", (url) => {
        expect(compileChatGenUi(button({ type: "open", url })).type).toBe("gen_ui");
        expect(
            compileChatGenUi(documentOf({ type: "text", text: `[Read more](${url})` })).type,
        ).toBe("gen_ui");
    });

    it.each([
        { type: "message", text: "Break down Q3" },
        { type: "copy", text: "$1.24M" },
        { type: "copy", text: "" },
        { type: "open", url: "https://example.com/report" },
    ])("keeps safe action $type unchanged", (action) => {
        expect(compileChatGenUi(button(action)).document.elements.button?.props.action).toEqual(
            action,
        );
    });

    it("reports invalid props, nesting, authoring bytes, and render expansion", () => {
        expect(() =>
            compileChatGenUi(documentOf({ type: "stat", label: "Revenue", value: 123 })),
        ).toThrow(/root<stat>\.value/);
        expect(() => compileChatGenUi(" ".repeat(256 * 1024 + 1))).toThrow(/larger/);
        expect(() =>
            compileChatGenUi(documentOf({ type: "text", text: "é".repeat(128 * 1024) })),
        ).toThrow(/larger/);
        expect(() =>
            compileChatGenUi(
                documentOf({
                    type: "stack",
                    children: Array.from({ length: 200 }, () => ({ type: "text", text: "Item" })),
                }),
            ),
        ).toThrow(/more than 200 nodes/);
        let nested: unknown = { type: "text", text: "Deep" };
        for (let depth = 0; depth < 7; depth++) nested = { type: "stack", children: [nested] };
        expect(() => compileChatGenUi(documentOf(nested))).toThrow(/nested deeper/);
        const columns = ["a", "b", "c", "d", "e", "f"].map((key) => ({ key, label: key }));
        const rows = Array.from({ length: 30 }, () =>
            Object.fromEntries(columns.map(({ key }) => [key, "x"])),
        );
        expect(() =>
            compileChatGenUi(
                documentOf({
                    type: "stack",
                    children: Array.from({ length: 12 }, () => ({ type: "table", columns, rows })),
                }),
            ),
        ).toThrow(/more than 4000/);
    });
});
