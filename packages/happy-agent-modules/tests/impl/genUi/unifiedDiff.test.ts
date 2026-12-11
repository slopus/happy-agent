import { describe, expect, it } from "vitest";

import { unifiedDiff } from "../../../sources/impl/genUi/unifiedDiff.js";

describe("a diff component's unified diff", () => {
    it("writes one hunk with context around a change", () => {
        const before = "a\nb\nc\nd\ne\nf\ng\nh\n";
        const after = "a\nb\nc\nD\ne\nf\ng\nh\n";
        expect(unifiedDiff(before, after, 3)).toBe(
            "@@ -1,7 +1,7 @@\n a\n b\n c\n-d\n+D\n e\n f\n g",
        );
        expect(unifiedDiff(before, after, 0)).toBe("@@ -4 +4 @@\n-d\n+D");
    });

    it("splits far changes into hunks and joins near ones", () => {
        const text = (words: Readonly<Record<number, string>>) =>
            Array.from(
                { length: 20 },
                (_, index) => `${words[index + 1] ?? String(index + 1)}\n`,
            ).join("");
        expect(unifiedDiff(text({}), text({ 2: "two", 18: "eighteen" }), 1)).toBe(
            "@@ -1,3 +1,3 @@\n 1\n-2\n+two\n 3\n@@ -17,3 +17,3 @@\n 17\n-18\n+eighteen\n 19",
        );
        expect(unifiedDiff(text({}), text({ 2: "two", 4: "four" }), 1)).toBe(
            "@@ -1,5 +1,5 @@\n 1\n-2\n+two\n 3\n-4\n+four\n 5",
        );
    });

    it("counts pure additions and removals from the line before", () => {
        expect(unifiedDiff("a\nb\n", "a\nx\nb\n", 0)).toBe("@@ -1,0 +2 @@\n+x");
        expect(unifiedDiff("a\nb\n", "b\n", 0)).toBe("@@ -1 +0,0 @@\n-a");
        expect(unifiedDiff("", "new\n", 3)).toBe("@@ -0,0 +1 @@\n+new");
    });

    it("is undefined for identical texts", () => {
        expect(unifiedDiff("same\n", "same\n", 3)).toBeUndefined();
        expect(unifiedDiff("", "", 3)).toBeUndefined();
    });
});
