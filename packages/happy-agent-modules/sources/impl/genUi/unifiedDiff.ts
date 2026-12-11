/** The most lines a `diff` component's `before` and `after` each take. */
export const MAX_DIFF_LINES = 2000;

type Op = "same" | "removed" | "added";

/** A text's lines, a final newline ending the last rather than starting another. */
export function diffLines(text: string): string[] {
    if (text === "") return [];
    return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
}

/**
 * The unified diff of `before` and `after` that a `diff` component shows
 * (`docs/genui/components/diff.md`): `@@` hunks of the changed lines with `context` unchanged
 * lines around each, joined where they would overlap. Undefined when nothing changed. Each text
 * holds at most `MAX_DIFF_LINES` lines.
 */
export function unifiedDiff(before: string, after: string, context: number): string | undefined {
    const ops = editScript(diffLines(before), diffLines(after));
    const changed = ops.flatMap(([op], index) => (op === "same" ? [] : [index]));
    const first = changed[0];
    if (first === undefined) return undefined;
    // Hunks as ranges of `ops`, each change widened by `context` and overlapping ones merged.
    const hunks: [number, number][] = [];
    let current: [number, number] = [Math.max(0, first - context), first + 1 + context];
    for (const index of changed.slice(1)) {
        const start = Math.max(0, index - context);
        if (start <= current[1]) current[1] = index + 1 + context;
        else {
            hunks.push(current);
            current = [start, index + 1 + context];
        }
    }
    hunks.push(current);
    // Line numbers on each side, 1-based, at every position of `ops`.
    const oldAt: number[] = [];
    const newAt: number[] = [];
    let oldLine = 1;
    let newLine = 1;
    for (const [op] of ops) {
        oldAt.push(oldLine);
        newAt.push(newLine);
        if (op !== "added") oldLine += 1;
        if (op !== "removed") newLine += 1;
    }
    const text: string[] = [];
    for (const [start, end] of hunks) {
        const part = ops.slice(start, Math.min(end, ops.length));
        const oldCount = part.filter(([op]) => op !== "added").length;
        const newCount = part.filter(([op]) => op !== "removed").length;
        text.push(`@@ -${range(oldAt[start]!, oldCount)} +${range(newAt[start]!, newCount)} @@`);
        for (const [op, line] of part) {
            text.push(`${op === "same" ? " " : op === "removed" ? "-" : "+"}${line}`);
        }
    }
    return text.join("\n");
}

/**
 * A hunk header's range: `start,count`, the count left out when it is 1, and the line before the
 * hunk as the start when it holds none of that side's lines.
 */
function range(first: number, count: number): string {
    if (count === 0) return `${String(Math.max(0, first - 1))},0`;
    return count === 1 ? String(first) : `${String(first)},${String(count)}`;
}

/**
 * Every line of `before` and `after` in order, each kept, removed or added, by a longest common
 * subsequence of lines after the shared start and end are set aside.
 */
function editScript(before: readonly string[], after: readonly string[]): [op: Op, line: string][] {
    let head = 0;
    while (head < before.length && head < after.length && before[head] === after[head]) head += 1;
    let tail = 0;
    while (
        tail < before.length - head &&
        tail < after.length - head &&
        before[before.length - 1 - tail] === after[after.length - 1 - tail]
    ) {
        tail += 1;
    }
    const old = before.slice(head, before.length - tail);
    const next = after.slice(head, after.length - tail);
    // `common[i * width + j]`: the longest common subsequence of `old[i..]` and `next[j..]`.
    const width = next.length + 1;
    const common = new Uint16Array((old.length + 1) * width);
    for (let i = old.length - 1; i >= 0; i -= 1) {
        for (let j = next.length - 1; j >= 0; j -= 1) {
            common[i * width + j] =
                old[i] === next[j]
                    ? common[(i + 1) * width + j + 1]! + 1
                    : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
        }
    }
    const out: [Op, string][] = before.slice(0, head).map((line) => ["same", line]);
    let i = 0;
    let j = 0;
    while (i < old.length || j < next.length) {
        if (i < old.length && j < next.length && old[i] === next[j]) {
            out.push(["same", old[i]!]);
            i += 1;
            j += 1;
        } else if (
            j < next.length &&
            (i === old.length || common[i * width + j + 1]! >= common[(i + 1) * width + j]!)
        ) {
            out.push(["added", next[j]!]);
            j += 1;
        } else {
            out.push(["removed", old[i]!]);
            i += 1;
        }
    }
    out.push(...before.slice(before.length - tail).map((line): [Op, string] => ["same", line]));
    // Removals before additions within a run of changes, as unified diffs write them.
    let at = 0;
    while (at < out.length) {
        if (out[at]![0] === "same") {
            at += 1;
            continue;
        }
        let end = at;
        while (end < out.length && out[end]![0] !== "same") end += 1;
        const run = out.slice(at, end);
        out.splice(
            at,
            run.length,
            ...run.filter(([op]) => op === "removed"),
            ...run.filter(([op]) => op === "added"),
        );
        at = end;
    }
    return out;
}
