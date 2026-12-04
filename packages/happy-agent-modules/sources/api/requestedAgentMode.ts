import type { MessageMode } from "@slopus/happy-agent-client";

import { normalizePermissionMode } from "../impl/permissionModes.js";

/**
 * Project a validated composer input before any module can persist or execute it. A removed
 * permission mode from an older client runs as Auto.
 */
export function requestedAgentMode(
    mode: MessageMode,
): Omit<MessageMode, "account" | "providerType"> {
    return {
        providerId: mode.providerId,
        modelId: mode.modelId,
        effort: mode.effort,
        serviceTier: mode.serviceTier,
        permissionMode: normalizePermissionMode(mode.permissionMode),
    };
}
