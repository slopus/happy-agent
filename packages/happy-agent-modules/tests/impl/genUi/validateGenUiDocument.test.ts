import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { validateGenUiDocument } from "../../../sources/impl/genUi/validateGenUiDocument.js";

const examples = fileURLToPath(new URL("../../../../../docs/genui/examples", import.meta.url));

/** The errors for a document, which must be invalid. */
function errorsOf(document: unknown): readonly string[] {
    const validation = validateGenUiDocument(
        typeof document === "string" ? document : JSON.stringify(document),
    );
    if (validation.ok) throw new Error("Expected the document to be invalid.");
    return validation.errors;
}

/** A valid card with one stat, to break one rule at a time. */
function card(root: Record<string, unknown> = {}) {
    return {
        genui: 1,
        fallback: "Revenue was $1.24M.",
        root: {
            type: "card",
            title: "Q3",
            children: [{ type: "stat", label: "Revenue", value: "$1.24M" }],
            ...root,
        },
    };
}

const button = (label: string) => ({
    type: "button",
    label,
    action: { type: "message", text: label },
});

describe("the Gen UI validator", () => {
    const files = readdirSync(examples).filter((name) => name.endsWith(".genui.json"));

    it("has every example of the spec to check", () => {
        expect(files.length).toBeGreaterThanOrEqual(14);
    });

    it.each(files)("accepts the example %s", (name) => {
        const validation = validateGenUiDocument(readFileSync(join(examples, name), "utf8"));
        expect(validation.ok ? [] : validation.errors).toEqual([]);
    });

    it("accepts a small card", () => {
        expect(validateGenUiDocument(JSON.stringify(card())).ok).toBe(true);
    });

    it("names the node path and prop of every wrong prop", () => {
        expect(
            errorsOf(
                card({
                    title: 3,
                    color: "red",
                    badge: { text: "Live", tone: "magenta" },
                    children: [{ type: "stat", label: "Revenue", value: 8412 }],
                }),
            ),
        ).toEqual([
            "root<card>.color: unknown property",
            "root<card>.title: expected string",
            'root<card>.badge.tone: "magenta" is not one of neutral, accent, success, warning, danger, red, orange, yellow, green, teal, cyan, blue, indigo, purple, pink, brown, gray',
            "root<card>.children[0]<stat>.value: expected string",
        ]);
    });

    it("takes a colour name wherever a tone goes, and only colour names for a series", () => {
        expect(
            validateGenUiDocument(
                JSON.stringify(
                    card({
                        badge: { text: "Desktop", tone: "blue" },
                        children: [
                            { type: "callout", text: "Tinted", tone: "teal" },
                            {
                                type: "chart",
                                kind: "bar",
                                labels: ["a"],
                                series: [{ name: "s", values: [1], color: "brown" }],
                            },
                        ],
                    }),
                ),
            ).ok,
        ).toBe(true);
        expect(
            errorsOf(
                card({
                    children: [
                        {
                            type: "chart",
                            kind: "bar",
                            labels: ["a"],
                            series: [{ name: "s", values: [1], color: "danger" }],
                        },
                    ],
                }),
            ),
        ).toEqual([
            'root<card>.children[0]<chart>.series[0].color: "danger" is not one of red, orange, yellow, green, teal, cyan, blue, indigo, purple, pink, brown, gray',
        ]);
    });

    it("explains an action by the variant its type names", () => {
        expect(
            errorsOf(
                card({
                    actions: [{ type: "button", label: "Open", action: { type: "open" } }],
                }),
            ),
        ).toEqual(["root<card>.actions[0]<button>.action.url: required"]);
    });

    it("holds a cluster secret prefill to the public fields of its own type", () => {
        const cluster = (secret: Record<string, unknown>) =>
            card({
                actions: [
                    {
                        type: "button",
                        label: "Add key",
                        action: { type: "cluster_secret", secret },
                    },
                ],
            });
        expect(
            validateGenUiDocument(
                JSON.stringify(
                    cluster({
                        type: "git_credential",
                        name: "GitHub",
                        uses: ["git"],
                        public: {
                            server: "github.com",
                            method: { kind: "token" },
                            operations: ["read"],
                        },
                    }),
                ),
            ).ok,
        ).toBe(true);
        expect(
            errorsOf(
                cluster({
                    type: "ssh_key",
                    name: "Deploy key",
                    public: { targets: [{ host: "api.stripe.com" }] },
                }),
            ),
        ).toEqual(["root<card>.actions[0]<button>.action.secret.public.targets: unknown property"]);
    });

    it("refuses a secret action that carries a value or asks for no variables", () => {
        const secret = (prefill: Record<string, unknown>) =>
            card({
                actions: [
                    {
                        type: "button",
                        label: "Add key",
                        action: { type: "secret", secret: prefill },
                    },
                ],
            });
        expect(
            errorsOf(secret({ variables: [{ name: "STRIPE_SECRET_KEY", value: "sk_test_1" }] })),
        ).toEqual([
            "root<card>.actions[0]<button>.action.secret.variables[0].value: unknown property",
        ]);
        expect(errorsOf(secret({ id: "stripe", variables: [] }))).toEqual([
            "root<card>.actions[0]<button>.action.secret.variables: 0 items, allowed 1..64",
        ]);
    });

    it("refuses unknown types, children where none are taken, and non-node children", () => {
        expect(
            errorsOf(
                card({
                    children: [
                        { type: "text", text: "Hi", children: [] },
                        { type: "pill" },
                        "Lost",
                        { type: "stack", children: [{ type: "text" }] },
                    ],
                }),
            ),
        ).toEqual([
            "root<card>.children[0]<text>: text takes no children",
            'root<card>.children[1]: unknown type "pill"',
            "root<card>.children[2]: expected a node object",
            "root<card>.children[3]<stack>.children[0]<text>.text: required",
        ]);
    });

    it("holds actions to buttons, at most three, and only on a card", () => {
        expect(
            errorsOf(
                card({
                    actions: [button("a"), button("b"), button("c"), { type: "text", text: "d" }],
                    children: [{ type: "stack", actions: [button("e")] }],
                }),
            ),
        ).toEqual([
            "root<card>.children[0]<stack>.actions: unknown property",
            "root<card>.actions: at most 3",
            "root<card>.actions[3]<text>: must be one of button",
        ]);
    });

    it("holds ids to their pattern and to one use each", () => {
        expect(
            errorsOf(
                card({
                    id: "q3",
                    children: [
                        { type: "text", id: "q3", text: "Again" },
                        { type: "text", id: "bad id", text: "Spaced" },
                    ],
                }),
            ),
        ).toEqual([
            'root<card>.children[0]<text>.id: "q3" is used twice',
            "root<card>.children[1]<text>.id: must be 1–64 letters, digits, _ or -",
        ]);
    });

    it("holds the document to its version, root, and limits", () => {
        expect(errorsOf({ ...card(), genui: 2, extra: true })).toEqual([
            "extra: unknown property",
            "genui: expected 1",
        ]);
        expect(errorsOf({ genui: 1 })).toEqual(["root: required"]);
        let deep: Record<string, unknown> = { type: "text", text: "Deep" };
        for (let level = 0; level < 6; level += 1) deep = { type: "stack", children: [deep] };
        expect(errorsOf({ genui: 1, root: deep })).toEqual([
            `root${"<stack>.children[0]".repeat(6)}<text>: nested deeper than 6`,
        ]);
        const many = Array.from({ length: 200 }, () => ({ type: "text", text: "x" }));
        expect(errorsOf({ genui: 1, root: { type: "stack", children: many } })).toEqual([
            "document: more than 200 nodes",
        ]);
        expect(
            errorsOf(`{"genui":1,"root":{"type":"text","text":"${"x".repeat(262_144)}"}}`),
        ).toEqual(["document: larger than 262144 bytes"]);
        expect(errorsOf("{")[0]).toMatch(/^document: not JSON/);
        expect(errorsOf([])).toEqual(["document: expected object"]);
    });

    it("holds each kind of chart to its labels, format, bounds and values", () => {
        const chart = (props: Record<string, unknown>) => ({
            genui: 1,
            root: {
                type: "chart",
                kind: "line",
                labels: ["a", "b"],
                series: [{ name: "s", values: [1, 2] }],
                ...props,
            },
        });
        const labels = (count: number) => Array.from({ length: count }, (_, i) => String(i));
        expect(validateGenUiDocument(JSON.stringify(chart({ labels: labels(120) }))).ok).toBe(true);
        expect(errorsOf(chart({ labels: labels(121) }))).toContain(
            "root<chart>.labels: 121 items, allowed 1..120",
        );
        expect(errorsOf(chart({ kind: "bar", labels: labels(37) }))).toEqual([
            "root<chart>.labels: a bar chart takes at most 36 labels",
        ]);
        expect(errorsOf(chart({ kind: "donut", labels: labels(25) }))).toEqual([
            "root<chart>.labels: a donut chart takes at most 24 labels",
        ]);
        expect(errorsOf(chart({ format: { decimals: 1.5 } }))).toEqual([
            "root<chart>.format.decimals: must be a whole number from 0 to 4",
        ]);
        expect(errorsOf(chart({ yMin: 5, yMax: 5 }))).toEqual([
            "root<chart>.yMin: must be below yMax",
        ]);
        expect(
            errorsOf(chart({ kind: "hbar", series: [{ name: "s", values: [1, -2] }], yMax: 0 })),
        ).toEqual([
            "root<chart>.series[0].values[1]: an hbar chart takes no negative values",
            "root<chart>.yMax: must be above 0 for an hbar chart",
        ]);
    });

    it("takes a diff as a unified diff or as before and after, within its limits", () => {
        const diff = (props: Record<string, unknown>) => ({
            genui: 1,
            root: { type: "diff", ...props },
        });
        expect(validateGenUiDocument(JSON.stringify(diff({ diff: "@@ -1 +1 @@" }))).ok).toBe(true);
        expect(errorsOf(diff({ diff: "x", before: "a", after: "b" }))).toEqual([
            "root<diff>: give either diff, or before and after, not both",
        ]);
        expect(errorsOf(diff({ before: "a" }))).toEqual([
            "root<diff>: needs diff, or both before and after",
        ]);
        expect(errorsOf(diff({ before: "a\n".repeat(2001), after: "", context: 21 }))).toEqual([
            "root<diff>.before: more than 2000 lines; give the change as diff",
            "root<diff>.context: must be a whole number from 0 to 20",
        ]);
    });

    it("checks a raw tree against the render catalog, element by element", () => {
        const raw = (root: unknown) => ({ genui: 1, root: { type: "raw", root } });
        expect(errorsOf(raw({ type: "box", children: [{ type: "panel" }] }))).toEqual([
            'root<raw>.root<box>.children[0]: unknown render primitive "panel"',
        ]);
        expect(
            errorsOf(raw({ type: "text", props: { spans: [] }, children: [], extra: 1 })),
        ).toEqual(
            expect.arrayContaining([
                "root<raw>.root<text>.extra: unknown property",
                "root<raw>.root<text>.props.spans: 0 items, allowed 1..any",
                "root<raw>.root<text>: text takes no children",
            ]),
        );
        expect(
            errorsOf(
                raw({ type: "image", props: { file: "a.png", alt: "A", width: 10, viewer: {} } }),
            ),
        ).toEqual([
            "root<raw>.root<image>.props.width: filled in by the server from the picture; leave it out",
            "root<raw>.root<image>.props.viewer: not available in raw",
        ]);
        expect(errorsOf(raw({ type: "switch", props: {}, slots: { wide: [] } }))).toEqual([
            "root<raw>.root<switch>.slots.wide: switch has no such slot",
        ]);
        let deep: unknown = { type: "bar", props: { value: 1 } };
        for (let depth = 0; depth < 16; depth += 1)
            deep = { type: "box", props: {}, children: [deep] };
        expect(errorsOf(raw(deep)).at(-1)).toMatch(/: nested deeper than 16$/);
        const many = Array.from({ length: 400 }, () => ({ type: "bar", props: { value: 1 } }));
        expect(errorsOf(raw({ type: "box", props: {}, children: many }))).toEqual([
            "root<raw>.root: more than 400 elements",
        ]);
    });
});
