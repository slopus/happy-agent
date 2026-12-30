import type { HappyAgentRuntimeModules } from "@slopus/happy-agent-modules";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { Context } from "@steve.kite/stdlib";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";

import { outdatedLinuxDesktop } from "./outdatedLinuxDesktop.js";

export const LINUX_UPDATE_NOTICE_NAME = "Notice from Happy Team";
export const LINUX_UPDATE_NOTICE_TEXT = `This version of Happy doesn't check for updates automatically, so you'll need to download the latest version manually. After that, you'll get update notifications in the bottom-left status bar whenever a new version is available. Sorry for the inconvenience.

[Download the latest version](https://link.happy.engineering/download)`;

const recordSchema = Type.Object({
    taskId: Type.String({ pattern: "^[a-z][a-z0-9]{23}$" }),
    delivered: Type.Boolean(),
});

export interface LinuxUpdateNoticeOptions {
    readonly agentHome: string;
    readonly context: (name: string) => Context;
    readonly modules: Pick<HappyAgentRuntimeModules, "history" | "tasks">;
    readonly platform?: NodeJS.Platform;
}

/**
 * Tells a person whose Happy for Linux cannot update itself to download the current one, in a
 * task that says only that. Nothing here runs a model: the task is named, so nothing names it, and
 * its one message is stored in a run that is already finished.
 *
 * Returns what to call after each request is answered. It acts on the first authenticated one from
 * such an app and at most once per installation, whatever the person then does with the task.
 */
export function createLinuxUpdateNotice(
    options: LinuxUpdateNoticeOptions,
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
    let started = (options.platform ?? process.platform) !== "linux";
    return async (request, response) => {
        if (started || !authenticated(request, response)) return;
        if (!outdatedLinuxDesktop(request.headers["user-agent"])) return;
        started = true;
        const ctx = options.context("linux-update-notice");
        try {
            await deliver(ctx, options);
        } catch (error) {
            // The record keeps the task's identity, so the next start finishes what this one did not.
            ctx.log.warn("The Linux update notice could not be created.", {}, error);
        }
    };
}

/** Every route but this one answers success only to a request that carried a valid credential. */
function authenticated(request: IncomingMessage, response: ServerResponse): boolean {
    return (
        response.statusCode === 200 &&
        request.headers.authorization !== undefined &&
        !(request.url ?? "").startsWith("/v0/authentication")
    );
}

async function deliver(ctx: Context, options: LinuxUpdateNoticeOptions): Promise<void> {
    const path = join(options.agentHome, "linux-update-notice.json");
    const stored = await readRecord(path);
    if (stored?.delivered === true) return;
    const taskId = stored?.taskId ?? `n${randomBytes(12).toString("hex").slice(1)}`;
    // The identity is kept before the task exists, so an interruption never makes a second one.
    if (stored === undefined) await writeRecord(path, { taskId, delivered: false });
    await ctx.inTx(async (txCtx) => {
        const { task, created } = await options.modules.tasks.createWithResult(txCtx, {
            id: taskId,
            name: LINUX_UPDATE_NOTICE_NAME,
        });
        if (!created) return;
        await options.modules.history.recordStandalone(
            txCtx,
            task.agentId,
            {
                role: "assistant",
                recordId: randomUUID(),
                blocks: [{ type: "text", text: LINUX_UPDATE_NOTICE_TEXT }],
            },
            randomUUID(),
        );
    });
    await writeRecord(path, { taskId, delivered: true });
}

async function readRecord(path: string) {
    let content: string;
    try {
        content = await readFile(path, "utf8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
    }
    const value: unknown = JSON.parse(content);
    if (!Value.Check(recordSchema, value)) {
        throw new Error("The Linux update notice's record is unreadable.");
    }
    return value;
}

async function writeRecord(
    path: string,
    record: { readonly taskId: string; readonly delivered: boolean },
): Promise<void> {
    await mkdir(dirname(path), { mode: 0o700, recursive: true });
    const partial = `${path}.partial`;
    await writeFile(partial, JSON.stringify(record), { mode: 0o600 });
    await rename(partial, path);
}
