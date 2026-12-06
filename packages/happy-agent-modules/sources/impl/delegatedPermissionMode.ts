import { Type } from "@sinclair/typebox";

import {
    normalizePermissionMode,
    type AcceptedPermissionMode,
    type PermissionMode,
} from "./permissionModes.js";

/**
 * How much of the machine an agent may hand on to an agent it starts.
 *
 * An agent that creates another, or speaks first to a conversation that has never run, decides
 * what that conversation may touch. Without a bound, delegation is a way out of the mode a person
 * chose: an Auto agent could create a Full access collaborator and have it do what review would
 * refuse. So an agent-created agent runs in its creator's own mode. `full_mode` asks for Full
 * access, which only a creator already in Full access may do; the request is refused rather than
 * quietly adjusted, so the model learns it cannot have it.
 *
 * The creator's mode is its persistent one. An Auto review may lend one action Full access, and
 * that loan belongs to the reviewed action alone, so callers read the mode from the agent's
 * module scope rather than from the context a tool happens to be executing on. A creator still
 * holding a removed mode creates in Auto.
 */

/** The flags a model may set on an agent it creates. */
export const delegatedPermissionFlagSchemas = {
    full_mode: Type.Optional(
        Type.Boolean({
            description:
                "Run the new agent in Full access. Allowed only while you are in Full access yourself. Omit it to use your own current permission mode.",
        }),
    ),
};

/** What a creation request says about the new agent's permission mode. */
export interface DelegatedPermissionFlags {
    readonly full_mode?: boolean | undefined;
}

/** The narrower of two modes, either of which may be a removed one that runs as Auto. */
export function narrowerPermissionMode(
    first: AcceptedPermissionMode,
    second: AcceptedPermissionMode,
): PermissionMode {
    return normalizePermissionMode(first) === "full_access" &&
        normalizePermissionMode(second) === "full_access"
        ? "full_access"
        : "auto";
}

/**
 * The mode an agent-created agent runs in: Full access when asked by a creator in Full access, and
 * otherwise its creator's own. Asking for Full access from Auto throws before anything is created.
 */
export function delegatedPermissionMode(
    creatorMode: AcceptedPermissionMode,
    flags: DelegatedPermissionFlags,
): PermissionMode {
    const mode = normalizePermissionMode(creatorMode);
    if (flags.full_mode === true && mode !== "full_access") {
        throw new Error(
            "full_mode is allowed only while you are in Full access yourself, and you are in Auto. Omit it to give the new agent your own permission mode.",
        );
    }
    return mode;
}
