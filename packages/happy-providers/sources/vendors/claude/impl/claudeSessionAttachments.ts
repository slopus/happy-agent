import { accessSync, constants, lstatSync, readFileSync, statSync } from "node:fs";
import { homedir, release, type as osType, version as osVersion } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";

import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

/**
 * The attachments Claude Code 2.1.321 records after the first prompt of a session.
 *
 * On its first prompt the CLI persists an environment snapshot, the model identity, the
 * session context, and the calendar date. It renders the session context, which holds the
 * account's email address or nothing, as a reminder at the start of the first user turn, and the
 * others into one system message placed directly after that turn. On resume it renders whatever the transcript already holds
 * in that same position and appends an update at the end only when the stored value differs from
 * what it computes now. A rebuilt session therefore reproduces the live request, and keeps its
 * prompt-cache prefix, only when its transcript carries attachments equal to the ones the CLI
 * would have written itself. This module computes those values the way the CLI does.
 */
export type ClaudeSessionAttachment =
    | {
          type: "environment";
          snapshot: {
              workingDirectory: string;
              isWorktree: boolean;
              isGitRepo: boolean;
              additionalWorkingDirectories: string[];
              platform: string;
              shell: string;
              osVersion: string;
          };
      }
    | {
          type: "model";
          identity: {
              modelId: string;
              marketingName: string | null;
              knowledgeCutoff: string | null;
          };
          text: string;
      }
    | { type: "session_context"; context: { userEmail?: string } }
    | { type: "date"; date: string };

/** Claude Code's own catalog entries for the models Rig serves, as the CLI renders them. */
const CLAUDE_MODEL_IDENTITIES: Readonly<
    Record<string, { displayName: string; knowledgeCutoff: string }>
> = {
    "claude-fable-5-2": {
        displayName: "Fable 5.2",
        knowledgeCutoff: "June 2026",
    },
    "claude-fable-5-1": {
        displayName: "Fable 5.1",
        knowledgeCutoff: "June 2026",
    },
    "claude-fable-5": {
        displayName: "Fable 5",
        knowledgeCutoff: "January 2026",
    },
    "claude-opus-5-5": {
        displayName: "Opus 5.5",
        knowledgeCutoff: "June 2026",
    },
    "claude-opus-5": { displayName: "Opus 5", knowledgeCutoff: "May 2026" },
    "claude-opus-4-8": {
        displayName: "Opus 4.8",
        knowledgeCutoff: "January 2026",
    },
    "claude-sonnet-5-5": {
        displayName: "Sonnet 5.5",
        knowledgeCutoff: "June 2026",
    },
    "claude-haiku-5-5": {
        displayName: "Haiku 5.5",
        knowledgeCutoff: "June 2026",
    },
    "claude-sonnet-5": {
        displayName: "Sonnet 5",
        knowledgeCutoff: "January 2026",
    },
};

export function claudeSessionAttachments(options: {
    cwd: string;
    /** The environment the CLI is started with, including the selected credential. */
    env: NodeJS.ProcessEnv;
    model: string;
    now?: Date;
}): ClaudeSessionAttachment[] {
    const git = detectGitRepository(options.cwd);
    const identity = claudeModelIdentity(options.model);
    return [
        {
            type: "environment",
            snapshot: {
                workingDirectory: options.cwd,
                isWorktree: git.isWorktree,
                isGitRepo: git.isGitRepo,
                additionalWorkingDirectories: [],
                platform: process.platform,
                shell: shellDescription(options.env),
                osVersion:
                    process.platform === "win32"
                        ? `${osVersion()} ${release()}`
                        : `${osType()} ${release()}`,
            },
        },
        { type: "model", identity, text: modelIdentityText(identity) },
        { type: "session_context", context: sessionContext(options.env) },
        { type: "date", date: calendarDate(options.now ?? new Date(), options.env) },
    ];
}

/**
 * Claude Code 2.1.321 names the model without its `[1m]` context suffix: the identity carries the
 * bare ID and the plain display name even when the session selected the million-token window.
 */
export function claudeModelIdentity(model: string): {
    modelId: string;
    marketingName: string | null;
    knowledgeCutoff: string | null;
} {
    // Claude Code 2.1.321 does not yet name Opus or Sonnet 5.6. It retains the suffix in its transcript.
    if (model === "claude-opus-5-6[1m]" || model === "claude-sonnet-5-6[1m]") {
        return { modelId: model, marketingName: null, knowledgeCutoff: null };
    }
    const base = model.replace(/\[1m\]$/i, "");
    const known = CLAUDE_MODEL_IDENTITIES[base];
    if (known === undefined) return { modelId: base, marketingName: null, knowledgeCutoff: null };
    return {
        modelId: base,
        marketingName: known.displayName,
        knowledgeCutoff: known.knowledgeCutoff,
    };
}

function modelIdentityText(identity: ReturnType<typeof claudeModelIdentity>): string {
    const named =
        identity.marketingName === null
            ? `You are powered by the model ${identity.modelId}.`
            : `You are powered by the model named ${identity.marketingName}. The exact model ID is ${identity.modelId}.`;
    return identity.knowledgeCutoff === null
        ? named
        : `${named} Assistant knowledge cutoff is ${identity.knowledgeCutoff}.`;
}

const claudeAccountSchema = Type.Object({
    oauthAccount: Type.Object({ emailAddress: Type.String({ minLength: 1 }) }),
});

