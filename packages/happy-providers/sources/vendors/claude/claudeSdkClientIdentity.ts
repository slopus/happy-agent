export const CLAUDE_CODE_CLIENT_ENTRYPOINT = "happy";
export const CLAUDE_AGENT_SDK_CLIENT_APP = "happy";

/**
 * Environment variables that identify Happy on Claude Code and Claude Agent SDK requests.
 */
export const CLAUDE_SDK_CLIENT_IDENTITY_ENVIRONMENT = {
    CLAUDE_AGENT_SDK_CLIENT_APP,
    CLAUDE_CODE_ENTRYPOINT: CLAUDE_CODE_CLIENT_ENTRYPOINT,
} as const satisfies NodeJS.ProcessEnv;

/**
 * Resolves `CLAUDE_AGENT_SDK_CLIENT_APP` for a Claude Code child. Preserves an explicit
 * caller-supplied value (such as `happy/<version>`), while ignoring an unrelated value inherited
 * from the host `process.env`.
 */
export function resolveClaudeSdkClientApp(env: NodeJS.ProcessEnv): string {
    const value = env.CLAUDE_AGENT_SDK_CLIENT_APP?.trim();
    if (
        value !== undefined &&
        value.length > 0 &&
        (value === CLAUDE_AGENT_SDK_CLIENT_APP ||
            value.startsWith(`${CLAUDE_AGENT_SDK_CLIENT_APP}/`) ||
            env.CLAUDE_AGENT_SDK_CLIENT_APP !== process.env.CLAUDE_AGENT_SDK_CLIENT_APP)
    ) {
        return value;
    }
    return CLAUDE_AGENT_SDK_CLIENT_APP;
}
