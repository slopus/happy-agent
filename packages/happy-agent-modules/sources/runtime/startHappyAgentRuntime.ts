import { ensurePrivateDirectory } from "@slopus/happy-agent-compute";
import { chmod, mkdir } from "node:fs/promises";
import { ConnectionsModule } from "../connections/index.js";
import { PeerMessagingModule } from "../peerMessaging/index.js";
import { RunnersModule } from "../runners/index.js";

import {
    AgentStorage,
    AgentStorageNewerDataError,
    AgentSystemLocal,
    withAgentDatabase,
    type AgentModel,
    type AgentModule,
    type AgentProviders,
    type AnyAgentTool,
} from "@slopus/happy-agent-base";
import type { Compute, HostComputeConfig } from "@slopus/happy-agent-compute";
import {
    createRootContext,
    detach,
    GracefulShutdown,
    withLogContext,
    withLifetime,
    withShutdown,
    type Context,
    type GracefulShutdownReport,
    type RootContext,
} from "@steve.kite/stdlib";
import type { LibSQLDatabase } from "drizzle-orm/libsql";

import { AbortModule } from "../abort/index.js";
import { ActivityModule } from "../activity/index.js";
import { FeedModule } from "../feed/index.js";
import { ViewersModule } from "../viewers/index.js";
import { ApiModule } from "../api/index.js";
import { ArtifactDataModule } from "../artifactData/index.js";
import { ArtifactsModule } from "../artifacts/index.js";
import { LiveModule } from "../live/index.js";
import { AutoModule } from "../auto/index.js";
import { BotsModule } from "../bots/index.js";
import { BridgesModule } from "../bridges/index.js";
import { ExportedBotsModule } from "../exportedBots/index.js";
import { BotSettingsModule } from "../botSettings/index.js";
import { CollaborationModule } from "../collaboration/index.js";
import { SubtasksModule } from "../subtasks/index.js";
import { NodeSearchModule } from "../nodeSearch/index.js";
import { CompactionsModule } from "../compactions/index.js";
import { CloudModule } from "../cloud/index.js";
import { CodeModeModule } from "../codeMode/index.js";
import { ComputeModule, createComputeModules, type HostCompute } from "../compute/index.js";
import {
    ConfigModule,
    type ConfigInferenceFactory,
    type ConfigInferenceOverride,
    type HappyAgentConfiguration,
} from "../config/index.js";
import { ContextWindowModule } from "../contextWindow/index.js";
import { DurableFunctionsModule } from "../durableFunctions/index.js";
import { EventsModule } from "../events/index.js";
import { ProjectFilesModule } from "../files/index.js";
import { AttachmentsModule } from "../attachments/index.js";
import { ChatMediaModule } from "../chatMedia/index.js";
import { chatUiMigrations } from "../chatUi/ChatUiMigrations.js";
import { CleanupModule } from "../cleanup/index.js";
import { GeminiModule } from "../gemini/index.js";
import { GitModule } from "../git/index.js";
import { GoalModule } from "../goal/index.js";
import { HappyModule } from "../happy/index.js";
import { HappyTeamsModule } from "../happyTeams/index.js";
import { HistoryModule } from "../history/index.js";
import { ImageGenerationModule } from "../imageGeneration/index.js";
import { MenuBarModule } from "../menuBar/index.js";
import { McpModule } from "../mcp/index.js";
import { ModelSwitchModule } from "../modelSwitch/ModelSwitchModule.js";
import { NodeModule } from "../node/index.js";
import { ObservationModule } from "../observation/index.js";
import { PermissionsModule } from "../permissions/index.js";
import { PresenceModule } from "../presence/index.js";
import { ProfileModule } from "../profile/index.js";
import { ProjectsModule } from "../projects/index.js";
import { ProviderUsageModule } from "../providerUsage/index.js";
import { ProviderScanModule } from "../providerScan/index.js";
import { ProviderClisModule } from "../providerClis/index.js";
import { ProviderRoutesModule } from "../providerRoutes/index.js";
import { SchedulingModule } from "../scheduling/index.js";
import { SearchModule } from "../search/index.js";
import { SecretRequestsModule } from "../secretRequests/index.js";
import { SecretsModule } from "../secrets/index.js";
import { SlashCommandsModule } from "../slashCommands/index.js";
import {
    SkillsModule,
    GlobalSkillsModule,
    SkillFoldersModule,
    SkillMirrorModule,
} from "../skills/index.js";
import { StablePromptModule } from "../stablePrompt/index.js";
import { SystemPromptModule } from "../systemPrompt/index.js";
import { TailcatModule } from "../tailcat/index.js";
import { MobileConnectorModule } from "../mobileConnector/index.js";
import { TasksModule } from "../tasks/index.js";
import { TeamModule } from "../team/index.js";
import { TerminalsModule } from "../terminals/index.js";
import { TitlesModule } from "../titles/index.js";
import { ToolDiscoveryModule } from "../toolDiscovery/index.js";
import { UsageModule } from "../usage/index.js";
import { UserInputModule } from "../userInput/index.js";
import { UserEnvironmentModule } from "../userEnvironment/index.js";
import { UserSettingsModule } from "../userSettings/index.js";
import { SidebarModule } from "../sidebar/index.js";
import { TaskAutoJoinModule } from "../taskAutoJoin/index.js";
import { TeammatesModule } from "../teammates/index.js";
import { SurfaceAutoJoinModule } from "../surfaceAutoJoin/index.js";
import { SurfacesModule } from "../surfaces/index.js";
import { workflowMigrations } from "../workflows/workflowMigrations.js";
import { WorkspacesModule } from "../workspaces/index.js";
import { checkModuleToolParameters } from "./checkModuleToolParameters.js";
import { openHappyAgentDatabase } from "./HappyAgentDatabase.js";
import { acquireHappyAgentStorageLock } from "./HappyAgentStorageLock.js";
import {
    HappyAgentNewerDataError,
    readHappyAgentDataVersion,
    stampHappyAgentDataVersion,
} from "./HappyAgentDataVersion.js";
import { InstallationModule } from "./InstallationModule.js";
import { instrumentModuleLogging } from "./instrumentModuleLogging.js";

