import type { PermissionMode } from "../impl/permissionModes.js";

/** How Happy classifies a mode, so its own UI can colour and order the choices. */
export type HappyPermissionModeKind = "default" | "read-only" | "safe-yolo" | "yolo";

/**
 * Happy Agent's permission modes as the phone offers them.
 *
 * The words are the ones a person reads on the mode picker, so they say what
 * the mode actually does rather than repeating its identifier.
 */
export const HAPPY_PERMISSION_MODES = [
    {
        code: "auto",
        description: "Uses the workspace sandbox and reviews actions that need full access.",
        kind: "safe-yolo",
        value: "Auto",
    },
    {
        code: "full_access",
        description: "Removes Happy Agent's filesystem, shell, and network restrictions.",
        kind: "yolo",
        value: "Full access",
    },
] as const satisfies readonly {
    code: PermissionMode;
    description: string;
    kind: HappyPermissionModeKind;
    value: string;
}[];
