import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";

import {
    messageModeSchema,
    normalizePermissionMode,
    permissionModeChoiceSchema,
} from "../sources/protocol/common.js";

const mode = {
    effort: "medium",
    modelId: "openai/gpt-5.6-sol",
    providerId: "codex",
    serviceTier: null,
};

describe("permission modes", () => {
    it("offers only Auto and Full access", () => {
        expect(Value.Check(permissionModeChoiceSchema, "auto")).toBe(true);
        expect(Value.Check(permissionModeChoiceSchema, "full_access")).toBe(true);
        expect(Value.Check(permissionModeChoiceSchema, "read_only")).toBe(false);
        expect(Value.Check(permissionModeChoiceSchema, "workspace_write")).toBe(false);
    });

    it.each(["read_only", "workspace_write"])(
        "still reads a stored message that ran in the removed %s",
        (permissionMode) => {
            expect(Value.Check(messageModeSchema, { ...mode, permissionMode })).toBe(true);
        },
    );

    it("reads the removed modes as Auto", () => {
        expect(normalizePermissionMode("read_only")).toBe("auto");
        expect(normalizePermissionMode("workspace_write")).toBe("auto");
    });

    it("keeps the two current modes", () => {
        expect(normalizePermissionMode("auto")).toBe("auto");
        expect(normalizePermissionMode("full_access")).toBe("full_access");
    });

    it("reads a missing or unknown mode as Auto", () => {
        expect(normalizePermissionMode(undefined)).toBe("auto");
        expect(normalizePermissionMode("everything")).toBe("auto");
    });
});