const SLOW_SHUTDOWN_STEP_MS = 1_000;
type ShutdownHandler = (ctx: Context) => Promise<void> | void;

interface RuntimeShutdownTask {
    readonly name: string;
    run(ctx: Context): Promise<void>;
}

/** The only runtime inputs not owned by configuration. Product startup supplies only version. */
export interface StartHappyAgentRuntimeOptions {
    /** Happy's private root. Defaults to `~/.happy`. */
    readonly happyHome?: string;
    /** Human-readable version this process reports. */
    readonly version?: string;
    /**
     * Test-only inference replacement: a fixed catalog, or a factory that reroutes the catalog
     * the configuration enables on its own.
     */
    readonly inference?: ConfigInferenceOverride | ConfigInferenceFactory;
    /** Test-only machine replacement. */
    readonly compute?: (ctx: Context, config: HostComputeConfig) => Promise<Compute>;
    /** Test-owned environment overrides consumed only by the config module. */
    readonly environment?: Readonly<NodeJS.ProcessEnv>;
    /**
     * Called after the API exists but before agents restore.
     *
     * The executable binds its Unix socket here so health can report `starting` throughout the
     * AgentSystem startup pass. Runtime composition and ownership stay in this package.
     */
    readonly onPrepared?: (prepared: PreparedHappyAgentRuntime) => Promise<void> | void;
}

export interface PreparedHappyAgentRuntime {
    readonly api: ApiModule;
    readonly configuration: HappyAgentConfiguration;
    /** Create a database-scoped context for one independently owned socket operation. */
    context(name: string): Context;
}

/** Every capability in the runtime, addressable by its owning module. */
export interface HappyAgentRuntimeModules {
    readonly live: LiveModule;
    readonly abort: AbortModule;
    readonly activity: ActivityModule;
    readonly api: ApiModule;
    readonly artifacts: ArtifactsModule;
    readonly artifactData: ArtifactDataModule;
    readonly auto: AutoModule;
    readonly bots: BotsModule;
    readonly bridges: BridgesModule;
    readonly botSettings: BotSettingsModule;
    readonly attachments: AttachmentsModule;
    readonly chatMedia: ChatMediaModule;
    readonly cleanup: CleanupModule;
    readonly exportedBots: ExportedBotsModule;
    readonly collaboration: CollaborationModule;
    readonly subtasks: SubtasksModule;
    readonly cloud: CloudModule;
    readonly codeMode: CodeModeModule;
    readonly compactions: CompactionsModule;
    readonly compute: ComputeModule;
    readonly config: ConfigModule;
    readonly connections: ConnectionsModule;
    readonly peerMessaging: PeerMessagingModule;
    readonly runners: RunnersModule;
    readonly contextWindow: ContextWindowModule;
    readonly durableFunctions: DurableFunctionsModule;
    readonly events: EventsModule;
    readonly files: ProjectFilesModule;
    readonly gemini: GeminiModule;
    readonly goal: GoalModule;
    readonly happy: HappyModule;
    readonly happyTeams: HappyTeamsModule;
    readonly history: HistoryModule;
    readonly imageGeneration: ImageGenerationModule;
    readonly installation: InstallationModule;
    readonly menuBar: MenuBarModule;
    readonly mcp: McpModule;
    readonly modelSwitch: ModelSwitchModule;
    readonly node: NodeModule;
    readonly observation: ObservationModule;
    readonly permissions: PermissionsModule;
    readonly presence: PresenceModule;
    readonly profile: ProfileModule<LibSQLDatabase>;
    readonly projects: ProjectsModule;
    readonly providerUsage: ProviderUsageModule;
    readonly providerScan: ProviderScanModule;
    readonly providerClis: ProviderClisModule;
    readonly providerRoutes: ProviderRoutesModule;
    readonly scheduling: SchedulingModule;
    readonly search: SearchModule;
    readonly secrets: SecretsModule;
    readonly slashCommands: SlashCommandsModule;
    readonly skills: SkillsModule;
    readonly globalSkills: GlobalSkillsModule;
    readonly skillFolders: SkillFoldersModule;
    readonly systemPrompt: SystemPromptModule;
    readonly tailcat: TailcatModule;
    readonly mobileConnector: MobileConnectorModule;
    readonly tasks: TasksModule;
    readonly team: TeamModule<LibSQLDatabase>;
    readonly teammates: TeammatesModule;
    readonly terminals: TerminalsModule;
    readonly titles: TitlesModule;
    readonly toolDiscovery: ToolDiscoveryModule;
    readonly usage: UsageModule;
    readonly userInput: UserInputModule;
    readonly userEnvironment: UserEnvironmentModule;
    readonly userSettings: UserSettingsModule;
    readonly surfaces: SurfacesModule;
    readonly sidebar: SidebarModule;
    readonly feed: FeedModule;
    readonly nodeSearch: NodeSearchModule;
    readonly viewers: ViewersModule;
    readonly workspaces: WorkspacesModule;
}

