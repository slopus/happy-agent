import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

import { describeGenUiValue } from "./describeGenUiValue.js";
import { GEN_UI_RENDER_PRIMITIVES } from "./genUiSchemas.js";

/** The most elements one `raw` node holds. */
export const MAX_RAW_ELEMENTS = 400;
/** The deepest a `raw` tree nests, its root at 1. */
export const MAX_RAW_DEPTH = 16;

/** The keys of a nested render element. */
const ELEMENT_KEYS = new Set(["type", "props", "children", "slots"]);
/** The props of an `image` the daemon fills in from the picture it names. */
const MEASURED = new Set(["width", "height", "thumbhash"]);

/**
 * Every reason the tree `root` of the `raw` node at `at` is not one the render catalog allows
 * (`docs/genui/components/raw.md`), each named by its path, such as
 * `root<raw>.root<box>.children[0]<text>.props.role`.
 */
export function genUiRawErrors(root: unknown, at: string): string[] {
    const errors: string[] = [];
    let count = 0;
    const element = (value: unknown, path: string, depth: number) => {
        if (!isRecord(value)) {
            errors.push(`${path}: expected a render element object`);
            return;
        }
        const type = value.type;
        const primitive = typeof type === "string" ? GEN_UI_RENDER_PRIMITIVES.get(type) : undefined;
        if (primitive === undefined) {
            errors.push(
                `${path}: unknown render primitive ${type === undefined ? "undefined" : JSON.stringify(type)}`,
            );
            return;
        }
        const name = type as string;
        const here = `${path}<${name}>`;
        count += 1;
        if (depth > MAX_RAW_DEPTH) {
            errors.push(`${here}: nested deeper than ${String(MAX_RAW_DEPTH)}`);
            return;
        }
        for (const key of Object.keys(value)) {
            if (!ELEMENT_KEYS.has(key)) errors.push(`${here}.${key}: unknown property`);
        }
        const props = value.props ?? {};
        errors.push(
            ...describeGenUiValue(
                primitive.props,
                name === "image" ? imageProps(props, here, errors) : props,
                `${here}.props`,
            ),
        );
        if (value.children !== undefined) {
            if (!primitive.children) errors.push(`${here}: ${name} takes no children`);
            else if (!Array.isArray(value.children))
                errors.push(`${here}.children: expected array`);
            else {
                value.children.forEach((child: unknown, index) => {
                    element(child, `${here}.children[${String(index)}]`, depth + 1);
                });
            }
        }
        if (value.slots === undefined) return;
        if (!isRecord(value.slots)) {
            errors.push(`${here}.slots: expected object`);
            return;
        }
        for (const [slot, elements] of Object.entries(value.slots)) {
            const rule = primitive.slots.get(slot);
            if (rule === undefined) {
                errors.push(`${here}.slots.${slot}: ${name} has no such slot`);
                continue;
            }
            if (!Array.isArray(elements)) {
                errors.push(`${here}.slots.${slot}: expected array`);
                continue;
            }
            if (elements.length > rule.max) {
                errors.push(`${here}.slots.${slot}: at most ${String(rule.max)}`);
            }
            elements.forEach((child: unknown, index) => {
                const childAt = `${here}.slots.${slot}[${String(index)}]`;
                const childType = isRecord(child) ? child.type : undefined;
                if (
                    rule.allowed !== undefined &&
                    typeof childType === "string" &&
                    !rule.allowed.includes(childType)
                ) {
                    errors.push(`${childAt}: must be one of ${rule.allowed.join(", ")}`);
                }
                element(child, childAt, depth + 1);
            });
        }
    };
    element(root, `${at}.root`, 1);
    if (count > MAX_RAW_ELEMENTS) {
        errors.push(`${at}.root: more than ${String(MAX_RAW_ELEMENTS)} elements`);
    }
    return errors;
}

/**
 * An image's props as the render catalog checks them: the author names the picture in `file` and
 * the daemon measures it, so the measured props are refused and stand-ins take their place;
 * `viewer` needs the document's `viewers`, which `raw` cannot write.
 */
function imageProps(props: unknown, at: string, errors: string[]): unknown {
    if (!isRecord(props)) return props;
    const checked: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(props)) {
        if (MEASURED.has(key)) {
            errors.push(
                `${at}.props.${key}: filled in by the server from the picture; leave it out`,
            );
        } else if (key === "viewer") {
            errors.push(`${at}.props.viewer: not available in raw`);
        } else {
            checked[key] = value;
        }
    }
    return { ...checked, width: 1, height: 1, thumbhash: "" };
}

/** Every picture a valid `raw` tree names, as its prop path and `file`, in document order. */
export function genUiRawImages(
    root: unknown,
    at: string,
): { readonly path: string; readonly src: string }[] {
    const images: { path: string; src: string }[] = [];
    const visit = (element: RawElement, path: string) => {
        const here = `${path}<${element.type}>`;
        if (element.type === "image") {
            images.push({ path: `${here}.props.file`, src: element.props?.file as string });
        }
        element.children?.forEach((child, index) => {
            visit(child, `${here}.children[${String(index)}]`);
        });
        for (const [slot, elements] of Object.entries(element.slots ?? {})) {
            elements.forEach((child, index) => {
                visit(child, `${here}.slots.${slot}[${String(index)}]`);
            });
        }
    };
    visit(root as RawElement, `${at}.root`);
    return images;
}

/** A render element as `raw` nests it: its children and slots hold elements, not keys. */
export interface RawElement {
    readonly type: string;
    readonly props?: Readonly<Record<string, unknown>>;
    readonly children?: readonly RawElement[];
    readonly slots?: Readonly<Record<string, readonly RawElement[]>>;
}

const objectSchema = Type.Record(Type.String(), Type.Unknown());

function isRecord(value: unknown) {
    return Value.Check(objectSchema, value);
}
