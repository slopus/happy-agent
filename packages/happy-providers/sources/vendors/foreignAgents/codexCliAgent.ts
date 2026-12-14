import {
    foreignAgentLaunch,
    foreignAgentModelName,
    foreignModelsWithEfforts,
    type ForeignAgent,
    type ForeignAgentModel,
} from "@/vendors/foreignAgents/ForeignAgent.js";
import { codexAppServerConnect } from "@/vendors/codexAppServer/codexAppServerConnect.js";
import { codexAppServerLaunch } from "@/vendors/codexAppServer/resolveCodexExecutable.js";
import { getCodexModelProperties } from "@/vendors/codex/impl/getCodexModelProperties.js";

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
/**
 * The speeds Happy offers through Codex, on the models Codex reports them for. Ultrafast is left
 * out: it bills credits and needs a new thread, neither of which this route tells the person.
 */
const SERVICE_TIERS = ["priority"] as const;
/**
 * The speeds a turn may ask Codex for: explicit Standard (`default`), so a thread configured for a
 * faster speed runs at the standard one when the person chose it, and the offered speeds.
 */
const TURN_TIERS: readonly string[] = ["default", ...SERVICE_TIERS];
const SPEED_NOT_TAKEN =
    "Codex didn't take the chosen speed for this model. Send without a chosen speed to run at Codex's own speed.";
const SPEED_NOT_OFFERED = "Happy doesn't offer this speed through Codex CLI.";

function efforts(name: string) {
    return name === "gpt-6.3-astra" ? ([...EFFORTS, "persistent"] as const) : EFFORTS;
}

const models: readonly ForeignAgentModel[] = [
    model("gpt-6.2-sol", "Codex · GPT-6.2 Sol", "high"),
    model("gpt-6.3-astra", "Codex · GPT-6.3 Astra", "high"),
    model("gpt-6.2-astra", "Codex · GPT-6.2 Astra", "high"),
    model("gpt-6.1-sol", "Codex · GPT-6.1 Sol", "high"),
    model("gpt-6.1-terra", "Codex · GPT-6.1 Terra", "low"),
    model("gpt-6-sol", "Codex · GPT-6 Sol", "high"),
    model("gpt-6-luna", "Codex · GPT-6 Luna", "medium"),
];

/**
 * Unmodified Codex through `codex app-server`, the typed API the Codex apps use: Codex's own
 * prompt, tools, sandbox and subagents, with Happy's tools bridged over MCP, real mid-turn
 * steering, and the models the signed-in account serves. It runs the pinned release installed with
 * Happy, else an installed `codex`; a configured `command` replaces both, and its `args` must start
 * the app-server.
 */
export const codexCliAgent: ForeignAgent = {
    type: "codex-cli",
    modelPrefix: "codex-cli",
    label: "Codex CLI",
    connect: (start) =>
        codexAppServerConnect(
            start.command === undefined
                ? codexAppServerLaunch(start.env)
                : foreignAgentLaunch(start, undefined),
            start.onAccountUsage,
        ),
    models,
    modelsFromSelector: (values) =>
        foreignModelsWithEfforts(
            "codex-cli",
            values,
            (value, name) => ({
                name: `Codex · ${name}`,
                contextWindow: getCodexModelProperties(value)?.contextWindow ?? 272_000,
            }),
            SERVICE_TIERS,
        ),
    profile: {
        modelOptions: (selected, effort, serviceTier) => {
            const name = foreignAgentModelName("codex-cli", selected);
            if (name === undefined) return [];
            if (serviceTier !== undefined && !TURN_TIERS.includes(serviceTier)) {
                throw new Error(SPEED_NOT_OFFERED);
            }
            return [
                { configId: "model", value: name },
                ...(effort === undefined || !efforts(name).some((level) => level === effort)
                    ? []
                    : [{ configId: "reasoning_effort", value: effort }]),
                // A chosen speed runs only when Codex takes it. Auto chooses none, so the thread's
                // own speed applies, as Codex would run it.
                serviceTier === undefined
                    ? { configId: "service_tier", value: "thread" }
                    : {
                          configId: "service_tier",
                          value: serviceTier,
                          required: SPEED_NOT_TAKEN,
                      },
            ];
        },
        // Codex's sandbox and who decides what it would block: the person in Workspace write,
        // Codex's own reviewer in Auto.
        permissionOptions: (mode) => [
            {
                configId: "mode",
                value:
                    mode === "read_only"
                        ? "read-only"
                        : mode === "full_access"
                          ? "danger-full-access"
                          : mode === "auto"
                            ? "auto"
                            : "workspace-write",
            },
        ],
    },
    credentialEnvironment: (credentials) => ({
        ...(credentials.apiKey === undefined ? {} : { OPENAI_API_KEY: credentials.apiKey }),
        ...(credentials.configDir === undefined ? {} : { CODEX_HOME: credentials.configDir }),
    }),
};

function model(
    name: string,
    label: string,
    defaultEffort: ForeignAgentModel["defaultEffort"],
): ForeignAgentModel {
    return {
        id: `codex-cli/${name}`,
        name: label,
        effortLevels: efforts(name),
        defaultEffort,
        contextWindow: getCodexModelProperties(name)?.contextWindow ?? 272_000,
    };
}
