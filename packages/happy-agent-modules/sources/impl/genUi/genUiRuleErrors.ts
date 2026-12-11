import { genUiRawErrors } from "./genUiRaw.js";
import { diffLines, MAX_DIFF_LINES } from "./unifiedDiff.js";

/**
 * The rules of a component's props that their shapes cannot say: how many labels each kind of
 * chart takes, a diff's two forms, and a `raw` tree against the render catalog. `props` are the
 * node's props; `at` names the node.
 */
export function genUiRuleErrors(
    type: string,
    props: Readonly<Record<string, unknown>>,
    at: string,
): string[] {
    const errors: string[] = [];
    switch (type) {
        case "chart": {
            const kind = typeof props.kind === "string" ? props.kind : "";
            const labels = Array.isArray(props.labels) ? props.labels.length : 0;
            const most = kind === "bar" ? 36 : kind === "hbar" || kind === "donut" ? 24 : 120;
            if (labels > most) {
                errors.push(`${at}.labels: a ${kind} chart takes at most ${String(most)} labels`);
            }
            const decimals = (props.format as { decimals?: unknown } | undefined)?.decimals;
            if (decimals !== undefined && !whole(decimals, 0, 4)) {
                errors.push(`${at}.format.decimals: must be a whole number from 0 to 4`);
            }
            const yMin = typeof props.yMin === "number" ? props.yMin : undefined;
            const yMax = typeof props.yMax === "number" ? props.yMax : undefined;
            if (yMin !== undefined && yMax !== undefined && yMin >= yMax) {
                errors.push(`${at}.yMin: must be below yMax`);
            }
            if (kind === "hbar") {
                const series = Array.isArray(props.series) ? props.series : [];
                const values = (series[0] as { values?: unknown } | undefined)?.values;
                const negative = Array.isArray(values)
                    ? values.findIndex((value) => typeof value === "number" && value < 0)
                    : -1;
                if (negative !== -1) {
                    errors.push(
                        `${at}.series[0].values[${String(negative)}]: an hbar chart takes no negative values`,
                    );
                }
                if (yMax !== undefined && yMax <= 0) {
                    errors.push(`${at}.yMax: must be above 0 for an hbar chart`);
                }
            }
            break;
        }
        case "diff": {
            const diff = props.diff !== undefined;
            const before = props.before !== undefined;
            const after = props.after !== undefined;
            if (diff && (before || after)) {
                errors.push(`${at}: give either diff, or before and after, not both`);
            } else if (!diff && !(before && after)) {
                errors.push(`${at}: needs diff, or both before and after`);
            }
            for (const key of ["before", "after"]) {
                const text = props[key];
                if (typeof text === "string" && diffLines(text).length > MAX_DIFF_LINES) {
                    errors.push(
                        `${at}.${key}: more than ${String(MAX_DIFF_LINES)} lines; give the change as diff`,
                    );
                }
            }
            if (props.context !== undefined && !whole(props.context, 0, 20)) {
                errors.push(`${at}.context: must be a whole number from 0 to 20`);
            }
            break;
        }
        case "raw":
            if (props.root !== undefined) errors.push(...genUiRawErrors(props.root, at));
            break;
    }
    return errors;
}

/** Whether `value` is a whole number from `min` to `max`. */
function whole(value: unknown, min: number, max: number): boolean {
    return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}