export interface HappyAgentRuntime {
    readonly api: ApiModule;
    readonly ctx: RootContext;
    readonly configuration: HappyAgentConfiguration;
    readonly provider: string;
    readonly providers: AgentProviders;
    readonly models: readonly AgentModel[];
    readonly database: LibSQLDatabase;
    readonly storage: AgentStorage<LibSQLDatabase>;
    readonly system: AgentSystemLocal<LibSQLDatabase>;
    readonly modules: HappyAgentRuntimeModules;
    readonly git: GitModule;
    readonly installation: {
        readonly epoch: string;
        readonly schemaVersion: number;
    };
    readonly background: (name: string, work: (ctx: Context) => Promise<void>) => void;
    /** Stop main work and then private permission reviews at their next durable edges. */
    drain(): Promise<void>;
    /** Begin the named stdlib shutdown while transports remain available. */
    shutdown(): Promise<GracefulShutdownReport>;
    /** Finish shutdown and dispose the API after its transport has closed. */
    close(): Promise<void>;
}

/** Start the databases, modules, agent system, and API that make up one local Happy runtime. */
export async function startHappyAgentRuntime(
    options: StartHappyAgentRuntimeOptions = {},
): Promise<HappyAgentRuntime> {
    const config = await ConfigModule.load(options.happyHome, {
        ...(options.environment === undefined ? {} : { environment: options.environment }),
        ...(options.inference === undefined ? {} : { inference: options.inference }),
        ...(options.version === undefined ? {} : { version: options.version }),
    });
    const configuration = config.configuration;
    const paths = configuration.paths;
    const observation = await ObservationModule.start(config);
    const coordinator = new GracefulShutdown();
    const ctx = withShutdown(observation.install(createRootContext()), coordinator);
    try {
        await config.ensureUserConfigurationFiles();
    } catch (error: unknown) {
        // Starter files are a convenience; a read-only home must not keep the daemon down.
        ctx.log.warn("Could not create the user's starter configuration files.", {}, error);
    }
    const shutdownTasks = new Map<string, RuntimeShutdownTask>();
    const registerShutdown = (name: string, handler: ShutdownHandler): RuntimeShutdownTask =>
        registerRuntimeShutdownTask(coordinator, shutdownTasks, name, handler);
    let api: ApiModule | undefined;
    let menuBar: MenuBarModule | undefined;
    let auto: AutoModule | undefined;
    let system: AgentSystemLocal<LibSQLDatabase> | undefined;
    let closed = false;
    let shuttingDown: Promise<GracefulShutdownReport> | undefined;
    let closing: Promise<void> | undefined;
    const backgroundTasks = new Map<Promise<void>, string>();
    registerShutdown("background", async (shutdownCtx) => {
        if (backgroundTasks.size === 0) return;
        const names = [...backgroundTasks.values()].slice(0, 8).join(",");
        shutdownCtx.log.info(
            `daemon:shutdown:background pid=${String(process.pid)} tasks=${names}${backgroundTasks.size > 8 ? ",…" : ""}`,
        );
        await Promise.allSettled(backgroundTasks.keys());
    });
    registerShutdown("providers", async (shutdownCtx) => {
        await Promise.allSettled([
            system?.close(shutdownCtx) ?? Promise.resolve(),
            auto?.close(shutdownCtx) ?? Promise.resolve(),
        ]);
        config.closeProviders();
    });
    registerShutdown("observation", async (shutdownCtx) => {
        const otherTasks = [...shutdownTasks.values()].filter(
            (task) => task.name !== "observation",
        );
        await Promise.allSettled(otherTasks.map(async (task) => await task.run(shutdownCtx)));
        await observation.close(shutdownCtx);
    });
    const shutdown = (): Promise<GracefulShutdownReport> => {
        if (shuttingDown !== undefined) return shuttingDown;
        closed = true;
        const shutdownCtx = withLogContext(ctx.named("runtime-shutdown"), {
            module: "runtime",
            pid: process.pid,
        });
        const startedAt = performance.now();
        const running = coordinator.shutdown();
        shutdownCtx.log.info(
            `daemon:shutdown:runtime:start pid=${String(process.pid)} handlers=${String(coordinator.pending().length)} backgroundTasks=${String(backgroundTasks.size)}`,
        );
        shuttingDown = running.then((report) => {
            if (report.timedOut.length > 0) {
                shutdownCtx.log.warn(
                    `daemon:shutdown:runtime:timeout pid=${String(process.pid)} waitingFor=${report.timedOut.join(",")}`,
                );
            }
            for (const failure of report.failed) {
                shutdownCtx.log.error(
                    `daemon:shutdown:runtime:failure pid=${String(process.pid)} handler=${failure.name} error=${shutdownErrorMessage(failure.error)}`,
                    {},
                    failure.error,
                );
            }
            shutdownCtx.log.info(
                `daemon:shutdown:runtime:finish pid=${String(process.pid)} durationMs=${String(Math.round(performance.now() - startedAt))}`,
            );
            return report;
        });
        return shuttingDown;
    };
    const close = (): Promise<void> => {
        if (closing !== undefined) return closing;
        closing = (async () => {
            const report = await shutdown();
            const failures = report.failed.map(({ error }) => error);
            try {
                await api?.close();
            } catch (error) {
                failures.push(error);
            }
            try {
                await menuBar?.close();
            } catch (error) {
                failures.push(error);
            }
            if (failures.length > 0) {
                throw new AggregateError(
                    failures,
                    "The Happy agent runtime did not close cleanly.",
                );
            }
        })();
        return closing;
    };

    try {
        await ensurePrivateDirectory(paths.agentHome);
        // Health names this installation from the start, so the identity is read first.
        await config.instanceId();
        await config.writeRuntimeConfiguration(ctx.named("runtime-configuration"));
        try {
            await mkdir(paths.publicHome, { mode: 0o755, recursive: true });
            await mkdir(paths.generatedPath, { mode: 0o755, recursive: true });
        } catch (error: unknown) {
            // The public Happy folder is a convenience surface; an unusable one degrades the
            // features that write there but must not keep the whole daemon down.
            ctx.log.warn("Could not create the public Happy folder.", {}, error);
        }

        const providerScan = new ProviderScanModule(config);
        await providerScan.open(ctx.named("provider-startup-scan"));
        const enabledModels = config.models;
        const models = config.offeredModels;
        for (const notice of config.catalogNotices) {
            ctx.log.warn(notice, {});
        }
        const provider = enabledModels[0]?.providerId ?? models[0]?.providerId;
        if (provider === undefined) throw new Error("No provider model is configured.");
        const providers = config.providers;
        if (providers.typeOf(provider) === null) {
            throw new Error(`The configured default provider "${provider}" is unavailable.`);
        }

        const main = await openHappyAgentDatabase(paths.databasePath);
        registerShutdown("main-database", async (shutdownCtx) => {
            await system?.close(shutdownCtx);
            await settleRuntimeShutdownTasks(shutdownCtx, shutdownTasks, [
                "viewers",
                "files",
                "global-skills",
                "cloud",
                "happy",
                "projects-and-workspaces",
                "slash-commands",
                "terminals",
                "titles",
            ]);
            await main.close();
        });
        await chmod(paths.databasePath, 0o600);
        const review = await openHappyAgentDatabase(paths.autoDatabasePath);
        registerShutdown("auto-database", async (shutdownCtx) => {
            await auto?.close(shutdownCtx);
            await review.close();
        });
        await chmod(paths.autoDatabasePath, 0o600);

        // Before either store applies a migration, every older release is told it can no longer
        // open the data. Stamping first means a crash mid-migration still leaves it refused.
        const raiseDataVersion = async (): Promise<void> => {
            await stampHappyAgentDataVersion(paths.dataVersionPath, configuration.version, {
                raiseMinimum: true,
            });
        };

        const runtimeLifetime = ctx.lifetime;
        if (runtimeLifetime === undefined) {
            throw new Error("The Happy Agent runtime has no graceful-shutdown lifetime.");
        }
        const runtimeRoot = withLifetime(detach(ctx), runtimeLifetime);
        const withDatabase = (target: Context): Context => withAgentDatabase(target, main.database);
        const background = (name: string, work: (workerCtx: Context) => Promise<void>): void => {
            if (closed) return;
            const task = work(withDatabase(runtimeRoot.named(name)))
                .catch((error: unknown) => {
                    ctx.log.warn(`Background work "${name}" failed.`, {}, error);
                })
                .finally(() => {
                    backgroundTasks.delete(task);
                });
            backgroundTasks.set(task, name);
        };

        // Every module that enforces part of a bot's settings asks this one which bot governs an
        // agent, so it is built before all of them.
        const botSettings = new BotSettingsModule();
        const secrets = new SecretsModule(botSettings);
        const runners = new RunnersModule(config, botSettings);
        registerShutdown("runners", async () => await runners.close());
        const events = new EventsModule();
        const providerUsage = new ProviderUsageModule(config);
        registerShutdown("provider-usage", async () => await providerUsage.close());
        const durableFunctions = new DurableFunctionsModule();
        const history = new HistoryModule(
            events,
            botSettings,
            config,
            providerUsage,
            durableFunctions,
        );
        history.onAppend(observation.recordHistory);
        // The machine's tools show what they read in the chat, so chat media comes first.
        const chatMedia = new ChatMediaModule(config, history);
        const suppliedCompute = options.compute;
        const computeModule =
            suppliedCompute === undefined
                ? new ComputeModule(config, secrets, runners, botSettings, chatMedia)
                : ComputeModule.withProvider(
                      config,
                      secrets,
                      {
                          id: "host",
                          create: async (computeCtx: Context, computeConfig: HostComputeConfig) =>
                              (await suppliedCompute(computeCtx, computeConfig)) as HostCompute,
                      },
                      runners,
                      botSettings,
                      chatMedia,
                  );
        const providerClis = new ProviderClisModule(config, providerScan, durableFunctions);
        const providerRoutes = new ProviderRoutesModule(config, providerClis, providerScan);
        const globalSkills = new GlobalSkillsModule(config, durableFunctions);
        registerShutdown("global-skills", async () => await globalSkills.close());
        const skillMirror = new SkillMirrorModule(config, runners, globalSkills, durableFunctions);
        registerShutdown("skill-mirror", async () => await skillMirror.close());
        registerShutdown("compute", async (shutdownCtx) => {
            await Promise.allSettled([
                system?.close(shutdownCtx) ?? Promise.resolve(),
                auto?.close(shutdownCtx) ?? Promise.resolve(),
            ]);
            await computeModule.dispose(shutdownCtx);
        });

        const presence = new PresenceModule(config);
        const systemPrompt = new SystemPromptModule(config, computeModule);
        const autoModule = new AutoModule(
            config,
            computeModule,
            systemPrompt,
            history,
            new AgentStorage({
                acquireLock: async () => {
                    try {
                        return await acquireHappyAgentStorageLock(paths.autoAgentLockPath);
                    } catch (error: unknown) {
                        throw new Error(
                            "Auto mode cannot start because the automatic permission reviewer " +
                                "store is already in use by another process.",
                            { cause: error },
                        );
                    }
                },
                beforeMigrate: raiseDataVersion,
                database: review.database,
            }),
        );
        auto = autoModule;

        const permissions = new PermissionsModule(computeModule, autoModule, config);
        const abort = new AbortModule(computeModule);
        const git = new GitModule(config, runners);
        const projects = new ProjectsModule(
            config,
            git,
            abort,
            durableFunctions,
            runners,
            botSettings,
        );
        const workspaces = new WorkspacesModule(
            config,
            projects,
            git,
            abort,
            durableFunctions,
            runners,
            botSettings,
        );
        const titles = new TitlesModule(config, history, workspaces);
        const activity = new ActivityModule(durableFunctions);
        const collaboration = new CollaborationModule(
            config,
            abort,
            history,
            computeModule,
            botSettings,
            providerUsage,
        );
        const tasks = new TasksModule(
            config,
            abort,
            titles,
            projects,
            workspaces,
            runners,
            computeModule,
            durableFunctions,
            collaboration,
            botSettings,
            history,
        );
        const bots = new BotsModule(
            config,
            abort,
            titles,
            projects,
            workspaces,
            runners,
            tasks,
            durableFunctions,
            botSettings,
            history,
        );
        const artifacts = new ArtifactsModule(
            config,
            durableFunctions,
            computeModule,
            projects,
            workspaces,
            bots,
            tasks,
        );
        const profile = new ProfileModule<LibSQLDatabase>(config, bots);
        const team = new TeamModule<LibSQLDatabase>(config, profile, tasks);
        const compute = createComputeModules(computeModule, globalSkills, config, team);
        registerShutdown("team", async () => team.close());
        const userSettings = new UserSettingsModule(team);
        const userEnvironment = new UserEnvironmentModule(team, tasks);
        const taskAutoJoin = new TaskAutoJoinModule(tasks, team, userSettings, durableFunctions);
        const surfaces = new SurfacesModule(
            durableFunctions,
            team,
            bots,
            tasks,
            artifacts,
            compute.computeModule,
            config,
            runners,
        );
        const surfaceAutoJoin = new SurfaceAutoJoinModule(
            surfaces,
            team,
            userSettings,
            durableFunctions,
        );
        const node = new NodeModule(config, bots, compute.computeModule, durableFunctions);
        const skillFolders = new SkillFoldersModule(config, bots);
        const tailcat = new TailcatModule(config, bots, durableFunctions);
        registerShutdown("tailcat", async (shutdownCtx) => {
            // Runners reached through Tailcat must hear the daemon's goodbye before the carrier
            // goes; otherwise each one waits out its idle timeout before reconnecting.
            await settleRuntimeShutdownTasks(shutdownCtx, shutdownTasks, ["runners"]);
            await tailcat.close(shutdownCtx);
        });
        const mobileConnector = new MobileConnectorModule(
            config,
            team,
            node,
            tailcat,
            durableFunctions,
        );
        registerShutdown(
            "mobile-connector",
            async (shutdownCtx) => await mobileConnector.close(shutdownCtx),
        );
        const terminals = new TerminalsModule(projects, workspaces, runners, bots, tasks, surfaces);
        registerShutdown("terminals", async () => await terminals.close());
        const bridges = new BridgesModule(projects, workspaces, runners, bots, tasks, surfaces);
        registerShutdown("bridges", async () => await bridges.close());
        const files = new ProjectFilesModule(
            projects,
            workspaces,
            git,
            runners,
            bots,
            tasks,
            surfaces,
        );
        registerShutdown("files", async () => await files.close());

        const artifactData = new ArtifactDataModule(config, artifacts, profile, team, bots);
        registerShutdown(
            "artifact-data",
            async (shutdownCtx) => await artifactData.close(shutdownCtx),
        );
        const subtasks = new SubtasksModule(
            bots,
            tasks,
            collaboration,
            workspaces,
            durableFunctions,
            abort,
            compute.computeModule,
            botSettings,
            runners,
        );
        const scheduling = new SchedulingModule(botSettings, history);
        const cleanup = new CleanupModule(
            config,
            runners,
            bots,
            tasks,
            subtasks,
            projects,
            workspaces,
            history,
            abort,
            durableFunctions,
        );
        const userInput = new UserInputModule(presence, config);
        const mcp = new McpModule(config, userInput, workspaces, runners, compute.computeModule);
        registerShutdown("mcp", async () => await mcp.close());
        userInput.onEventTransactional(async (listenerCtx, event) => {
            if (event.type !== "user_input_answered") return;
            if (event.actingAgentId !== event.request.askingAgentId) return;
            await autoModule
                .recordUserInputEventTransactional(listenerCtx, {
                    type: "user_input_answered",
                    agentId: event.request.askingAgentId,
                    requestId: event.requestId,
                    answer: JSON.stringify(event.request.answers ?? event.request.answer),
                })
                .catch(() => undefined);
        });

        const installation = new InstallationModule(projects);
        const cloud = new CloudModule(durableFunctions);
        const happyTeams = new HappyTeamsModule(cloud, bots);
        const connections = new ConnectionsModule(config, bots, cloud, tailcat, durableFunctions);
        const peerMessaging = new PeerMessagingModule(config, bots, durableFunctions);
        registerShutdown(
            "peer-messaging",
            async (shutdownCtx) => await peerMessaging.close(shutdownCtx),
        );
        registerShutdown(
            "connections",
            async (shutdownCtx) => await connections.close(shutdownCtx),
        );
        const happy = new HappyModule(
            config,
            compute.computeModule,
            events,
            git,
            history,
            projects,
            providerUsage,
            scheduling,
            userInput,
            workspaces,
            bots,
            team,
            files,
            artifacts,
            tasks,
            surfaces,
            runners,
        );
        const goal = new GoalModule();
        const exportedBots = new ExportedBotsModule(
            config,
            bots,
            subtasks,
            durableFunctions,
            chatMedia,
            compute.computeModule,
            team,
        );
        registerShutdown("exportedBots", async () => await exportedBots.close());
        const gemini = new GeminiModule(config, compute.computeModule, chatMedia);
        const imageGeneration = new ImageGenerationModule(config, chatMedia);
        menuBar = new MenuBarModule(config);
        const statusApp = menuBar;
        registerShutdown("menu-bar", async () => await statusApp.beginShutdown());
        const modelSwitch = new ModelSwitchModule(history);
        const toolDiscovery = new ToolDiscoveryModule(config);
        const search = new SearchModule(config);
        const usage = new UsageModule(events);
        const compactions = new CompactionsModule(events, usage, history);
        const slashCommands = new SlashCommandsModule(events, compactions, compute.skillsModule);
        const contextWindow = new ContextWindowModule(config);
        const codeMode = new CodeModeModule(config, compute.computeModule);
        registerShutdown("code-mode", async (shutdownCtx) => {
            await system?.close(shutdownCtx);
            await codeMode.close();
        });
        const teammates = new TeammatesModule(config, tasks, team);
        const attachments = new AttachmentsModule(
            config,
            durableFunctions,
            chatMedia,
            compute.computeModule,
        );
        const live = new LiveModule(
            config,
            durableFunctions,
            bots,
            subtasks,
            tasks,
            history,
            events,
            team,
            userInput,
            projects,
            workspaces,
        );
        const feed = new FeedModule(
            durableFunctions,
            team,
            tasks,
            bots,
            surfaces,
            artifacts,
            projects,
            workspaces,
        );
        const nodeSearch = new NodeSearchModule(
            surfaces,
            artifacts,
            history,
            projects,
            workspaces,
            tasks,
            bots,
            subtasks,
            team,
            globalSkills,
        );
        const sidebar = new SidebarModule(team, bots, tasks, surfaces, artifacts);
        const secretRequests = new SecretRequestsModule(artifacts, secrets);
        const viewers = new ViewersModule();
        registerShutdown("viewers", async () => await viewers.close());
        const apiModule = new ApiModule(
            abort,
            config,
            events,
            cloud,
            compactions,
            bots,
            projects,
            workspaces,
            terminals,
            files,
            git,
            history,
            permissions,
            userInput,
            usage,
            providerUsage,
            providerScan,
            happy,
            profile,
            compute.computeModule,
            slashCommands,
            secrets,
            team,
            connections,
            node,
            globalSkills,
            subtasks,
            live,
            runners,
            tasks,
            artifacts,
            artifactData,
            chatMedia,
            bridges,
            exportedBots,
            scheduling,
            userSettings,
            surfaces,
            mobileConnector,
            providerClis,
            providerRoutes,
            feed,
            nodeSearch,
            teammates,
            userEnvironment,
            secretRequests,
            attachments,
            viewers,
            sidebar,
        );
        api = apiModule;

        const modules: HappyAgentRuntimeModules = {
            live,
            abort,
            activity,
            api: apiModule,
            artifacts,
            artifactData,
            attachments,
            auto: autoModule,
            bots,
            bridges,
            botSettings,
            chatMedia,
            cleanup,
            exportedBots,
            collaboration,
            subtasks,
            cloud,
            codeMode,
            compactions,
            compute: compute.computeModule,
            config,
            contextWindow,
            connections,
            peerMessaging,
            runners,
            durableFunctions,
            events,
            files,
            gemini,
            goal,
            happy,
            happyTeams,
            history,
            imageGeneration,
            installation,
            menuBar,
            mcp,
            modelSwitch,
            node,
            observation,
            permissions,
            presence,
            profile,
            projects,
            providerScan,
            providerClis,
            providerRoutes,
            providerUsage,
            scheduling,
            search,
            secrets,
            slashCommands,
            skills: compute.skillsModule,
            globalSkills,
            skillFolders,
            systemPrompt,
            tailcat,
            mobileConnector,
            tasks,
            team,
            teammates,
            terminals,
            titles,
            toolDiscovery,
            usage,
            userInput,
            userEnvironment,
            userSettings,
            surfaces,
            sidebar,
            feed,
            nodeSearch,
            viewers,
            workspaces,
        };

        const ordered: AgentModule<AnyAgentTool, LibSQLDatabase>[] = [
            // API must subscribe before any later module restores state or emits an event.
            apiModule,
            abort,
            cloud,
            config,
            runners,
            providerScan,
            providerClis,
            providerRoutes,
            observation,
            systemPrompt,
            toolDiscovery,
            history,
            modelSwitch,
            permissions,
            autoModule,
            presence,
            goal,
            usage,
            providerUsage,
            events,
            compactions,
            slashCommands,
            contextWindow,
            // Team stores exported bots' guests in both modes; standalone adds its one profile.
            team,
            ...(team.enabled ? [] : [profile]),
            userSettings,
            userEnvironment,
            git,
            durableFunctions,
            taskAutoJoin,
            teammates,
            surfaces,
            surfaceAutoJoin,
            botSettings,
            globalSkills,
            skillMirror,
            live,
            bots,
            tasks,
            artifacts,
            artifactData,
            node,
            cleanup,
            skillFolders,
            tailcat,
            mobileConnector,
            ...(team.enabled ? [] : [happyTeams]),
            connections,
            projects,
            peerMessaging,
            titles,
            activity,
            workspaces,
            files,
            bridges,
            secrets,
            secretRequests,
            collaboration,
            subtasks,
            exportedBots,
            // Workflows were removed. Keep only the migration ledger.
            { name: "workflows", migrations: workflowMigrations },
            scheduling,
            userInput,
            mcp,
            search,
            chatMedia,
            attachments,
            // Chat onboarding is deferred. Future UI may use settings widgets exposed by
            // top-level tools like MCP apps, or Card/Button/Text/Column primitives like
            // json-render, A2UI, or ChatGPT's intelligent UI. Keep only the migration ledger.
            { name: "chat-ui", migrations: chatUiMigrations },
            gemini,
            imageGeneration,
            feed,
            sidebar,
            nodeSearch,
            viewers,
            compute.skillsModule,
            compute.computeModule,
            happy,
            installation,
            menuBar,
            // Complete replacement modules must remain last so their overrides see and replace
            // every ordinary contribution and every earlier override.
            codeMode,
            // The prompt a history keeps is the one every module and override above produced, so
            // this follows even the complete replacements.
            new StablePromptModule(systemPrompt),
        ]
            .map(checkModuleToolParameters)
            .map(instrumentModuleLogging);

        await apiModule.prepare();
        await options.onPrepared?.({
            api: apiModule,
            configuration,
            context: (name) => withDatabase(ctx.named(name)),
        });

        const storage = new AgentStorage({
            acquireLock: async () => await acquireHappyAgentStorageLock(paths.agentLockPath),
            beforeMigrate: raiseDataVersion,
            database: main.database,
        });
        let agentSystem: AgentSystemLocal<LibSQLDatabase>;
        try {
            agentSystem = await AgentSystemLocal.create(ctx.named("agent-system"), storage, {
                models,
                modules: ordered,
                provider,
                providers,
                retryForever: configuration.values.settings.ethan.enabled,
                sendMode: "all",
                shutdownName: "agent-system",
                steeringMode: "all",
            });
        } catch (error: unknown) {
            // The main store, or the reviewer's store its auto module opens while starting,
            // was migrated by a newer release. Nothing was migrated, and retrying cannot help.
            if (!causedBy(error, AgentStorageNewerDataError)) throw error;
            throw new HappyAgentNewerDataError(
                await readHappyAgentDataVersion(paths.dataVersionPath),
                { cause: error },
            );
        }
        system = agentSystem;
        // Every store opened, so this release can read the data. A failure to say so is only a
        // stale stamp: the ledger inside the databases stays the authority.
        await stampHappyAgentDataVersion(paths.dataVersionPath, configuration.version, {
            raiseMinimum: false,
        }).catch((error: unknown) => {
            ctx.log.warn("Could not record which release last opened the data.", {}, error);
        });
        let mainDraining: Promise<void> | undefined;
        const drainMain = (): Promise<void> => {
            if (mainDraining === undefined) {
                // A read only waiting on a background command would otherwise hold the drain open
                // for as long as it asked to wait; it answers now with what it has.
                compute.computeModule.releaseOutputWaits();
                mainDraining = agentSystem.drain();
            }
            return mainDraining;
        };
        let draining: Promise<void> | undefined;
        const drain = (): Promise<void> => {
            draining ??= (async () => {
                // A main tool may be waiting on an auto review. Keep reviewers operational until
                // every main inference/tool batch has reached its edge, then drain reviewers.
                await drainMain();
                await autoModule.drain();
            })();
            return draining;
        };
        apiModule.onDrain("agent-system", {
            start: drainMain,
            progress: () => agentSystem.drainProgress(),
            work: () => observation.activeWork(),
        });
        apiModule.onDrain("auto-agent-system", {
            start: drain,
            progress: () => autoModule.drainProgress(),
        });
        registerShutdown("titles", async () => await titles.close());
        registerShutdown("slash-commands", async () => await slashCommands.close());
        registerShutdown("bots", async () => await bots.close());
        registerShutdown("tasks", async () => await tasks.close());
        registerShutdown("cloud", async () => await cloud.stop());
        registerShutdown("happy", async () => await happy.stop());

        git.onSnapshot(async (snapshotCtx, entity, snapshot) => {
            const factsCtx = withDatabase(snapshotCtx);
            try {
                if (entity.workspaceId === undefined) {
                    await projects.recordGitFacts(factsCtx, entity.projectId, snapshot.facts);
                } else {
                    await workspaces.recordGitFacts(factsCtx, entity.workspaceId, snapshot.facts);
                }
            } catch (error: unknown) {
                factsCtx.log.debug(
                    "Git facts from a live scan were not stored.",
                    { path: entity.path },
                    error,
                );
            }
        });
        registerShutdown("projects-and-workspaces", async () => {
            durableFunctions.stop();
            git.dispose();
            await workspaces.close(withDatabase(ctx));
        });
        if (configuration.values.features.workspaces) {
            await workspaces.open(withDatabase(ctx));
        }

        if (!team.enabled) await profile.open(withDatabase(ctx), installation.epoch);

        await apiModule.markReady();

        return {
            api: apiModule,
            background,
            close,
            configuration,
            ctx,
            database: main.database,
            drain,
            git,
            installation: {
                epoch: installation.epoch,
                schemaVersion: installation.schemaVersion,
            },
            get models() {
                return config.models;
            },
            modules,
            provider,
            providers,
            shutdown,
            storage,
            system: agentSystem,
        };
    } catch (error) {
        await close().catch(() => undefined);
        throw error;
    }
}

