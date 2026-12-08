import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createRootContext, withLifetime } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { SessionMessage } from "@/core/SessionContext.js";
import type { SessionEvent } from "@/core/SessionEvent.js";
import type { SessionServiceTier } from "@/core/SessionRunRequest.js";
import { AcpProvider } from "@/protocol/acp/AcpProvider.js";
import type { AcpSession } from "@/protocol/acp/AcpSession.js";
import { acpDiscoverModels } from "@/protocol/acp/acpDiscoverModels.js";
import { codexCliAgent } from "@/vendors/foreignAgents/codexCliAgent.js";

const SERVER = fileURLToPath(new URL("./fixtures/scriptedAppServer.mjs", import.meta.url));

/** `model/list` entries as Codex 0.171.0 reports them for a ChatGPT login. */
const MODELS = [
    codexModel("gpt-6.2-sol", "GPT-6.2 Sol", [
        { id: "priority", name: "Fast", description: "1.5x speed, increased usage" },
        { id: "ultrafast", name: "Ultrafast", description: "Uses credits" },
    ]),
    codexModel("gpt-6.2-astra", "GPT-6.2 Astra", [
        { id: "priority", name: "Fast", description: "1.5x speed, increased usage" },
    ]),
    codexModel("gpt-6-luna", "GPT-6 Luna", []),
];

function codexModel(
    model: string,
    displayName: string,
    serviceTiers: readonly { id: string; name: string; description: string }[],
) {
    return {
        id: model,
        model,
        displayName,
        description: displayName,
        hidden: false,
        supportedReasoningEfforts: [
            { reasoningEffort: "medium", description: "" },
            { reasoningEffort: "high", description: "" },
        ],
        defaultReasoningEffort: "high",
        additionalSpeedTiers: serviceTiers.map((tier) => tier.id),
        serviceTiers,
        defaultServiceTier: null,
        isDefault: model === "gpt-6.2-sol",
    };
}

function start(directory: string, env: Record<string, string> = {}) {
    const log = join(directory, "turns.jsonl");
    return {
        log,
        connect: codexCliAgent.connect({
            command: process.execPath,
            args: [SERVER],
            env: { SCRIPTED_CODEX_MODELS: JSON.stringify(MODELS), SCRIPTED_CODEX_LOG: log, ...env },
        }),
    };
}

const sessions: AcpSession[] = [];
const directories: string[] = [];
afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(sessions.splice(0).map((session) => session.destroy()));
    for (const directory of directories.splice(0))
        rmSync(directory, { recursive: true, force: true });
});

/** A folder for one scenario, removed after it with the Codex processes that used it. */
function scratchDirectory(): string {
    const directory = mkdtempSync(join(tmpdir(), "codex-cli-tiers-"));
    directories.push(directory);
    return directory;
}

