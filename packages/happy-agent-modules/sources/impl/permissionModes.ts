import { Type, type Static } from "@sinclair/typebox";
import { messageModeSchema } from "@slopus/happy-agent-client";

/**
 * The permission modes a person or an agent can choose: Auto, the default, or Full access.
 *
 * Read only and Workspace write were removed. Agent Base still knows them, and the private
 * permission reviewer runs in Read only as its own inspection posture, but nothing a person or a
 * model chooses, and nothing the daemon returns, names them any more.
 */
export const permissionModeSchema = Type.Union([Type.Literal("auto"), Type.Literal("full_access")]);

/** The TypeScript type inferred from {@link permissionModeSchema}. */
export type PermissionMode = Static<typeof permissionModeSchema>;

/**
 * What a request or a stored record may still carry: the two modes, or the removed Read only and
 * Workspace write that an older client sent or an earlier version stored. Read it through
 * {@link normalizePermissionMode}.
 */
export const acceptedPermissionModeSchema = Type.Union([
    Type.Literal("read_only"),
    Type.Literal("workspace_write"),
    Type.Literal("auto"),
    Type.Literal("full_access"),
]);

/** The TypeScript type inferred from {@link acceptedPermissionModeSchema}. */
export type AcceptedPermissionMode = Static<typeof acceptedPermissionModeSchema>;

/** The mode a possibly removed one runs as: Read only and Workspace write both run as Auto. */
export function normalizePermissionMode(mode: AcceptedPermissionMode): PermissionMode {
    return mode === "full_access" ? "full_access" : "auto";
}

/**
 * A message mode — a message's, a draft's, an agent's last or initial — as a request or a stored
 * record may carry it, its permission mode possibly a removed one.
 */
export const acceptedMessageModeSchema = Type.Object({
    ...messageModeSchema.properties,
    permissionMode: acceptedPermissionModeSchema,
});

/** A mode with a removed permission mode read as Auto. */
export function withNormalizedPermissionMode<
    Mode extends { readonly permissionMode: AcceptedPermissionMode },
>(mode: Mode): Omit<Mode, "permissionMode"> & { permissionMode: PermissionMode } {
    return { ...mode, permissionMode: normalizePermissionMode(mode.permissionMode) };
}