/** Whether the error or anything in its cause chain is an instance of the given type. */
function causedBy<Failure extends Error>(
    error: unknown,
    type: abstract new (...args: never[]) => Failure,
): boolean {
    const seen = new Set<Error>();
    let current: unknown = error;
    while (current instanceof Error && !seen.has(current)) {
        const failure: Error = current;
        if (failure instanceof type) return true;
        seen.add(failure);
        if (
            failure instanceof AggregateError &&
            failure.errors.some((inner: unknown) => causedBy(inner, type))
        ) {
            return true;
        }
        current = failure.cause;
    }
    return false;
}

function registerRuntimeShutdownTask(
    coordinator: GracefulShutdown,
    tasks: Map<string, RuntimeShutdownTask>,
    name: string,
    handler: ShutdownHandler,
): RuntimeShutdownTask {
    if (tasks.has(name)) {
        throw new Error(`The runtime already has a shutdown handler named "${name}".`);
    }
    let running: Promise<void> | undefined;
    const task: RuntimeShutdownTask = {
        name,
        run: (ctx) => {
            running ??= runRuntimeShutdownStep(ctx, name, handler);
            return running;
        },
    };
    tasks.set(name, task);
    coordinator.register(name, async (ctx) => await task.run(ctx));
    return task;
}