describe("Codex CLI speed", () => {
    it("offers Fast on exactly the models Codex reports it for", async () => {
        const directory = scratchDirectory();
        const values = await acpDiscoverModels(start(directory).connect, directory);
        const models = codexCliAgent.modelsFromSelector(values);
        expect(models.map((model) => [model.id, model.serviceTiers])).toEqual([
            ["codex-cli/gpt-6.2-sol", ["priority"]],
            ["codex-cli/gpt-6.2-astra", ["priority"]],
            ["codex-cli/gpt-6-luna", undefined],
        ]);
    }, 30_000);

    it("runs a Fast turn at priority, a Regular turn at Codex's own tier, and refuses Fast where Codex has none", async () => {
        const directory = scratchDirectory();
        const { log, connect } = start(directory);
        const provider = new AcpProvider({
            connect,
            stateDirectory: join(directory, "state"),
            environment: () => ({ cwd: directory, permissionMode: "auto" }),
            profile: codexCliAgent.profile,
        });
        const session = await provider.session("agent-1", { instructions: "Be Happy.", tools: [] });
        sessions.push(session);
        const messages: SessionMessage[] = [];
        const run = async (model: string, serviceTier?: SessionServiceTier) => {
            messages.push({ role: "user", content: [{ type: "text", text: "hello" }] });
            const events: SessionEvent[] = [];
            const ctx = withLifetime(
                createRootContext().named("codex-cli-tiers-test"),
                new AbortController().signal,
            );
            for await (const event of session.run(ctx, {
                context: { instructions: "Be Happy.", messages },
                model,
                effort: "high",
                ...(serviceTier === undefined ? {} : { serviceTier }),
            })) {
                events.push(event);
                if (event.type === "done") break;
            }
            return events.find((event) => event.type === "done");
        };
        const turns = () =>
            existsSync(log)
                ? readFileSync(log, "utf8")
                      .trim()
                      .split("\n")
                      .map((line) => JSON.parse(line) as Record<string, unknown>)
                : [];

        expect(await run("codex-cli/gpt-6.2-sol", "priority")).toMatchObject({ state: "normal" });
        expect(await run("codex-cli/gpt-6.2-sol")).toMatchObject({ state: "normal" });
        expect(await run("codex-cli/gpt-6-luna", "priority")).toMatchObject({ state: "error" });
        expect(await run("codex-cli/gpt-6.2-sol", "ultrafast")).toMatchObject({ state: "error" });

        expect(
            turns().map((turn) => [turn["model"], turn["effort"], turn["serviceTierForTurn"]]),
        ).toEqual([
            ["gpt-6.2-sol", "high", "priority"],
            ["gpt-6.2-sol", "high", undefined],
        ]);
    }, 30_000);

    it("runs an explicit Standard turn at Codex's default speed on any model, and Auto at the thread's own", async () => {
        const directory = scratchDirectory();
        const { log, connect } = start(directory);
        const provider = new AcpProvider({
            connect,
            stateDirectory: join(directory, "state"),
            environment: () => ({ cwd: directory, permissionMode: "auto" }),
            profile: codexCliAgent.profile,
        });
        const session = await provider.session("agent-1", { instructions: "Be Happy.", tools: [] });
        sessions.push(session);
        const messages: SessionMessage[] = [];
        const ctx = withLifetime(
            createRootContext().named("codex-cli-tiers-test"),
            new AbortController().signal,
        );
        const run = async (model: string, serviceTier?: SessionServiceTier) => {
            messages.push({ role: "user", content: [{ type: "text", text: "hello" }] });
            for await (const event of session.run(ctx, {
                context: { instructions: "Be Happy.", messages },
                model,
                ...(serviceTier === undefined ? {} : { serviceTier }),
            })) {
                if (event.type === "done") {
                    messages.push({
                        role: "assistant",
                        content: [{ type: "text", text: "partial" }],
                    });
                    return event;
                }
            }
            return undefined;
        };

        expect(await run("codex-cli/gpt-6.2-sol", "priority")).toMatchObject({ state: "normal" });
        expect(await run("codex-cli/gpt-6.2-sol", "default")).toMatchObject({ state: "normal" });
        expect(await run("codex-cli/gpt-6-luna", "default")).toMatchObject({ state: "normal" });
        expect(await run("codex-cli/gpt-6-luna")).toMatchObject({ state: "normal" });

        expect(
            readFileSync(log, "utf8")
                .trim()
                .split("\n")
                .map((line) => {
                    const turn = JSON.parse(line) as Record<string, unknown>;
                    return [turn["model"], turn["serviceTierForTurn"]];
                }),
        ).toEqual([
            ["gpt-6.2-sol", "priority"],
            ["gpt-6.2-sol", "default"],
            ["gpt-6-luna", "default"],
            ["gpt-6-luna", undefined],
        ]);
    }, 30_000);

    it("asks for no speed at all from a Codex whose model list does not know speeds", async () => {
        const directory = scratchDirectory();
        // An older Codex: its model/list carries no `serviceTiers` field.
        const older = MODELS.map(
            ({ serviceTiers: _tiers, additionalSpeedTiers: _speeds, ...model }) => model,
        );
        const { log, connect } = start(directory, { SCRIPTED_CODEX_MODELS: JSON.stringify(older) });
        const provider = new AcpProvider({
            connect,
            stateDirectory: join(directory, "state"),
            environment: () => ({ cwd: directory, permissionMode: "auto" }),
            profile: codexCliAgent.profile,
        });
        const session = await provider.session("agent-1", { instructions: "Be Happy.", tools: [] });
        sessions.push(session);
        const messages: SessionMessage[] = [];
        const ctx = withLifetime(
            createRootContext().named("codex-cli-tiers-test"),
            new AbortController().signal,
        );
        const run = async (serviceTier?: SessionServiceTier) => {
            messages.push({ role: "user", content: [{ type: "text", text: "hello" }] });
            for await (const event of session.run(ctx, {
                context: { instructions: "Be Happy.", messages },
                model: "codex-cli/gpt-6.2-sol",
                ...(serviceTier === undefined ? {} : { serviceTier }),
            })) {
                if (event.type === "done") {
                    if (event.state === "normal") {
                        messages.push({
                            role: "assistant",
                            content: [{ type: "text", text: "partial" }],
                        });
                    } else messages.pop();
                    return event;
                }
            }
            return undefined;
        };

        expect(await run("default")).toMatchObject({ state: "error" });
        expect(await run("priority")).toMatchObject({ state: "error" });
        expect(await run()).toMatchObject({ state: "normal" });
        expect(
            readFileSync(log, "utf8")
                .trim()
                .split("\n")
                .map((line) => {
                    const turn = JSON.parse(line) as Record<string, unknown>;
                    return [turn["model"], turn["serviceTierForTurn"]];
                }),
        ).toEqual([["gpt-6.2-sol", undefined]]);
    }, 30_000);

    it("says why a chosen speed was refused without blaming the account or naming Regular", async () => {
        const refusal = async (models: readonly object[], model: string, serviceTier: string) => {
            const directory = scratchDirectory();
            const { connect } = start(directory, { SCRIPTED_CODEX_MODELS: JSON.stringify(models) });
            const provider = new AcpProvider({
                connect,
                stateDirectory: join(directory, "state"),
                environment: () => ({ cwd: directory, permissionMode: "auto" }),
                profile: codexCliAgent.profile,
            });
            const session = await provider.session("agent-1", {
                instructions: "Be Happy.",
                tools: [],
            });
            sessions.push(session);
            const ctx = withLifetime(
                createRootContext().named("codex-cli-tiers-test"),
                new AbortController().signal,
            );
            for await (const event of session.run(ctx, {
                context: {
                    instructions: "Be Happy.",
                    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
                },
                model,
                serviceTier,
            })) {
                if (event.type === "done")
                    return event.state === "error" ? event.message : undefined;
            }
            return undefined;
        };
        const older = MODELS.map(
            ({ serviceTiers: _tiers, additionalSpeedTiers: _speeds, ...model }) => model,
        );

        const unreported = await refusal(older, "codex-cli/gpt-6.2-sol", "default");
        expect(unreported).toContain(
            "This Codex doesn't report speeds for this model. Send without a chosen speed to run at Codex's own speed.",
        );
        const lacking = await refusal(MODELS, "codex-cli/gpt-6-luna", "priority");
        expect(lacking).toContain(
            "Codex doesn't offer this speed for this model. Choose another speed, or none to run at Codex's own speed.",
        );
        const notRouted = await refusal(MODELS, "codex-cli/gpt-6.2-sol", "ultrafast");
        expect(notRouted).toContain("Happy doesn't offer this speed through Codex CLI.");
        for (const message of [unreported, lacking, notRouted]) {
            expect(message).not.toMatch(/account|Regular/u);
        }
    }, 30_000);

    it("says a speed waits for Codex's model list when the list could not be read", async () => {
        const directory = scratchDirectory();
        const { connect } = start(directory, { SCRIPTED_CODEX_MODELS_FAIL_FIRST: "1" });
        const provider = new AcpProvider({
            connect,
            stateDirectory: join(directory, "state"),
            environment: () => ({ cwd: directory, permissionMode: "auto" }),
            profile: codexCliAgent.profile,
        });
        const session = await provider.session("agent-1", { instructions: "Be Happy.", tools: [] });
        sessions.push(session);
        const ctx = withLifetime(
            createRootContext().named("codex-cli-tiers-test"),
            new AbortController().signal,
        );
        let done: SessionEvent | undefined;
        for await (const event of session.run(ctx, {
            context: {
                instructions: "Be Happy.",
                messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
            },
            model: "codex-cli/gpt-6.2-sol",
            serviceTier: "priority",
        })) {
            if (event.type === "done") {
                done = event;
                break;
            }
        }
        expect(done).toMatchObject({ state: "error" });
        expect(done?.type === "done" && done.state === "error" ? done.message : "").toContain(
            "Couldn't read Codex's model list. Try again in a minute, or send without a chosen speed.",
        );
    }, 30_000);

    it("asks Codex for its models again a minute after a failed answer, also in a resumed session", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const directory = scratchDirectory();
        const stateDirectory = join(directory, "state");
        const messages: SessionMessage[] = [];
        const ctx = withLifetime(
            createRootContext().named("codex-cli-tiers-test"),
            new AbortController().signal,
        );
        const open = async (env: Record<string, string>) => {
            const { log, connect } = start(directory, env);
            const provider = new AcpProvider({
                connect,
                stateDirectory,
                environment: () => ({ cwd: directory, permissionMode: "auto" }),
                profile: codexCliAgent.profile,
            });
            const session = await provider.session("agent-1", {
                instructions: "Be Happy.",
                tools: [],
            });
            sessions.push(session);
            return { log, session };
        };
        const run = async (session: AcpSession) => {
            messages.push({ role: "user", content: [{ type: "text", text: "hello" }] });
            for await (const event of session.run(ctx, {
                context: { instructions: "Be Happy.", messages },
                model: "codex-cli/gpt-6.2-sol",
                serviceTier: "priority",
            })) {
                if (event.type === "done") {
                    if (event.state === "normal") {
                        messages.push({
                            role: "assistant",
                            content: [{ type: "text", text: "partial" }],
                        });
                    } else messages.pop();
                    return event;
                }
            }
            return undefined;
        };
        const tiers = (log: string) =>
            readFileSync(log, "utf8")
                .trim()
                .split("\n")
                .map((line) => (JSON.parse(line) as Record<string, unknown>)["serviceTierForTurn"]);

        const first = await open({});
        expect(await run(first.session)).toMatchObject({ state: "normal" });
        await first.session.destroy();

        // A new Codex process resumes the thread, and its first model/list is refused.
        const resumed = await open({ SCRIPTED_CODEX_MODELS_FAIL_FIRST: "1" });
        expect(await run(resumed.session)).toMatchObject({ state: "error" });
        expect(await run(resumed.session)).toMatchObject({ state: "error" });
        vi.setSystemTime(Date.now() + 61_000);
        expect(await run(resumed.session)).toMatchObject({ state: "normal" });
        expect(tiers(resumed.log)).toEqual(["priority", "priority"]);
    }, 30_000);
});