/**
 * With an account login Claude Code tells the model the account's email address, read from its
 * global configuration file. An API key or auth token replaces the login and a Unix socket hides
 * it, so the CLI then says nothing even when the file names an account. The CLI has a second wording behind a feature gate;
 * `CLAUDE_SDK_PRIVACY_ENVIRONMENT` turns gates off, so a session always gets this one.
 */
function sessionContext(env: NodeJS.ProcessEnv): { userEmail?: string } {
    if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_UNIX_SOCKET) return {};
    const home = (process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir();
    let configuration: unknown;
    try {
        configuration = JSON.parse(
            readFileSync(join(env.CLAUDE_CONFIG_DIR || home, ".claude.json"), "utf8"),
        );
    } catch {
        return {};
    }
    if (!Value.Check(claudeAccountSchema, configuration)) return {};
    return {
        userEmail: `The user's email address is ${configuration.oauthAccount.emailAddress}. Use it only to identify the user, such as for authorship, attribution, or filtering their own work. Never send it to an unrelated service, such as in a request header, URL, or payload, unless the user explicitly asks. A site asking automated clients for contact details, such as an email in the User-Agent, is not a reason to use this address: use a generic client name or ask the user.`,
    };
}

/**
 * Claude Code names the shell it runs commands in, and adds the login shell when that is another
 * one, as in "zsh (login shell: fish)". Without a zsh or bash to run it names `SHELL` as it is, or
 * "unknown" for none.
 */
function shellDescription(env: NodeJS.ProcessEnv): string {
    if (process.platform === "win32") return "PowerShell";
    const commandShell = claudeCommandShell(env);
    if (commandShell === undefined) return env.SHELL || "unknown";
    const name = basename(commandShell);
    const loginName = basename(env.SHELL || commandShell);
    return loginName === name ? name : `${name} (login shell: ${loginName})`;
}

/**
 * Claude Code runs commands only in zsh or bash: the one `CLAUDE_CODE_SHELL` or `SHELL` names, or
 * else whichever is installed, zsh first unless `SHELL` is a bash.
 */
function claudeCommandShell(env: NodeJS.ProcessEnv): string | undefined {
    const directories = [
        ...(env.PATH ?? "").split(delimiter).filter(Boolean),
        "/bin",
        "/usr/bin",
        "/usr/local/bin",
        "/opt/homebrew/bin",
    ];
    const names = env.SHELL?.includes("bash") ? ["bash", "zsh"] : ["zsh", "bash"];
    return [
        ...[env.CLAUDE_CODE_SHELL, env.SHELL].filter(
            (shell) => shell !== undefined && /bash|zsh/.test(shell),
        ),
        ...names.flatMap((name) => directories.map((directory) => join(directory, name))),
    ].find((shell) => shell !== undefined && isExecutableFile(shell));
}

function isExecutableFile(path: string): boolean {
    try {
        accessSync(path, constants.X_OK);
        return statSync(path).isFile();
    } catch {
        return false;
    }
}

/**
 * The nearest ancestor holding a `.git` entry makes the directory a repository. A `.git` file
 * points at a git directory elsewhere, which is how Claude Code recognizes a worktree; a symlinked
 * `.git` counts as no repository at all, exactly as the CLI treats it.
 */
function detectGitRepository(cwd: string): { isGitRepo: boolean; isWorktree: boolean } {
    let directory = cwd;
    for (;;) {
        try {
            const entry = lstatSync(join(directory, ".git"));
            if (entry.isSymbolicLink()) return { isGitRepo: false, isWorktree: false };
            if (entry.isDirectory()) return { isGitRepo: true, isWorktree: false };
            if (entry.isFile()) return { isGitRepo: true, isWorktree: true };
        } catch {
            // No `.git` here; keep walking up.
        }
        const parent = dirname(directory);
        if (parent === directory) return { isGitRepo: false, isWorktree: false };
        directory = parent;
    }
}

/**
 * The local calendar date as the CLI computes it. Claude Code reads the date from its own clock,
 * which follows the `TZ` of the environment it is started with rather than this process's, and on
 * resume it appends "The date has changed" whenever the stored date differs. A `TZ` the runtime
 * cannot resolve, or an empty one, leaves the CLI on UTC; a leading colon is the POSIX spelling of
 * a zone file name. Without a `TZ` the CLI inherits the same system zone this process uses.
 */
function calendarDate(now: Date, env: NodeJS.ProcessEnv): string {
    const zone = env.TZ;
    if (zone === undefined) {
        const month = String(now.getMonth() + 1).padStart(2, "0");
        const day = String(now.getDate()).padStart(2, "0");
        return `${now.getFullYear()}-${month}-${day}`;
    }
    let format: Intl.DateTimeFormat;
    try {
        format = zonedDateFormat(zone.startsWith(":") ? zone.slice(1) : zone);
    } catch {
        format = zonedDateFormat("UTC");
    }
    const part = (type: "year" | "month" | "day") =>
        format.formatToParts(now).find((entry) => entry.type === type)?.value ?? "";
    return `${part("year")}-${part("month")}-${part("day")}`;
}

function zonedDateFormat(timeZone: string): Intl.DateTimeFormat {
    return new Intl.DateTimeFormat("en-US", {
        timeZone: timeZone === "" ? "UTC" : timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    });
}