async function settleRuntimeShutdownTasks(
    ctx: Context,
    tasks: ReadonlyMap<string, RuntimeShutdownTask>,
    names: readonly string[],
): Promise<void> {
    await Promise.allSettled(
        names.flatMap((name) => {
            const task = tasks.get(name);
            return task === undefined ? [] : [task.run(ctx)];
        }),
    );
}

async function runRuntimeShutdownStep(
    ctx: Context,
    step: string,
    handler: ShutdownHandler,
): Promise<void> {
    const startedAt = performance.now();
    ctx.log.info(`daemon:shutdown:step:start pid=${String(process.pid)} step=${step}`);
    const slow = setTimeout(() => {
        ctx.log.warn(
            `daemon:shutdown:step:slow pid=${String(process.pid)} step=${step} durationMs=${String(SLOW_SHUTDOWN_STEP_MS)}`,
        );
    }, SLOW_SHUTDOWN_STEP_MS);
    slow.unref();
    try {
        await handler(ctx);
        ctx.log.info(
            `daemon:shutdown:step:finish pid=${String(process.pid)} step=${step} durationMs=${String(Math.round(performance.now() - startedAt))}`,
        );
    } catch (error) {
        ctx.log.error(
            `daemon:shutdown:step:fail pid=${String(process.pid)} step=${step} durationMs=${String(Math.round(performance.now() - startedAt))} error=${shutdownErrorMessage(error)}`,
            {},
            error,
        );
        throw error;
    } finally {
        clearTimeout(slow);
    }
}

function shutdownErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message.replaceAll(/\s+/g, " ") : String(error);
}
