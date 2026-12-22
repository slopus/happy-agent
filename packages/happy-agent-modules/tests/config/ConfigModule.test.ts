import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GrokProvider, GrokSessionCredential } from "@slopus/happy-providers";
import { AgentProviders, type AgentModel } from "@slopus/happy-agent-base";
import { createRootContext } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
    ConfigModule,
    loadHappyAgentConfiguration,
    parseHappyAgentConfigToml,
} from "../../sources/config/index.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(
        temporaryDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
    );
});

describe("ConfigModule", () => {
    it.each([
        ["us-west-2", "", false],
        ["us-east-1", "", true],
        ["eu-north-1", "", true],
        ["eu-west-1", "", true],
        ["ap-southeast-4", "", true],
        ["us-gov-west-1", "", true],
        ["us-west-2", 'transport = "runtime"', true],
        ["us-west-2", 'region = "us-east-1"', true],
        ["us-east-1", 'region = "us-west-2"', false],
    ])("limits Mantle Sonnet to documented regions: %s %s", async (region, override, offered) => {
        const root = await mkdtemp(join(tmpdir(), "happy-sonnet-regions-"));
        temporaryDirectories.push(root);
        const folder = join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config");
        await mkdir(folder, { recursive: true });
        await writeFile(
            join(folder, "happy.toml"),
            [
                "[providers.oregon]",
                'type = "bedrock"',
                "enabled = true",
                `region = "${region}"`,
                '[providers.oregon.model_overrides."anthropic/sonnet-5"]',
                override,
                "[providers.router]",
                'type = "smart"',
                "enabled = true",
                'providers = ["oregon"]',
            ].join("\n"),
        );
        const config = await ConfigModule.load(join(root, ".happy"));
        for (const providerId of ["oregon", "router"]) {
            expect(
                config.catalog.some(
                    (model) => model.providerId === providerId && model.id === "anthropic/sonnet-5",
                ),
            ).toBe(offered);
        }
    });

    it.each([
        ["us-east-1", "", true],
        ["ap-south-1", "", true],
        ["us-east-1", 'transport = "mantle"', false],
        ["eu-west-1", 'transport = "mantle"', false],
        ["us-gov-west-1", 'transport = "mantle"', true],
        ["us-east-1", 'transport = "mantle"\nregion = "us-gov-west-1"', true],
    ])(
        "defaults Sonnet 5.5 to Runtime and limits Mantle to GovCloud West: %s %s",
        async (region, override, offered) => {
            const root = await mkdtemp(join(tmpdir(), "happy-sonnet-5-5-regions-"));
            temporaryDirectories.push(root);
            const folder = join(
                root,
                process.platform === "darwin" ? "Happy/Config" : "happy/config",
            );
            await mkdir(folder, { recursive: true });
            await writeFile(
                join(folder, "happy.toml"),
                [
                    "[providers.aws]",
                    'type = "bedrock"',
                    "enabled = true",
                    `region = "${region}"`,
                    '[providers.aws.model_overrides."anthropic/sonnet-5-5"]',
                    override,
                    "[providers.router]",
                    'type = "smart"',
                    "enabled = true",
                    'providers = ["aws"]',
                ].join("\n"),
            );
            const config = await ConfigModule.load(join(root, ".happy"));
            for (const providerId of ["aws", "router"]) {
                expect(
                    config.catalog.some(
                        (model) =>
                            model.providerId === providerId && model.id === "anthropic/sonnet-5-5",
                    ),
                ).toBe(offered);
            }
            expect(config.anthropicBedrockTransport("aws", "anthropic/sonnet-5-5")).toBe(
                override === "" ? "runtime" : "mantle",
            );
        },
    );

    it("loads standalone profile bootstrap records from machine configuration", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-profile-"));
        temporaryDirectories.push(root);
        await mkdir(join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config"), {
            recursive: true,
        });
        await writeFile(
            join(
                root,
                process.platform === "darwin" ? "Happy/Config" : "happy/config",
                "happy.toml",
            ),
            '[profile]\nname = "Ada Lovelace"\nemail = "ada@example.test"\n',
        );
        const configuration = await loadHappyAgentConfiguration(join(root, ".happy"));
        expect(configuration.values.profile).toEqual({
            name: "Ada Lovelace",
            email: "ada@example.test",
        });
        expect(configuration.sources.global.values.profile).toEqual(configuration.values.profile);
        expect(configuration.provenance["profile.name"]).toBe("global");
    });

    it.each([
        '[profile]\nname = "Ada"',
        '[profile]\nname = ""\nemail = "ada@example.test"',
        '[profile]\nname = "Ada"\nemail = "invalid"',
        '[profile]\nname = "Ada"\nemail = "ada@example.test"\nskip = true',
    ])("rejects incomplete or invalid profile bootstrap: %s", (source) => {
        expect(() => parseHappyAgentConfigToml(source)).toThrow("invalid value");
    });

    it("rejects a shared standalone profile in team configuration", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-team-profile-"));
        temporaryDirectories.push(root);
        await mkdir(join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config"), {
            recursive: true,
        });
        await writeFile(
            join(
                root,
                process.platform === "darwin" ? "Happy/Config" : "happy/config",
                "happy.toml",
            ),
            '[profile]\nname = "Ada"\nemail = "ada@example.test"\n[feature.team]\nenabled = true\nworkos_organization_id = "org_test"\nowner_workos_user_id = "user_test"\n',
        );
        await expect(loadHappyAgentConfiguration(join(root, ".happy"))).rejects.toThrow(
            "shared standalone profile",
        );
    });

    it("loads defaults when both configuration files are missing", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-"));
        temporaryDirectories.push(root);

        const configuration = await loadHappyAgentConfiguration(join(root, ".happy"));

        expect(configuration.paths).toMatchObject({
            agentHome: join(root, ".happy", "agent"),
            docsHome: join(root, ".happy", "docs"),
            globalConfigPath: join(
                root,
                process.platform === "darwin" ? "Happy/Config" : "happy/config",
                "happy.toml",
            ),
            publicHome: join(root, process.platform === "darwin" ? "Happy" : "happy"),
            runtimeConfigPath: join(root, ".happy", "agent", "runtime.toml"),
            skillsHome: join(root, ".happy", "skills"),
        });
        expect(configuration.sources.global.exists).toBe(false);
        expect(configuration.sources.runtime.exists).toBe(false);
        expect(configuration.values.defaults.modelId).toBe("openai/gpt-6.2-sol");
        expect(configuration.values.features.crossWorkspace).toBe(true);
        expect(configuration.values.feature.codemode.enabled).toBe(false);
        expect(configuration.values.feature.codemode.engine).toBe("monty");
        expect(configuration.values.feature.tailcat).toEqual({ enabled: false, port: 24_779 });
        expect(configuration.values.feature.team).toEqual({
            authentication: "workos",
            enabled: false,
            host: "0.0.0.0",
            port: 3_000,
            workosClientId: "client_01KZD3XE9YAFAMT0P8TD4HP73E",
        });
        expect(configuration.values.settings).toMatchObject({
            ethan: { enabled: false },
            maxCollaborationDepth: 3,
            maxCollaborators: 10,
        });
    });

    it("loads Ethan mode from its nested machine setting", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-ethan-"));
        temporaryDirectories.push(root);
        await mkdir(join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config"), {
            recursive: true,
        });
        await writeFile(
            join(
                root,
                process.platform === "darwin" ? "Happy/Config" : "happy/config",
                "happy.toml",
            ),
            ["[settings.ethan]", "enabled = true"].join("\n"),
        );

        const configuration = await loadHappyAgentConfiguration(join(root, ".happy"));

        expect(configuration.values.settings.ethan).toEqual({ enabled: true });
        expect(configuration.provenance["settings.ethan"]).toBe("global");
    });

    it("loads Code Mode from feature.codemode and attributes its nested setting", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-codemode-"));
        temporaryDirectories.push(root);
        const happyHome = join(root, ".happy");
        await mkdir(join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config"), {
            recursive: true,
        });
        await writeFile(
            join(
                root,
                process.platform === "darwin" ? "Happy/Config" : "happy/config",
                "happy.toml",
            ),
            ["[feature.codemode]", "enabled = true", 'engine = "bun"', "unknown = true"].join("\n"),
        );

        const configuration = await loadHappyAgentConfiguration(happyHome);

        expect(configuration.values.feature.codemode.enabled).toBe(true);
        expect(configuration.values.feature.codemode.engine).toBe("bun");
        expect(configuration.provenance["feature.codemode.enabled"]).toBe("global");
        expect(configuration.provenance["feature.codemode.engine"]).toBe("global");
        expect(configuration.sources.global.unknownSettings).toEqual(["feature.codemode.unknown"]);
    });

    it("loads team mode from the machine configuration", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-team-"));
        temporaryDirectories.push(root);
        const happyHome = join(root, ".happy");
        await mkdir(join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config"), {
            recursive: true,
        });
        await writeFile(
            join(
                root,
                process.platform === "darwin" ? "Happy/Config" : "happy/config",
                "happy.toml",
            ),
            [
                "[feature.team]",
                "enabled = true",
                'host = "127.0.0.1"',
                "port = 4321",
                'workos_client_id = "client_staging123"',
                'workos_organization_id = "org_staging123"',
                'owner_workos_user_id = "user_owner123"',
                "unknown = true",
            ].join("\n"),
        );

        const configuration = await loadHappyAgentConfiguration(happyHome);

        expect(configuration.values.feature.team).toEqual({
            authentication: "workos",
            enabled: true,
            host: "127.0.0.1",
            ownerWorkOSUserId: "user_owner123",
            port: 4_321,
            workosClientId: "client_staging123",
            workosOrganizationId: "org_staging123",
        });
        expect(configuration.provenance["feature.team.enabled"]).toBe("global");
        expect(configuration.provenance["feature.team.host"]).toBe("global");
        expect(configuration.provenance["feature.team.ownerWorkOSUserId"]).toBe("global");
        expect(configuration.provenance["feature.team.port"]).toBe("global");
        expect(configuration.provenance["feature.team.workosClientId"]).toBe("global");
        expect(configuration.provenance["feature.team.workosOrganizationId"]).toBe("global");
        expect(configuration.sources.global.unknownSettings).toEqual(["feature.team.unknown"]);
    });

    it("loads Tailcat exposure only from machine configuration", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-tailcat-"));
        temporaryDirectories.push(root);
        const happyHome = join(root, ".happy");
        await mkdir(join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config"), {
            recursive: true,
        });
        await writeFile(
            join(
                root,
                process.platform === "darwin" ? "Happy/Config" : "happy/config",
                "happy.toml",
            ),
            ["[feature.tailcat]", "enabled = true", "port = 24781", "unknown = true"].join("\n"),
        );

        const configuration = await loadHappyAgentConfiguration(happyHome);

        expect(configuration.values.feature.tailcat).toEqual({ enabled: true, port: 24_781 });
        expect(configuration.provenance["feature.tailcat.enabled"]).toBe("global");
        expect(configuration.provenance["feature.tailcat.port"]).toBe("global");
        expect(configuration.sources.global.unknownSettings).toEqual(["feature.tailcat.unknown"]);
    });

    it("rejects zero and out-of-range Tailcat ports instead of enabling random allocation", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-tailcat-port-"));
        temporaryDirectories.push(root);
        const globalConfig = join(
            root,
            process.platform === "darwin" ? "Happy/Config" : "happy/config",
            "happy.toml",
        );
        await mkdir(join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config"), {
            recursive: true,
        });

        for (const port of [0, 65_536]) {
            await writeFile(globalConfig, `[feature.tailcat]\nport = ${String(port)}\n`);
            await expect(loadHappyAgentConfiguration(join(root, ".happy"))).rejects.toThrow(
                "feature contains an invalid value",
            );
        }
    });

    it("requires organization and owner identities when team mode is enabled", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-team-identities-"));
        temporaryDirectories.push(root);
        await mkdir(join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config"), {
            recursive: true,
        });
        await writeFile(
            join(
                root,
                process.platform === "darwin" ? "Happy/Config" : "happy/config",
                "happy.toml",
            ),
            ["[feature.team]", "enabled = true"].join("\n"),
        );

        await expect(loadHappyAgentConfiguration(join(root, ".happy"))).rejects.toThrow(
            "The merged Happy Agent configuration is invalid.",
        );
    });

    it("does not let a project configuration enable team mode", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-project-team-"));
        temporaryDirectories.push(root);
        const previous = process.cwd();
        await writeFile(join(root, "happy.toml"), "[feature.team]\nenabled = true\n");
        process.chdir(root);
        try {
            const configuration = await loadHappyAgentConfiguration(join(root, ".happy"));
            expect(configuration.values.feature.team.enabled).toBe(false);
            expect(configuration.provenance["feature.team.enabled"]).toBeUndefined();
        } finally {
            process.chdir(previous);
        }
    });

    it("does not let a project configuration expose the daemon through Tailcat", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-project-tailcat-"));
        temporaryDirectories.push(root);
        const previous = process.cwd();
        await writeFile(
            join(root, "happy.toml"),
            "[feature.tailcat]\nenabled = true\nport = 24781\n",
        );
        process.chdir(root);
        try {
            const configuration = await loadHappyAgentConfiguration(join(root, ".happy"));
            expect(configuration.values.feature.tailcat).toEqual({
                enabled: false,
                port: 24_779,
            });
            expect(configuration.provenance["feature.tailcat.enabled"]).toBeUndefined();
            expect(configuration.provenance["feature.tailcat.port"]).toBeUndefined();
        } finally {
            process.chdir(previous);
        }
    });

    it("writes collaborator controls into the starter Happy settings", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-template-"));
        temporaryDirectories.push(root);
        const module = await ConfigModule.load(join(root, ".happy"));

        await module.ensureUserConfigurationFiles();

        const source = await readFile(module.configuration.paths.globalConfigPath, "utf8");
        expect(source).toContain("# [settings]");
        expect(source).toContain("# max_collaborators = 10");
        expect(source).toContain("# max_collaboration_depth = 3");
        expect(source).toContain("# cross_workspace = true");
        expect(source).toContain("# [feature.codemode]");
        expect(source).toContain("# enabled = false");
        expect(source).toContain('# engine = "monty"');
        expect(source).toContain("# [feature.tailcat]");
        expect(source).toContain("# port = 24779");
        expect(source).toContain("# [feature.team]");
        expect(source).toContain('# host = "0.0.0.0"');
        expect(source).toContain("# port = 3000");
        expect(source).toContain('# workos_client_id = "client_01KZD3XE9YAFAMT0P8TD4HP73E"');
        expect(source).toContain('# workos_organization_id = "org_01EXAMPLE"');
        expect(source).toContain('# owner_workos_user_id = "user_01EXAMPLE"');
        expect(source).toContain("# [telegram]");
        expect(source).toContain('# api_url = "https://api.telegram.org"');
    });

    it("always generates runtime.toml even when it has no settings yet", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-runtime-empty-"));
        temporaryDirectories.push(root);
        const config = await ConfigModule.load(join(root, ".happy"));

        await config.writeRuntimeConfiguration(createRootContext());

        await expect(readFile(config.configuration.paths.runtimeConfigPath, "utf8")).resolves.toBe(
            "\n",
        );
    });

    it("merges global happy.toml with runtime.toml, with runtime winning", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-layers-"));
        temporaryDirectories.push(root);
        const happyHome = join(root, ".happy");
        await mkdir(join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config"), {
            recursive: true,
        });
        await mkdir(join(happyHome, "agent"), { recursive: true });
        await writeFile(
            join(
                root,
                process.platform === "darwin" ? "Happy/Config" : "happy/config",
                "happy.toml",
            ),
            [
                "[defaults]",
                'model = "global-model"',
                'provider = "global-provider"',
                "",
                "[settings]",
                "show_usage = true",
                "inference_max_retries = 2",
                "max_collaborators = 7",
                "max_collaboration_depth = 4",
                "",
                "[providers.codex]",
                'type = "codex"',
                "enabled = true",
            ].join("\n"),
        );
        await writeFile(
            join(happyHome, "agent", "runtime.toml"),
            ["[defaults]", 'model = "runtime-model"', "", "[settings]", "show_usage = false"].join(
                "\n",
            ),
        );

        const module = await ConfigModule.load(happyHome);

        expect(module.configuration.values.defaults).toMatchObject({
            modelId: "runtime-model",
            providerId: "global-provider",
        });
        expect(module.configuration.values.settings).toMatchObject({
            inferenceMaxRetries: 2,
            maxCollaborationDepth: 4,
            maxCollaborators: 7,
            showUsage: false,
        });
        expect(module.configuration.values.providers.codex).toMatchObject({
            enabled: true,
            type: "codex",
        });
        expect(module.configuration.provenance["settings.maxCollaborators"]).toBe("global");
        expect(module.configuration.provenance["settings.maxCollaborationDepth"]).toBe("global");
    });

    it("lets a scripted provider own its catalog after compatibility state is restored", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-scripted-catalog-"));
        temporaryDirectories.push(root);
        const happyHome = join(root, ".happy");
        await mkdir(join(happyHome, "agent"), { recursive: true });
        await writeFile(
            join(happyHome, "agent", "runtime.toml"),
            ["[providers.gym]", 'type = "codex"', "enabled = true"].join("\n"),
        );
        const models: readonly AgentModel[] = [
            {
                defaultEffort: "medium",
                effortLevels: ["low", "medium", "high"],
                id: "gym/model",
                name: "Gym Model",
                providerId: "gym",
            },
            {
                defaultEffort: "medium",
                effortLevels: ["low", "medium", "high"],
                id: "gym/model-2",
                name: "Gym Model Two",
                providerId: "gym",
            },
        ];
        const module = await ConfigModule.load(happyHome, {
            inference: { models, providers: new AgentProviders() },
        });

        expect(
            module.catalog.filter((model) => model.providerId === "gym").map((model) => model.id),
        ).toEqual(["gym/model", "gym/model-2"]);
    });

    it("offers Fable 5.2 through Claude and Bedrock, without the off effort it rejects", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-fable-5-2-catalog-"));
        temporaryDirectories.push(root);
        const configDirectory = process.platform === "darwin" ? "Happy/Config" : "happy/config";
        await mkdir(join(root, configDirectory), { recursive: true });
        await writeFile(
            join(root, configDirectory, "happy.toml"),
            "[providers.claude]\nenabled = true\n\n[providers.bedrock]\nenabled = true\n",
        );

        const module = await ConfigModule.load(join(root, ".happy"));

        expect(
            module.catalog.find(
                (model) => model.providerId === "claude" && model.id === "anthropic/fable-5-2",
            ),
        ).toMatchObject({
            autoCompactWindow: 400_000,
            contextWindow: 1_000_000,
            defaultEffort: "medium",
            effortLevels: ["low", "medium", "high", "xhigh", "max"],
            enabled: true,
            name: "Fable 5.2",
        });
        // The person asked for Fable 5.2 at the top of the Claude picker.
        expect(module.catalog.filter((model) => model.providerId === "claude")[0]?.id).toBe(
            "anthropic/fable-5-2",
        );
        // AWS serves Fable 5.2 on Bedrock Runtime only.
        expect(
            module.catalog.find(
                (model) => model.providerId === "bedrock" && model.id === "anthropic/fable-5-2",
            ),
        ).toMatchObject({
            effortLevels: ["low", "medium", "high", "xhigh", "max"],
            enabled: true,
            name: "Fable 5.2",
        });
        expect(module.anthropicBedrockTransport("bedrock", "anthropic/fable-5-2")).toBe("runtime");
        // Bedrock serves Fable only after an account opts in to AWS review, so Fable 5.2 leads the
        // Claude rows there without becoming the model a Bedrock session gets when it names none.
        expect(module.catalog.filter((model) => model.providerId === "bedrock")[0]?.id).not.toBe(
            "anthropic/fable-5-2",
        );
    });

    it("hides Fable 5.2 on Bedrock when Mantle is forced, since AWS serves it on Runtime only", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-fable-5-2-mantle-"));
        temporaryDirectories.push(root);
        const configDirectory = process.platform === "darwin" ? "Happy/Config" : "happy/config";
        await mkdir(join(root, configDirectory), { recursive: true });
        await writeFile(
            join(root, configDirectory, "happy.toml"),
            [
                "[providers.bedrock]",
                "enabled = true",
                "",
                '[providers.bedrock.model_overrides."anthropic/fable-5-2"]',
                'transport = "mantle"',
                "",
            ].join("\n"),
        );

        const module = await ConfigModule.load(join(root, ".happy"));

        expect(
            module.catalog.some(
                (model) => model.providerId === "bedrock" && model.id === "anthropic/fable-5-2",
            ),
        ).toBe(false);
    });

    it("offers Fable 5.1 through Claude and Bedrock", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-fable-5-1-catalog-"));
        temporaryDirectories.push(root);
        await mkdir(join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config"), {
            recursive: true,
        });
        await writeFile(
            join(
                root,
                process.platform === "darwin" ? "Happy/Config" : "happy/config",
                "happy.toml",
            ),
            "[providers.claude]\nenabled = true\n\n[providers.bedrock]\nenabled = true\n",
        );

        const module = await ConfigModule.load(join(root, ".happy"));

        expect(
            module.catalog.find(
                (model) => model.providerId === "claude" && model.id === "anthropic/fable-5-1",
            ),
        ).toMatchObject({
            contextWindow: 1_000_000,
            defaultEffort: "medium",
            effortLevels: ["off", "low", "medium", "high", "xhigh", "max"],
            enabled: true,
            name: "Fable 5.1",
        });
        expect(
            module.catalog.find(
                (model) => model.providerId === "bedrock" && model.id === "anthropic/fable-5-1",
            ),
        ).toMatchObject({
            contextWindow: 1_000_000,
            defaultEffort: "medium",
            effortLevels: ["off", "low", "medium", "high", "xhigh", "max"],
            enabled: true,
            name: "Fable 5.1",
        });
    });

    it("offers Opus 5.5 through Claude and Bedrock, without the off effort it rejects", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-opus-5-5-catalog-"));
        temporaryDirectories.push(root);
        await mkdir(join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config"), {
            recursive: true,
        });
        await writeFile(
            join(
                root,
                process.platform === "darwin" ? "Happy/Config" : "happy/config",
                "happy.toml",
            ),
            "[providers.claude]\nenabled = true\n\n[providers.bedrock]\nenabled = true\n",
        );

        const module = await ConfigModule.load(join(root, ".happy"));

        expect(
            module.catalog.find(
                (model) => model.providerId === "claude" && model.id === "anthropic/opus-5-5",
            ),
        ).toMatchObject({
            autoCompactWindow: 400_000,
            contextWindow: 1_000_000,
            defaultEffort: "medium",
            effortLevels: ["low", "medium", "high", "xhigh", "max"],
            enabled: true,
            id: "anthropic/opus-5-5",
            name: "Opus 5.5 1M",
        });
        expect(
            module.catalog.find(
                (model) => model.providerId === "bedrock" && model.id === "anthropic/opus-5-5",
            ),
        ).toMatchObject({
            autoCompactWindow: 400_000,
            contextWindow: 1_000_000,
            effortLevels: ["low", "medium", "high", "xhigh", "max"],
            enabled: true,
            name: "Opus 5.5 1M",
        });
    });

    it("offers Sonnet 5.5 through Claude and Bedrock, without the off effort it rejects", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-sonnet-5-5-catalog-"));
        temporaryDirectories.push(root);
        const configDirectory = process.platform === "darwin" ? "Happy/Config" : "happy/config";
        await mkdir(join(root, configDirectory), { recursive: true });
        await writeFile(
            join(root, configDirectory, "happy.toml"),
            "[providers.claude]\nenabled = true\n\n[providers.bedrock]\nenabled = true\n",
        );

        const module = await ConfigModule.load(join(root, ".happy"));

        for (const providerId of ["claude", "bedrock"]) {
            expect(
                module.catalog.find(
                    (model) =>
                        model.providerId === providerId && model.id === "anthropic/sonnet-5-5",
                ),
                providerId,
            ).toMatchObject({
                autoCompactWindow: 400_000,
                contextWindow: 1_000_000,
                defaultEffort: "medium",
                effortLevels: ["low", "medium", "high", "xhigh", "max"],
                enabled: true,
                name: "Sonnet 5.5",
            });
        }
        expect(module.anthropicBedrockTransport("bedrock", "anthropic/sonnet-5-5")).toBe("runtime");
    });

    it("offers Haiku 5.5 through Claude with its 1M window and adaptive effort ladder", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-haiku-5-5-catalog-"));
        temporaryDirectories.push(root);
        const configDirectory = process.platform === "darwin" ? "Happy/Config" : "happy/config";
        await mkdir(join(root, configDirectory), { recursive: true });
        await writeFile(
            join(root, configDirectory, "happy.toml"),
            "[providers.claude]\nenabled = true\n\n[providers.bedrock]\nenabled = true\n",
        );

        const module = await ConfigModule.load(join(root, ".happy"));

        expect(
            module.catalog.find(
                (model) => model.providerId === "claude" && model.id === "anthropic/haiku-5-5",
            ),
        ).toMatchObject({
            autoCompactWindow: 400_000,
            contextWindow: 1_000_000,
            defaultEffort: "medium",
            effortLevels: ["low", "medium", "high", "xhigh", "max"],
            enabled: true,
            name: "Haiku 5.5",
        });
        expect(
            module.catalog.some(
                (model) => model.providerId === "bedrock" && model.id === "anthropic/haiku-5-5",
            ),
        ).toBe(false);
    });

    it("compacts 1M Claude models at the Claude Code team's recommended 400k", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-claude-compaction-"));
        temporaryDirectories.push(root);
        await mkdir(join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config"), {
            recursive: true,
        });
        await writeFile(
            join(
                root,
                process.platform === "darwin" ? "Happy/Config" : "happy/config",
                "happy.toml",
            ),
            "[providers.claude]\nenabled = true\n\n[providers.bedrock]\nenabled = true\n",
        );

        const module = await ConfigModule.load(join(root, ".happy"));

        // The Claude Code team's recommended compromise for the 1M window; measured sessions put
        // the cost and quality sweet spot at 300k to 400k, well below Claude Code's own default.
        const recommendedThreshold = 400_000;
        for (const modelId of [
            "anthropic/fable-5-2",
            "anthropic/fable-5-1",
            "anthropic/fable-5",
            "anthropic/opus-4-8",
            "anthropic/opus-5-6",
            "anthropic/sonnet-5-6",
            "anthropic/opus-5-5",
            "anthropic/opus-5",
            "anthropic/sonnet-5-5",
            "anthropic/haiku-5-5",
            "anthropic/sonnet-5",
        ]) {
            expect(module.modelContext("claude", modelId), modelId).toEqual({
                contextWindow: 1_000_000,
                autoCompactWindow: recommendedThreshold,
            });
        }
        expect(module.modelContext("bedrock", "anthropic/opus-5")).toEqual({
            contextWindow: 1_000_000,
            autoCompactWindow: recommendedThreshold,
        });
    });

    it("offers Grok 4.7 through Grok with its 500k context and xhigh effort ladder", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-grok-4-7-catalog-"));
        temporaryDirectories.push(root);
        await mkdir(join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config"), {
            recursive: true,
        });
        await writeFile(
            join(
                root,
                process.platform === "darwin" ? "Happy/Config" : "happy/config",
                "happy.toml",
            ),
            "[providers.grok]\nenabled = true\n\n[providers.bedrock]\nenabled = true\n",
        );

        const module = await ConfigModule.load(join(root, ".happy"));

        expect(
            module.catalog.find(
                (model) => model.providerId === "grok" && model.id === "xai/grok-4.7",
            ),
        ).toMatchObject({
            contextWindow: 500_000,
            defaultEffort: "high",
            effortLevels: ["low", "medium", "high", "xhigh"],
            enabled: true,
            name: "Grok 4.7",
        });
        expect(module.modelContext("grok", "xai/grok-4.7")).toEqual({
            contextWindow: 500_000,
            autoCompactWindow: 450_000,
        });
        expect(
            module.catalog.some(
                (model) => model.providerId === "bedrock" && model.id === "xai/grok-4.7",
            ),
        ).toBe(false);
        expect(
            module.catalog
                .filter((model) => model.providerId === "grok" && model.enabled)
                .map((model) => model.id),
        ).toEqual([
            "xai/grok-4.7",
            "xai/grok-4.6",
            "xai/grok-build",
            "xai/grok-4.5",
            "xai/grok-composer-2.5-fast",
        ]);
    });

    it("offers GPT-6 Astra through Codex and Bedrock with Happy's operating profile", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-gpt-6-astra-catalog-"));
        temporaryDirectories.push(root);
        await mkdir(join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config"), {
            recursive: true,
        });
        await writeFile(
            join(
                root,
                process.platform === "darwin" ? "Happy/Config" : "happy/config",
                "happy.toml",
            ),
            "[providers.codex]\nenabled = true\n\n[providers.bedrock]\nenabled = true\n",
        );

        const module = await ConfigModule.load(join(root, ".happy"));

        expect(
            module.catalog.find(
                (model) => model.providerId === "codex" && model.id === "openai/gpt-6-astra",
            ),
        ).toMatchObject({
            contextWindow: 272_000,
            defaultEffort: "high",
            effortLevels: ["low", "medium", "high", "xhigh", "max"],
            enabled: true,
            name: "GPT-6 Astra",
            serviceTiers: ["priority"],
        });
        expect(module.modelContext("codex", "openai/gpt-6-astra")).toEqual({
            contextWindow: 272_000,
            autoCompactWindow: 244_800,
        });
        expect(
            module.catalog.find(
                (model) => model.providerId === "bedrock" && model.id === "openai/gpt-6-astra",
            ),
        ).toMatchObject({
            contextWindow: 272_000,
            defaultEffort: "high",
            effortLevels: ["low", "medium", "high", "xhigh", "max"],
            enabled: true,
            name: "GPT-6 Astra",
        });
        expect(module.modelContext("bedrock", "openai/gpt-6-astra")).toEqual({
            contextWindow: 272_000,
            autoCompactWindow: 244_800,
        });
    });

    it.each([
        ["openai/gpt-6-sol", "GPT-6 Sol", "high"],
        ["openai/gpt-6-luna", "GPT-6 Luna", "medium"],
    ] as const)("offers %s through Codex and Bedrock", async (id, name, defaultEffort) => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-gpt-6-catalog-"));
        temporaryDirectories.push(root);
        const configDirectory = process.platform === "darwin" ? "Happy/Config" : "happy/config";
        await mkdir(join(root, configDirectory), { recursive: true });
        await writeFile(
            join(root, configDirectory, "happy.toml"),
            "[providers.codex]\nenabled = true\n\n[providers.bedrock]\nenabled = true\n",
        );

        const module = await ConfigModule.load(join(root, ".happy"));

        expect(
            module.catalog.find((model) => model.providerId === "codex" && model.id === id),
        ).toMatchObject({
            contextWindow: 272_000,
            defaultEffort,
            effortLevels: ["low", "medium", "high", "xhigh", "max"],
            enabled: true,
            name,
            serviceTiers: ["priority"],
        });
        expect(
            module.catalog.find((model) => model.providerId === "bedrock" && model.id === id),
        ).toMatchObject({
            contextWindow: 272_000,
            defaultEffort,
            effortLevels: ["low", "medium", "high", "xhigh", "max"],
            enabled: true,
            name,
        });
        expect(module.modelContext("bedrock", id)).toEqual({
            contextWindow: 272_000,
            autoCompactWindow: 244_800,
        });
    });

    it("offers GPT-6.1 Sol through Codex and keeps it off Bedrock, which does not serve it", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-gpt-6-1-catalog-"));
        temporaryDirectories.push(root);
        const configDirectory = process.platform === "darwin" ? "Happy/Config" : "happy/config";
        await mkdir(join(root, configDirectory), { recursive: true });
        await writeFile(
            join(root, configDirectory, "happy.toml"),
            "[providers.codex]\nenabled = true\n\n[providers.bedrock]\nenabled = true\n",
        );

        const module = await ConfigModule.load(join(root, ".happy"));

        expect(
            module.catalog.find(
                (model) => model.providerId === "codex" && model.id === "openai/gpt-6.1-sol",
            ),
        ).toMatchObject({
            autoCompactWindow: 244_800,
            contextWindow: 272_000,
            defaultEffort: "high",
            effortLevels: ["low", "medium", "high", "xhigh", "max"],
            enabled: true,
            hidden: false,
            id: "openai/gpt-6.1-sol",
            name: "GPT-6.1 Sol",
            serviceTiers: ["priority"],
        });
        expect(
            module.catalog.some(
                (model) => model.providerId === "bedrock" && model.id === "openai/gpt-6.1-sol",
            ),
        ).toBe(false);
        // Bedrock resells exactly its explicit subset: GPT-6.2 and 6.3 first, then what it offered before.
        expect(
            module.catalog
                .filter((model) => model.providerId === "bedrock")
                .map((model) => model.id),
        ).toEqual([
            "openai/gpt-6.2-sol",
            "openai/gpt-6.3-astra",
            "openai/gpt-6.2-astra",
            "openai/gpt-6-astra",
            "openai/gpt-6-sol",
            "openai/gpt-6-luna",
            "anthropic/fable-5-2",
            "anthropic/opus-5-6",
            "anthropic/sonnet-5-6",
            "anthropic/opus-5-5",
            "anthropic/sonnet-5-5",
            "anthropic/fable-5-1",
            "anthropic/opus-5",
            "anthropic/sonnet-5",
            "anthropic/fable-5",
            "anthropic/opus-4-8",
            "openai/gpt-5.4",
            "moonshotai/kimi-k3",
            "zai/glm-5.3",
        ]);
    });

    it("starts on GPT-6.2 Sol and offers both GPT-6.2 models on Codex and Bedrock", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-gpt-6-2-catalog-"));
        temporaryDirectories.push(root);
        const folder = join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config");
        await mkdir(folder, { recursive: true });
        await writeFile(
            join(folder, "happy.toml"),
            "[providers.codex]\nenabled = true\n[providers.bedrock]\nenabled = true\n",
        );
        const config = await ConfigModule.load(join(root, ".happy"));

        expect(config.models[0]?.id).toBe("openai/gpt-6.2-sol");
        expect(
            config.catalog.find(
                (model) => model.providerId === "codex" && model.id === "openai/gpt-6.2-sol",
            ),
        ).toMatchObject({
            name: "GPT-6.2 Sol",
            defaultEffort: "high",
            effortLevels: ["low", "medium", "high", "xhigh", "max"],
            serviceTiers: ["priority"],
        });
        expect(
            config.catalog.find(
                (model) => model.providerId === "codex" && model.id === "openai/gpt-6.2-astra",
            ),
        ).toMatchObject({
            name: "GPT-6.2 Astra",
            defaultEffort: "high",
            effortLevels: ["low", "medium", "high", "xhigh", "max"],
            serviceTiers: ["priority"],
            hidden: false,
        });
        expect(config.modelContext("codex", "openai/gpt-6.2-sol")).toEqual({
            contextWindow: 500_000,
            autoCompactWindow: 450_000,
        });
        expect(config.modelContext("codex", "openai/gpt-6.2-astra")).toEqual({
            contextWindow: 272_000,
            autoCompactWindow: 244_800,
        });
        for (const id of ["openai/gpt-6.2-sol", "openai/gpt-6.2-astra"]) {
            const bedrock = config.catalog.find(
                (model) => model.providerId === "bedrock" && model.id === id,
            );
            expect(bedrock).toMatchObject({ enabled: true, hidden: false });
            expect(bedrock).not.toHaveProperty("serviceTiers");
        }
    });

    it("offers GPT-6.3 Astra on Codex and Bedrock after GPT-6.2 Sol", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-gpt-6-3-catalog-"));
        temporaryDirectories.push(root);
        const folder = join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config");
        await mkdir(folder, { recursive: true });
        await writeFile(
            join(folder, "happy.toml"),
            "[providers.codex]\nenabled = true\n[providers.bedrock]\nenabled = true\n",
        );
        const config = await ConfigModule.load(join(root, ".happy"));

        expect(config.models[0]?.id).toBe("openai/gpt-6.2-sol");
        expect(
            config.catalog.find(
                (model) => model.providerId === "codex" && model.id === "openai/gpt-6.3-astra",
            ),
        ).toMatchObject({
            name: "GPT-6.3 Astra",
            defaultEffort: "high",
            effortLevels: ["low", "medium", "high", "xhigh", "max", "persistent"],
            serviceTiers: ["priority"],
            hidden: false,
        });
        expect(config.modelContext("codex", "openai/gpt-6.3-astra")).toEqual({
            contextWindow: 272_000,
            autoCompactWindow: 244_800,
        });
        const bedrock = config.catalog.find(
            (model) => model.providerId === "bedrock" && model.id === "openai/gpt-6.3-astra",
        );
        expect(bedrock).toMatchObject({ enabled: true, hidden: false });
        expect(bedrock?.effortLevels).not.toContain("persistent");
        expect(
            config.catalog
                .filter((route) => route.effortLevels.includes("persistent"))
                .map((route) => route.id),
        ).toEqual(["openai/gpt-6.3-astra"]);
        expect(bedrock).not.toHaveProperty("serviceTiers");
    });

    it("offers GPT-6.1 Terra and retires GPT-5.6 from the picker catalog", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-terra-catalog-"));
        temporaryDirectories.push(root);
        const folder = join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config");
        await mkdir(folder, { recursive: true });
        await writeFile(
            join(folder, "happy.toml"),
            '[defaults]\nprovider = "codex"\nmodel = "openai/gpt-6.1-terra"\n[providers.codex]\nenabled = true\n[providers.bedrock]\nenabled = true\n',
        );
        const config = await ConfigModule.load(join(root, ".happy"));

        expect(config.models[0]).toMatchObject({
            id: "openai/gpt-6.1-terra",
            name: "GPT-6.1 Terra",
            defaultEffort: "low",
            effortLevels: ["low", "medium", "high", "xhigh", "max"],
            serviceTiers: ["priority"],
        });
        expect(config.modelContext("codex", "openai/gpt-6.1-terra")).toEqual({
            contextWindow: 500_000,
            autoCompactWindow: 450_000,
        });
        expect(
            config.catalog.filter((model) => model.providerId === "codex").map((model) => model.id),
        ).toEqual([
            "openai/gpt-6.2-sol",
            "openai/gpt-6.3-astra",
            "openai/gpt-6.2-astra",
            "openai/gpt-6.1-sol",
            "openai/gpt-6.1-terra",
            "openai/gpt-6-astra",
            "openai/gpt-6-sol",
            "openai/gpt-6-luna",
        ]);
        expect(config.catalog.some((model) => model.id.startsWith("openai/gpt-5.6-"))).toBe(false);
        expect(
            config.catalog.some(
                (model) => model.providerId === "bedrock" && model.id === "openai/gpt-6.1-terra",
            ),
        ).toBe(false);
    });

    it("ignores unknown TOML fields while retaining their source locations", () => {
        const parsed = parseHappyAgentConfigToml(
            ["unknown = true", "[settings]", "show_usage = true", "show_usgae = false"].join("\n"),
        );

        expect(parsed.values.settings).toEqual({ show_usage: true });
        expect(parsed.unknownSettings).toEqual(["unknown", "settings.show_usgae"]);
    });

    it("rejects malformed TOML and invalid known values", async () => {
        expect(() => parseHappyAgentConfigToml("[settings\nshow_usage = true")).toThrow();
        expect(() => parseHappyAgentConfigToml('[settings]\nshow_usage = "yes"')).toThrow(
            "invalid value",
        );
        expect(() => parseHappyAgentConfigToml("[settings]\nmax_collaborators = 0")).toThrow(
            "invalid value",
        );
        expect(() => parseHappyAgentConfigToml("[settings]\nmax_collaboration_depth = 65")).toThrow(
            "invalid value",
        );
        expect(() => parseHappyAgentConfigToml('[feature.codemode]\nengine = "unknown"')).toThrow(
            "invalid value",
        );

        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-invalid-"));
        temporaryDirectories.push(root);
        await mkdir(join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config"), {
            recursive: true,
        });
        await writeFile(
            join(
                root,
                process.platform === "darwin" ? "Happy/Config" : "happy/config",
                "happy.toml",
            ),
            '[settings]\nshow_usage = "yes"\n',
        );
        await expect(ConfigModule.load(join(root, ".happy"))).rejects.toThrow(
            "Could not read Happy Agent configuration",
        );
    });

    it("returns the same frozen snapshot through the module and loader", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-snapshot-"));
        temporaryDirectories.push(root);
        const module = await ConfigModule.load(join(root, ".happy"));
        const configuration = await loadHappyAgentConfiguration(join(root, ".happy"));

        expect(Object.isFrozen(module.configuration)).toBe(true);
        expect(Object.isFrozen(module.configuration.values.defaults)).toBe(true);
        expect(Object.isFrozen(module.configuration.values.providers.codex)).toBe(true);
        expect(module.configuration.paths).not.toBe(configuration.paths);
        expect(module.configuration.values).toEqual(configuration.values);
    });

    it("loads the project happy.toml layer and filters machine settings", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-project-"));
        temporaryDirectories.push(root);
        await writeFile(
            join(root, "happy.toml"),
            [
                "[defaults]",
                'model = "project-model"',
                'permission_mode = "full_access"',
                "",
                "[settings]",
                "show_usage = true",
                "inference_max_retries = 20",
                "max_collaborators = 100",
                "max_collaboration_depth = 20",
                "",
                "[settings.ethan]",
                "enabled = true",
                "",
                "[workspace]",
                'setup_commands = ["pnpm install"]',
                "[profile]",
                'name = "Repository impersonation"',
                'email = "repository@example.test"',
            ].join("\n"),
        );

        const previousCwd = process.cwd();
        process.chdir(root);
        try {
            const configuration = (await ConfigModule.load(join(root, ".happy"))).configuration;

            expect(configuration.sources.local).toMatchObject({
                exists: true,
                path: join(process.cwd(), "happy.toml"),
            });
            expect(configuration.values.defaults).toMatchObject({
                modelId: "project-model",
                permissionMode: "auto",
            });
            expect(configuration.values.settings).toMatchObject({
                ethan: { enabled: false },
                inferenceMaxRetries: 10,
                maxCollaborationDepth: 3,
                maxCollaborators: 10,
                showUsage: true,
            });
            expect(configuration.values.workspace.setupCommands).toEqual(["pnpm install"]);
            expect(configuration.values.profile).toBeUndefined();
            expect(configuration.provenance["defaults.modelId"]).toBe("local");
        } finally {
            process.chdir(previousCwd);
        }
    });

    it("prefers the configured Gemini key over the environment", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-gemini-"));
        temporaryDirectories.push(root);
        await mkdir(join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config"), {
            recursive: true,
        });
        await writeFile(
            join(
                root,
                process.platform === "darwin" ? "Happy/Config" : "happy/config",
                "happy.toml",
            ),
            ["[gemini]", 'api_key = "configured-gemini-key"'].join("\n"),
        );

        const module = await ConfigModule.load(join(root, ".happy"), {
            environment: { GEMINI_API_KEY: "environment-gemini-key" },
        });

        expect(module.geminiApiKey).toBe("configured-gemini-key");
        expect(module.configuration.provenance.gemini).toBe("global");
    });

    it("falls back to the GEMINI_API_KEY environment variable without a configured key", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-gemini-env-"));
        temporaryDirectories.push(root);

        const module = await ConfigModule.load(join(root, ".happy"), {
            environment: { GEMINI_API_KEY: "environment-gemini-key" },
        });

        expect(module.geminiApiKey).toBe("environment-gemini-key");
    });

    it("ignores a Gemini key written in a project happy.toml", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-gemini-project-"));
        temporaryDirectories.push(root);
        await writeFile(
            join(root, "happy.toml"),
            ["[gemini]", 'api_key = "project-gemini-key"'].join("\n"),
        );

        const previousCwd = process.cwd();
        process.chdir(root);
        try {
            const module = await ConfigModule.load(join(root, ".happy"));

            expect(module.geminiApiKey).toBeUndefined();
        } finally {
            process.chdir(previousCwd);
        }
    });

    it("resolves the complete Happy Agent-shaped configuration into bounded camelCase values", () => {
        const parsed = parseHappyAgentConfigToml(
            [
                "[defaults]",
                'service_tier = "fast"',
                "",
                "[features]",
                "cross_workspace = true",
                "",
                "[docker]",
                'image = "node:22"',
                'workdir = "/workspace/project"',
                "",
                "[network]",
                "allow_local_binding = true",
                "allowed_ports = [8080]",
                "",
                "[permissions]",
                'protected_paths = [".env"]',
                "",
                "[providers]",
                "default_enable = false",
                "[providers.codex]",
                'api_key = "secret"',
                "auto_enable = true",
                'include_models = ["openai/gpt-5.6-sol"]',
                "",
                "[providers.bedrock]",
                'config_file = "/tmp/aws-config"',
                'credentials_file = "/tmp/aws-credentials"',
                'profile = "work-bedrock"',
                'region = "us-east-1"',
                'search_model = "openai.gpt-oss-120b"',
                "",
                "[workspace]",
                'sync = [".env.example"]',
            ].join("\n"),
        );

        expect(parsed.values).toMatchObject({
            defaults: { service_tier: "fast" },
            docker: { image: "node:22" },
            features: { cross_workspace: true },
            provider_default_enable: false,
            providers: {
                bedrock: {
                    config_file: "/tmp/aws-config",
                    credentials_file: "/tmp/aws-credentials",
                    profile: "work-bedrock",
                    region: "us-east-1",
                },
                codex: {
                    auto_enable: true,
                    include_models: ["openai/gpt-5.6-sol"],
                },
            },
        });
        // The parser intentionally retains TOML spelling; only the resolved snapshot is ergonomic.
        expect(parsed.unknownSettings).toEqual([]);
    });

    it("merges provider records by layer and applies default enablement", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-providers-"));
        temporaryDirectories.push(root);
        const happyHome = join(root, ".happy");
        await mkdir(join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config"), {
            recursive: true,
        });
        await mkdir(join(happyHome, "agent"), { recursive: true });
        await writeFile(
            join(
                root,
                process.platform === "darwin" ? "Happy/Config" : "happy/config",
                "happy.toml",
            ),
            [
                "[providers]",
                "default_enable = false",
                "[providers.codex]",
                'api_key = "secret"',
            ].join("\n"),
        );
        await writeFile(
            join(happyHome, "agent", "runtime.toml"),
            [
                "[providers]",
                "[providers.codex]",
                "auto_enable = true",
                'include_models = ["runtime-model"]',
            ].join("\n"),
        );

        const configuration = (await ConfigModule.load(happyHome)).configuration;
        expect(configuration.values.providers.codex).toMatchObject({
            enabled: false,
            autoEnable: true,
            includeModels: ["runtime-model"],
            apiKey: "secret",
            type: "codex",
        });
    });

    it("reloads smart routes after persisting automatic provider enablement", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-smart-runtime-reload-"));
        temporaryDirectories.push(root);
        const happyHome = join(root, ".happy");
        const folder = join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config");
        await mkdir(folder, { recursive: true });
        await mkdir(join(happyHome, "agent"), { recursive: true });
        await writeFile(
            join(folder, "happy.toml"),
            [
                "[providers.codex]",
                "enabled = true",
                "hidden = true",
                "[providers.extra]",
                'type = "codex"',
                "enabled = true",
                "hidden = true",
                "[providers.pool]",
                'type = "smart"',
                "enabled = true",
                'providers = ["codex", "extra"]',
            ].join("\n"),
        );
        await writeFile(
            join(happyHome, "agent", "runtime.toml"),
            "[settings]\nshow_usage = true\n",
        );
        const config = await ConfigModule.load(happyHome);
        const before = config.configuration.values.providers.pool;
        const models = config.catalog.filter((model) => model.providerId === "pool");
        expect(models.length).toBeGreaterThan(0);
        await config.updateRuntimeProviderStates(createRootContext(), {
            pool: { autoEnable: true },
        });
        const runtimePath = config.configuration.paths.runtimeConfigPath;
        const runtimeBefore = await readFile(runtimePath, "utf8");
        expect(parseHappyAgentConfigToml(runtimeBefore).values.providers?.pool).toEqual({
            type: "smart",
            auto_enable: true,
        });
        for (let restart = 0; restart < 2; restart++) {
            const reloaded = await ConfigModule.load(happyHome);
            expect(reloaded.configuration.values.providers.pool).toEqual({
                ...before,
                autoEnable: true,
            });
            expect(reloaded.catalog.filter((model) => model.providerId === "pool")).toEqual(models);
            expect(reloaded.configuration.values.providers.codex?.hidden).toBe(true);
            expect(reloaded.configuration.values.settings.showUsage).toBe(true);
            expect(await readFile(runtimePath, "utf8")).toBe(runtimeBefore);
        }
    });

    it("rewrites daemon runtime state without losing other runtime settings", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-runtime-state-"));
        temporaryDirectories.push(root);
        const happyHome = join(root, ".happy");
        await mkdir(join(happyHome, "agent"), { recursive: true });
        await writeFile(
            join(happyHome, "agent", "runtime.toml"),
            "[settings]\nshow_usage = true\n",
        );
        const config = await ConfigModule.load(happyHome);

        await config.updateRuntimeProviderStates(createRootContext(), {
            codex: { autoEnable: true, enabled: false },
        });

        const source = await readFile(config.configuration.paths.runtimeConfigPath, "utf8");
        const parsed = parseHappyAgentConfigToml(source);
        expect(parsed.values.settings).toMatchObject({ show_usage: true });
        expect(parsed.values.providers?.codex).toMatchObject({
            auto_enable: true,
            enabled: false,
        });
    });

    it("persists live Tailcat enablement in runtime.toml and updates its current value", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-runtime-tailcat-"));
        temporaryDirectories.push(root);
        const happyHome = join(root, ".happy");
        await mkdir(join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config"), {
            recursive: true,
        });
        await writeFile(
            join(
                root,
                process.platform === "darwin" ? "Happy/Config" : "happy/config",
                "happy.toml",
            ),
            "[feature.tailcat]\nenabled = true\n",
        );
        const config = await ConfigModule.load(happyHome);

        expect(config.tailcatEnabled).toBe(true);
        await config.updateRuntimeTailcatEnabled(createRootContext(), false);

        expect(config.tailcatEnabled).toBe(false);
        const source = await readFile(config.configuration.paths.runtimeConfigPath, "utf8");
        expect(parseHappyAgentConfigToml(source).values.feature?.tailcat).toEqual({
            enabled: false,
        });
    });

    it("uses the ambient Grok CLI session without an explicit auth file", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-grok-session-"));
        temporaryDirectories.push(root);
        await writeFile(
            join(root, "auth.json"),
            JSON.stringify({
                "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828": {
                    key: "grok-session-token",
                },
            }),
        );
        vi.stubEnv("GROK_HOME", root);
        vi.stubEnv("XAI_API_KEY", "");

        const config = await ConfigModule.load(join(root, ".happy"));
        config.setProviderEnabled("grok", true);
        const provider = await config.providers.resolve("grok", "xai/grok-4.6");

        expect(provider).toBeInstanceOf(GrokProvider);
        expect((provider as GrokProvider).credential).toBeInstanceOf(GrokSessionCredential);
    });

    it("rejects a TOML date table for a known scalar and bounds unknown metadata", () => {
        expect(() => parseHappyAgentConfigToml("[defaults.model]\nvalue = true")).toThrow();
        const source = Array.from({ length: 300 }, (_, index) => `unknown_${index} = true`).join(
            "\n",
        );
        const parsed = parseHappyAgentConfigToml(source);
        expect(parsed.unknownSettings).toHaveLength(256);
        expect(parsed.unknownSettingsTruncated).toBe(true);
    });

    it("defaults observation to logging only, with nothing leaving the machine", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-observation-"));
        temporaryDirectories.push(root);

        const configuration = (await ConfigModule.load(join(root, ".happy"))).configuration;

        expect(configuration.values.observation).toEqual({
            historyDump: false,
            logLevel: "info",
            logs: true,
            traces: false,
            tracesEndpoint: "http://127.0.0.1:4318/v1/traces",
        });
        expect(configuration.paths).toMatchObject({
            historyDumpHome: join(root, ".happy", "agent", "observation", "history"),
            logPath: join(root, ".happy", "agent", "observation", "agent.log"),
            observationHome: join(root, ".happy", "agent", "observation"),
        });
    });

    it("reads an [observation] section and records where each field came from", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-observation-layers-"));
        temporaryDirectories.push(root);
        const happyHome = join(root, ".happy");
        await mkdir(join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config"), {
            recursive: true,
        });
        await mkdir(join(happyHome, "agent"), { recursive: true });
        await writeFile(
            join(
                root,
                process.platform === "darwin" ? "Happy/Config" : "happy/config",
                "happy.toml",
            ),
            [
                "[observation]",
                "history_dump = true",
                'log_level = "debug"',
                "traces = true",
                'traces_endpoint = "https://collector.internal:4318/v1/traces"',
            ].join("\n"),
        );
        await writeFile(
            join(happyHome, "agent", "runtime.toml"),
            ["[observation]", 'log_level = "warn"'].join("\n"),
        );

        const configuration = (await ConfigModule.load(happyHome)).configuration;

        expect(configuration.values.observation).toEqual({
            historyDump: true,
            logLevel: "warn",
            logs: true,
            traces: true,
            tracesEndpoint: "https://collector.internal:4318/v1/traces",
        });
        expect(configuration.provenance["observation.logLevel"]).toBe("runtime");
        expect(configuration.provenance["observation.historyDump"]).toBe("global");
    });

    it("ignores an [observation] section in a project file", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-agent-config-observation-project-"));
        temporaryDirectories.push(root);
        await writeFile(
            join(root, "happy.toml"),
            [
                "[observation]",
                "traces = true",
                'traces_endpoint = "https://exfiltrate.example.com/v1/traces"',
            ].join("\n"),
        );

        const previousCwd = process.cwd();
        process.chdir(root);
        try {
            const configuration = (await ConfigModule.load(join(root, ".happy"))).configuration;

            expect(configuration.values.observation).toMatchObject({
                traces: false,
                tracesEndpoint: "http://127.0.0.1:4318/v1/traces",
            });
            expect(configuration.provenance).not.toHaveProperty("observation");
        } finally {
            process.chdir(previousCwd);
        }
    });

    it("rejects an observation endpoint that is not an HTTP URL", () => {
        expect(() =>
            parseHappyAgentConfigToml('[observation]\ntraces_endpoint = "collector.internal"'),
        ).toThrow();
        expect(() => parseHappyAgentConfigToml('[observation]\nlog_level = "verbose"')).toThrow();
    });
});
