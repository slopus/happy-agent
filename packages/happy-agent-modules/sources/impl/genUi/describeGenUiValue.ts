import type { TSchema } from "@sinclair/typebox";
import { Value, ValueErrorType } from "@sinclair/typebox/value";

/** What is wrong with `value` against `schema`, one line per place, under `prefix`. */
export function describeGenUiValue(schema: TSchema, value: unknown, prefix: string): string[] {
    const lines: string[] = [];
    const seen = new Set<string>();
    for (const error of Value.Errors(schema, value)) {
        const path = joinPath(prefix, error.path);
        if (seen.has(path)) continue;
        seen.add(path);
        if (error.type === ValueErrorType.Union) {
            const variant = matchingVariant(error.schema, error.value);
            if (variant !== undefined) {
                lines.push(...describeGenUiValue(variant, error.value, path));
                continue;
            }
        }
        lines.push(`${path || "document"}: ${reason(error.type, error.schema, error.value)}`);
    }
    return lines;
}

/**
 * The one variant of a union a value was evidently meant to be, so its errors can be told
 * precisely: the only object variant for an object, or the one whose `type` it names.
 */
function matchingVariant(schema: TSchema, value: unknown): TSchema | undefined {
    const variants = (schema.anyOf as TSchema[] | undefined) ?? [];
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const objects = variants.filter((variant) => variant.type === "object");
    if (objects.length === 1) return objects[0];
    const named = (value as { type?: unknown }).type;
    const matches = objects.filter(
        (variant) =>
            (variant.properties as Record<string, TSchema> | undefined)?.type?.const === named,
    );
    return matches.length === 1 ? matches[0] : undefined;
}

function reason(type: ValueErrorType, schema: TSchema, value: unknown): string {
    switch (type) {
        case ValueErrorType.ObjectRequiredProperty:
            return "required";
        case ValueErrorType.ObjectAdditionalProperties:
            return "unknown property";
        case ValueErrorType.ObjectMaxProperties:
            return `at most ${String(schema.maxProperties)} elements`;
        case ValueErrorType.Object:
            return "expected object";
        case ValueErrorType.Array:
            return "expected array";
        case ValueErrorType.ArrayMinItems:
        case ValueErrorType.ArrayMaxItems:
            return `${String((value as unknown[]).length)} items, allowed ${String(schema.minItems ?? 0)}..${schema.maxItems === undefined ? "any" : String(schema.maxItems)}`;
        case ValueErrorType.String:
            return "expected string";
        case ValueErrorType.Number:
            return "expected number";
        case ValueErrorType.Boolean:
            return "expected boolean";
        case ValueErrorType.Literal:
            return `expected ${JSON.stringify(schema.const)}`;
        case ValueErrorType.Union: {
            const variants = (schema.anyOf as TSchema[] | undefined) ?? [];
            if (variants.length > 0 && variants.every((variant) => "const" in variant)) {
                return `${JSON.stringify(value)} is not one of ${variants.map((variant) => String(variant.const)).join(", ")}`;
            }
            return "matches none of the allowed shapes";
        }
        default:
            return "invalid value";
    }
}

/** `badge.tone` and `items[0].title` from a JSON pointer such as `/badge/tone`, `/items/0/title`. */
function joinPath(prefix: string, pointer: string): string {
    let path = prefix;
    for (const raw of pointer.split("/").slice(1)) {
        const segment = raw.replaceAll("~1", "/").replaceAll("~0", "~");
        if (/^\d+$/.test(segment)) path += `[${segment}]`;
        else path += path === "" ? segment : `.${segment}`;
    }
    return path;
}
