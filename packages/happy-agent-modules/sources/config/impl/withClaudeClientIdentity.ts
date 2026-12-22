/**
 * The entrypoint and client-app identifiers Happy reports on Claude Code and Claude Agent SDK
 * requests.
 */
export const HAPPY_CLAUDE_CODE_ENTRYPOINT = "happy";
export const HAPPY_CLAUDE_SDK_CLIENT_APP = "happy";

/**
 * Formats the `CLAUDE_AGENT_SDK_CLIENT_APP` identifier for Happy, appending the running build's
 * version when available.
 */
export function happyClaudeClientApp(version?: string): string {
    const trimmed = version?.trim();
    return trimmed !== undefined && trimmed.length > 0
        ? `${HAPPY_CLAUDE_SDK_CLIENT_APP}/${trimmed}`
        : HAPPY_CLAUDE_SDK_CLIENT_APP;
}

/**
 * The Claude Code client-identity variables Happy attaches to Claude Agent SDK and Claude Code
 * child processes.
 */
export function claudeClientIdentityEnvironment(version?: string): NodeJS.ProcessEnv {
    return {
        CLAUDE_AGENT_SDK_CLIENT_APP: happyClaudeClientApp(version),
        CLAUDE_CODE_ENTRYPOINT: HAPPY_CLAUDE_CODE_ENTRYPOINT,
    };
}

/**
 * Returns a copy of `env` with Happy's Claude Code entrypoint and client-app identifiers set,
 * replacing any values inherited from the host environment.
 */
export function withClaudeClientIdentity(
    env: NodeJS.ProcessEnv,
    version?: string,
): NodeJS.ProcessEnv {
    return {
        ...env,
        ...claudeClientIdentityEnvironment(version),
    };
}
