import { Value } from "@sinclair/typebox/value";
import { expect, it } from "vitest";
import { taskOrderKeySchema } from "../../sources/tasks/Task.js";
import { taskOrderKeyBetween as between } from "../../sources/tasks/impl/taskOrderKeyBetween.js";

it.each([
    [null, null, "a0"],
    [null, "a0", "Zz"],
    ["az", null, "b00"],
    ["a0", "a1", "a0V"],
    ["a0", "a0V", "a0G"],
    ["a0", "a01", "a00V"],
    ["a0", "a1V", "a1"],
    [null, "a0V", "a0"],
    ["a0V", null, "a1"],
] as const)("agrees with Cloud between %s and %s", (before, after, expected) => {
    expect(between(before, after)).toBe(expected);
    expect(Value.Check(taskOrderKeySchema, expected)).toBe(true);
});

it("prepends ten thousand times and extends a single gap beyond 64 characters", () => {
    let first = between(null, null);
    for (let i = 0; i < 10_000; i++) {
        const next = between(null, first);
        expect(next < first).toBe(true);
        first = next;
    }
    expect(first.length).toBeLessThan(6);
    let upper = "a1";
    for (let i = 0; i < 500; i++) {
        const next = between("a0", upper);
        expect(next > "a0" && next < upper).toBe(true);
        upper = next;
    }
    expect(upper.length).toBeGreaterThan(64);
    expect(Value.Check(taskOrderKeySchema, upper)).toBe(true);
});

it("rejects malformed stored ranks, but not a fractional extension of the minimum integer", () => {
    const minimum = `A${"0".repeat(26)}`;
    for (const bad of ["", "123", "a", "b0", "a!", "a00", "a0\n", minimum]) {
        expect(Value.Check(taskOrderKeySchema, bad)).toBe(false);
    }
    expect(Value.Check(taskOrderKeySchema, `${minimum}V`)).toBe(true);
    expect(() => between("a0", "a0")).toThrow();
});
