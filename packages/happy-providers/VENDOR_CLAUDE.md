# Claude Agent SDK transport

This package runs Claude through `@anthropic-ai/claude-agent-sdk`, while Rig remains the
owner of conversation persistence, tool execution, permissions, and the agent loop. The
provider intentionally uses Claude Code's inference, streaming, retry, replay, and native
compaction machinery without adopting Claude Code's native tools or security model.

## Reference behavior

The implementation is checked against:

- the installed Claude Agent SDK and its public `Options`, `SessionStore`, and SDK message
  types;
- the vanilla Claude Code source at `~/Developer/coding-assistant-sources/claude-code`;
- the native CLI trace in
  `tests/vendors/fixtures/claude-multiturn.json`;
- the real Rig-provider trace in
  `tests/vendors/fixtures/claude-provider-multiturn.json`.

Relevant vanilla sources include `src/QueryEngine.ts` for SDK messages and persistence,
`src/utils/conversationRecovery.ts` for transcript recovery, `src/services/api/withRetry.ts`
for retry behavior, and `src/services/compact/compact.ts` for native summaries and
`compact_boundary`.

## Runtime construction

The public `AnthropicProvider` selects the internal `ClaudeProvider` for Claude Code, OAuth,
auth-token, and API-key credentials; that implementation constructs `ClaudeSession.ts`. Each Rig
session receives a private UUID for the SDK's resume contract; the caller's Rig session ID remains
independent. Every run reconstructs the SDK transcript from the caller-supplied `SessionContext`
through `impl/createClaudeSessionReplay.ts` when a query is first created. Compatible subsequent
turns use the same streaming SDK query and subprocess, so the HTTP connection and prompt cache
remain live. Claude's filesystem transcript is not Rig's source of truth.

A turn is compatible when the context extends the previous one by tool results the bridge
answers, or by one message the prompt queue can deliver as a user turn: a user message, a system
notice, or an agent message. Any other suffix, such as a lone assistant message or a compaction,
rebuilds the query from the context. A context the replay cannot start from fails that run with
an error `done` event instead of throwing before the stream reports an outcome. Claude rejects a
conversation that ends with the model's own message, so a caller continuing a cut-off response
appends a durable system notice, which becomes the next prompt.

`impl/toClaudeSdkOptions.ts` deliberately strips the native Claude environment:

- `tools: []` disables native tools.
- `settingSources: []`, `skills: []`, `CLAUDE_CODE_DISABLE_CLAUDE_MDS`, and the related
  environment flags disable native settings, CLAUDE.md loading, bundled skills,
  attachments, and built-in agents.
- `extraArgs["disable-slash-commands"]` disables ordinary slash commands. It is omitted
  only for a native `/compact` request.
- `verbatimPrompts: true` marks ordinary user messages as caller-composed, preventing
  CLI slash-command dispatch and file-mention expansion. Native compaction alone sets it
  to `false` so the provider-owned `/compact` command remains executable.
- `settings.disableAllHooks: true` disables ordinary native configured command hooks.
  The SDK documents an exception for managed-policy hooks. Programmatic SDK hook callbacks
  are also a separate surface that this setting does not suppress; the provider does not
  register any.
- `permissionMode: "dontAsk"` prevents Claude Code from owning permission interaction.
- Native compaction alone uses `maxTurns: 1` and a closed prompt stream because `/compact`
  is a terminal SDK command; ordinary turns use the persistent prompt queue.

These settings are invariants. Enabling native tools or native permissions would bypass
Rig's shared `AgentContext` and permission boundary.

## System prompt and skills

The complete model-specific runtime prompts are assembled by Agent Base and its configured
features. The provider receives the already assembled instructions through `SessionContext`;
prompt files in this package are test assets, not runtime prompt sources.

`impl/toClaudeSdkOptions.ts` supplies the session instructions assembled by the agent host, and
nothing else. Skill metadata is ordinary caller-supplied prompt content that arrives that way,
so the provider composes nothing of its own.

Session `system` messages are not prompt content. `impl/createClaudeSessionReplay.ts` projects
each one onto a user turn wrapped in `<system-reminder>`, in the position the caller chose. This
matches how Claude Code delivers out-of-band notices, and it keeps a mid-conversation notice from
rewriting the cached prompt prefix. The only system-role message inside the conversation is the
one Claude Code writes itself, described under "First-prompt attachments" below.

The SDK adds its own small SDK identity and billing blocks on the final Anthropic request.
The Rig prompt remains a distinct complete system block; the provider golden fixture
captures the resulting full wire request.

Rig supplies skill name, description, source, and location as prompt metadata. It does not
enable Claude Code's expanded native skill runtime. Loading skill contents remains a Rig
agent-loop concern.

## MCP tools and schemas

The provider has no default tool catalog. The Rig agent owns Claude definitions one tool
per file under `packages/rig/sources/agent/tools/claude/`, converts them to `SessionTool`,
and supplies the exact set for each run. The same caller-owned set remains stable across
compatible model switches.

Independent model-specific golden definitions remain one tool per file under
`sources/vendors/claude/tools/`. They are test and trace-capture assets, not runtime
fallbacks. The parity tests compare their complete tool names and model-facing argument
shapes with the executable Rig tools, and compare changed contracts exactly.

`impl/toClaudeSdkOptions.ts` creates an in-process MCP server named `rig`. Its `tools/list`
handler returns each `SessionTool` description and TypeBox schema directly as MCP
`inputSchema`; there is no TypeBox-to-Zod rewrite. This preserves constraints such as
integer bounds, unions, descriptions, required fields, and `additionalProperties`.

The SDK receives:

- `allowedTools` containing `mcp__rig__<name>`;
- `CLAUDE_AGENT_SDK_MCP_NO_PREFIX=1`, so the model sees Rig-compatible unprefixed names;
- `tools: []`, so no native tool definitions are mixed into the request.

The MCP call handler waits on `ClaudeToolBridge`. Rig returns the emitted call to its own
agent loop, executes it through the shared permission boundary, and supplies the committed
result to that pending MCP call on the next run. The bridge keeps resolver and early-answer
maps keyed by tool-call ID, so either side may arrive first and every parallel call settles
exactly once. The SDK query stays alive throughout.

## Streaming and external tools

`ClaudeSession.ts` maps Claude streaming blocks into Rig events:

- text and thinking deltas become `text_delta` and `reasoning_delta`;
- signatures become `encrypted_reasoning`;
- tool-use starts, JSON deltas, and block stops become
  `tool_call_start`/`tool_call_delta`/`tool_call_end`;
- usage becomes `token_usage`;
- the terminal state is `tool_call`, `normal`, or `error`.

Rig persists the assistant tool call, executes it, and invokes the session again with the
corresponding tool-result message. On a live query, `ClaudeToolBridge` resolves Claude's
pending MCP request with text and image content and the same SDK process continues.
Reconstructed sessions retain `sourceToolAssistantUUID`, which lets vanilla Claude
associate results with their tool-use assistant.
Rig also preserves the tool result's `isError` bit through both the live MCP response and
the reconstructed Claude `tool_result.is_error` block.

Vanilla `conversationRecovery.ts` behavior is used only when a session must be reconstructed,
such as after a model or compaction configuration change. Normal tool continuation does not
interrupt or replay the query.

Multiple parallel tool results are grouped into one Claude user replay entry containing every
`tool_result` block and linked to the originating assistant. The next explicit Rig prompt
starts the next user turn.

## Multi-turn replay, images, and model switching

When nothing precedes the prompt, the SDK receives a fresh `sessionId`; the CLI refuses to
resume a session whose transcript is empty. Whenever the replay holds any history — including
system notices, which replay as reminder turns — `impl/createClaudeSessionReplay.ts` supplies
an in-memory `SessionStore` and `resume` ID. Deciding this by counting non-system messages
once dropped a compaction summary followed only by a system notice, and every leading notice
of a first turn. Stable UUIDs preserve parent ordering across a replay without writing a
Claude transcript to disk.

User messages and tool results may contain ordered text and base64 image blocks. Replay
maps them to Claude-native `text` and `image` content blocks. Claude Code refuses a whole
request before sending it when any image carries more than 5 MiB of base64 data ("Image base64
size (5.5MB) exceeds API limit (5MB)"). It shrinks a new prompt image itself but never one it
resumes from the transcript, and every rebuilt query replays the full history, so one such image
once failed every later turn at once. `impl/fitClaudeImages.ts` therefore projects every image
over 4.5 MiB of base64, in replay and in the live prompt, onto a copy bounded to 2000 pixels and
re-encoded, smaller and at lower quality in turn, until it fits. Copies are cached by content so
a rebuilt query sends the same bytes. Shrinking needs Bun's native image codec; an image that
cannot be decoded, or any image on another runtime, is sent as a short text note naming its size
once it exceeds the 5 MiB limit. The caller's history always keeps the original image. Live MCP
tool results stay untouched, since Claude Code downsizes those itself.
Assistant history includes every faithfully representable signed thinking block, followed by
text and tool-use blocks.
Each assistant content block is stored as a separate transcript entry with one shared API
message ID and an unbroken parent chain, matching Claude Code's native transcript shape.
This preserves thinking and parallel tool-use siblings when the SDK reconstructs a request.

The caller-owned Rig history remains authoritative and is never rewritten by replay. The
in-memory `SessionStore` ignores transcript entries appended by the SDK; it only observes a
native compaction summary as the explicit result of `compact()`. Claude's SDK may project
completed-turn thinking out of the outgoing API request when required by the active model or
trajectory. That request-time projection does not change Rig's supplied session context.

The bundled SDK and platform binaries are pinned together at `0.3.321` (Claude Code
`2.1.321`), the first version that lists Fable 5.2. The API itself refuses Fable 5.2 from older
clients: Claude Code 2.1.284 receives a 400, "Claude Code 2.1.284 does not support this model;
version 2.1.290 or newer is required." Unlike the older SDK used for the original provider
capture, SDK 0.3.251 and later retain signed thinking when reconstructing a session, including
model switches and compaction requests. The recreation test compares the complete cache prefix,
reasoning included. The original golden capture remains unchanged; its test explicitly expects
the retained thinking block on the two reconstructed requests, the first-prompt attachment
message described below, `thinking.display: "updates"` on adaptive requests, and the 2.1.321
summary rendering described under native compaction, and still compares every other field
exactly.

### Resume placeholder

When Claude Code resumes a transcript whose last message entry is user-role, its loader splices a
synthetic assistant turn, `No response requested.` with model `<synthetic>`, after it. Attachment
entries do not count as the end, so a history of only leading notices qualifies too. A replay ends
that way whenever the prompt continues from tool results ("Continue from the supplied tool
result."), when a notice or agent message is steered after tool results, after an unanswered user
message, after a compaction summary, and on a first turn preceded by notices. The model reads the
line as its own reply and apologizes for it or invents a mistake.

The pinned CLI offers no way to skip the insertion. The hidden `--reply-on-resume` flag reaches
the CLI, but only the interactive REPL passes it to the loader; the print-mode resume the SDK uses
never does, so the placeholder still appears. Moving trailing tool results into the prompt is
worse: the loader answers the now-unresolved `tool_use` with its own "interrupted" error result and
drops Rig's. The loader's other exits (the interrupted-turn auto-resume environment, deferred-tool
hook attachments, task notifications) belong to Claude Code's remote-worker machinery and would
mean fabricating entries.

The loader applies `resumeSessionAt` after that splice, though: it keeps the chain up to and
including the named entry. So whenever the replayed store entries, attachments aside, end on a user
entry, `createClaudeSessionReplay.ts` passes the last entry's UUID as `resumeSessionAt`, and the
placeholder is cut off before any request is built. Claude Code then merges that trailing user turn
with the prompt, so tool results and the continuation, steered notice, or next user message arrive
in one user turn. No extra request is made, and nothing is added to the prompt or to Rig's history.

Native `/compact` gets no anchor. Its request never carried the placeholder, and with an anchor the
compactor dropped every turn after the last assistant reply from what it summarized.

`tests/vendors/claudeReplayUserTail.test.ts` drives the real binary through each case (tool-result
tail, a notice steered after tool results, an unanswered user message, leading notices before the
first prompt, an ordinary replay, and compaction) and requires that no placeholder reaches the API
and that exactly one request is made. A Claude Code release that truncates before splicing fails
it instead of silently restoring the placeholder. The provider golden test expects the captured
post-compaction continuation, the one capture that shows the placeholder, without it and with the
summary and the next prompt as one user turn.

### First-prompt attachments

Claude Code 2.1.280 no longer folds the current-date reminder into the first user turn. On the
first prompt of a session it records four transcript attachments, an environment snapshot
(working directory, git repository and worktree flags, platform, shell, OS version), the model
identity (wire ID without the `[1m]` suffix, marketing name, knowledge cutoff), the session context, and the calendar
date. It renders the session context as a reminder at the start of the first user turn, or not at
all when it is empty, and the others as one `system`-role message placed directly after that turn.
The first cache breakpoint sits on that message. The rendering is model-dependent: models on the
CLI's lean prompt (Opus 4.8 onward, Fable, Sonnet 5.5, and Haiku 5.5) receive one merged
plain-text block,
while Sonnet 5 receives one `<system-reminder>` per attachment. The gate is on for every
first-party model from Opus 4.8 onward and has no environment switch for first-party accounts.

On resume the CLI renders whatever attachments the transcript holds in that same position and
appends an update at the end only when a stored value differs from what it computes now. A
transcript without them therefore gets a fresh copy appended after the last user turn, which
diverges from the live request at the second message and loses the whole cache prefix on every
rebuild, including resume after a daemon restart. `impl/claudeSessionAttachments.ts` computes the
same four values the way the CLI does, and the replay inserts them after the first user entry, so
a rebuilt session sends the same bytes as the surviving one. The CLI compares the structured
values, not any rendered text, so the model identity table there must match the CLI's catalog
for every curated model; `tests/vendors/claudeSessionRecreationCache.test.ts` proves that against
the real binary for each one. Capturing the CLI's own entries instead was rejected: the SDK
refuses a session store unless local persistence is on, and that would write Rig conversations
into the user's Claude configuration directory.

The session context holds the account's email address when the session runs on an account login (a
stored Claude Code login or an OAuth token), read from `oauthAccount.emailAddress` in the CLI's
`.claude.json`. With an API key, an auth token, or `ANTHROPIC_UNIX_SOCKET` it is empty, whatever
that file says. A replay that
recorded it as always empty lost the cache from the first message on for every account login: the
reminder was missing there, and the CLI appended it to the last turn instead. The replay reads the
address again for each rebuild and hands it only to the CLI, which reads the same file and sends the
same reminder itself, so it is never stored in Rig's history.

The shell in the environment snapshot is the one the CLI runs commands in, always a zsh or bash, by
its file name. A different login shell follows it, as in `zsh (login shell: fish)`; naming the login
shell alone broke the prefix at the second message for everyone who uses fish.

One difference remains: the CLI replaces a very large tool result with a short preview when it
arrives live, and a replay sends the full result. The prefix up to that result still matches.

The date attachment is the local calendar date at replay time, as it is in the CLI. A session
rebuilt after midnight therefore differs from the one it replaces; the CLI itself reports a
changed date on a long-lived query, and the one-hour cache lifetime makes the difference moot.
"Local" means the CLI's local zone, which follows the `TZ` in the environment the session starts
it with, not this process's zone. Computing it in this process's zone made a replay started with
`TZ=UTC` from Los Angeles record yesterday's date for the seven hours after UTC midnight, and the
CLI appended "The date has changed" to every rebuilt request. Like the CLI's runtime, an empty or
unresolvable `TZ` means UTC.

The working directory in the environment snapshot is the one the CLI sees after it starts, with
links resolved: started in `/tmp/x` on macOS, it reports `/private/tmp/x`. A replay naming the
path as configured makes the CLI append `Primary working directory: /private/tmp/x (was /tmp/x)`
and loses the prefix, so the session resolves a configured `cwd` before using it for both the
query and the replay. Claude Code reads its working directory on startup, so callers pass an
empty private folder; left unset, it runs in the caller's own directory, which for a desktop
daemon can be `/`.

A run-level model overrides the active model and is retained for later turns and
compaction. Replay serializes historical assistant entries with the currently selected
model because the SDK entry type requires a model; the actual next request uses the
selected model. The real provider trace switches from Opus to Sonnet and verifies the
selected prompt and stable caller-owned tools on the wire.

Curated million-token Claude models explicitly select the SDK's `[1m]` suffix, including
Fable 5.2, Fable 5.1, Opus 5.5, and Sonnet 5.5. SDK 2.1.251 accepted `claude-fable-5-1` on the wire
without having that exact model in its local context catalog. Without the suffix its continuation
guard assumed 200k, so a successful response reporting 235k tokens made the next request fail
locally before Rig's 400k compaction threshold. Native `/compact` bypasses that ordinary inference
guard; manual compaction succeeding does not prove the continuation limit is configured correctly.
Claude Code 2.1.321 strips the suffix before naming the model: every model's identity carries the
bare ID and plain display name, such as "Opus 5.5" and `claude-opus-5-5`, where 2.1.284 rendered
"Opus 5.5 (1M context)" and `claude-opus-5-5[1m]`.

SDK results with `subtype: "success"` can still carry `is_error: true`. Their result text is
an error diagnostic, never an assistant answer. Emit only the terminal failure for these
results, and classify prompt-length failures with the existing `context_overflow` error kind.

## Retries

Vanilla Claude Code retries retryable transport and API failures before producing a final
result. Its default is ten retries and it emits SDK `system/api_retry` messages containing
the attempt, maximum, delay, category, and HTTP status.

Rig sets `CLAUDE_CODE_MAX_RETRIES` from the shared inference retry budget, whose default is ten,
overriding inherited values so provider behavior is stable and follows live configuration.
`impl/toClaudeRetryEvent.ts` converts each native
retry notification into a Rig `retrying` event. Those retries remain inside Claude Code, avoiding
duplicate tool or session effects. Since 2.1.321 Claude Code also refreshes an OAuth token the API
rejects with a 401 and resends the request once, before any output, even when the retry budget is
zero; that recovery is native and not counted against the budget.

Claude Code can instead terminate with a synthetic server error when a stream breaks after output
has begun. Rig recognizes that specific incomplete-response result, rolls the open event block
back, recreates the private SDK query, and retries against the same caller-owned context. Recreated
queries receive only the retries left in the shared budget, so this recovery cannot exceed the
configured limit or commit partial text and tool-call events twice.

## Native compaction

`ClaudeSession.compact()` appends either `/compact` or `/compact <retention instructions>`
to the reconstructed context and temporarily enables slash-command handling. This invokes
Claude Code's native compactor, not a Rig-authored summarization request.

The SDK persists the native `isCompactSummary` entry into the in-memory `SessionStore` and
emits `compact_boundary`. The provider requires both successful boundary completion and a
non-empty persisted summary. It then returns replacement Rig context containing the
initial messages plus Claude's native summary. A failed native status, missing summary,
tool call, or cancellation leaves the original context active.

For this local slash command, the SDK's terminal `result.usage` is zero even though the
compaction made a real inference request. The same result's `modelUsage` map carries the exact
input, output, cache-read, and cache-creation counts from that request. Its keys may use the
resolved model name instead of the requested alias, so the provider aggregates every entry into
the completed compaction usage.

Claude Code 2.1.321 renders a native summary with a reminder naming the tools used before it, a
`Summary:` label, and a closing note that the messages after it were kept verbatim. When a
compaction reply has no `<summary>` tags it asks the model once more with a stricter instruction,
so test servers answer summary requests with tagged text, as real models do.

The provider fixture covers custom retention instructions and post-compaction continuation.
`tests/claude.live.test.ts` separately covers real native compaction without custom
instructions.

## Credentials and lifecycle

Before spawning Claude, `impl/toClaudeSdkOptions.ts` removes
`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, and `CLAUDE_CODE_OAUTH_TOKEN` from the inherited
environment and sets exactly the selected credential. This prevents a stale host
credential from taking precedence.

The provider also removes `CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR` and the inherited Bedrock,
Foundry, and Vertex backend selectors. This prevents host configuration from silently
changing the selected Claude transport.

`claudeSdkPrivacyEnvironment.ts` carries the original Rig privacy environment and the
package-level compaction constraint. It disables Anthropic and standard OpenTelemetry
exporters, prompt/tool-content logging, enhanced telemetry, Perfetto tracing, error and
feedback reporting, surveys, updater and plugin-updater traffic, and nonessential Claude
traffic. The complete environment is applied both to the SDK subprocess and to
`settings.env`; inherited values cannot re-enable these paths.

`DISABLE_AUTO_COMPACT=1` prevents Claude Code from compacting autonomously. Rig deliberately
does not set `DISABLE_COMPACT`, so an outer-loop request can still invoke native manual
`/compact`.

The same environment forces `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`,
`CLAUDE_CODE_ENABLE_AWAY_SUMMARY=0`, and `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1` so inherited
settings cannot enable Claude's automatic memory, away summaries, or advisor tool.

Rig abort signals immediately stop the active turn, close the prompt queue, MCP bridge, SDK
query, and subprocess, and rotate the private SDK session ID. The next prompt therefore starts
a fresh Claude SDK session instead of resuming a query that may still be waiting for tool
results. The listener is removed on normal completion, error, synchronous query-construction
failure, or cancellation. The same resources are also closed by `destroy()`, or when model,
effort, tools, prompt, or compaction mode changes.

A child using a stored Claude Code sign-in renews it itself: it spends the refresh token at the
token endpoint, then saves the new pair. The SDK stops a closed child with SIGTERM two seconds
after closing its input, so a stop landing between those steps used to leave a spent refresh
token in the store. The next renewal by any process was refused, and Claude Code then cleared the
sign-in shared by every session on that account until the person signed in again.
`impl/spawnClaudeCodeChild.ts` therefore spawns these children and holds every stop of one child
while that child is renewing. Claude Code names the holder of `.oauth_refresh.lock` in
`.oauth_refresh.lock.owner`, so a lock held by the terminal `claude` or another session does not
delay the stop; until the record names a holder, the child is assumed to be it. The stops of one
child share a single wait of 32 seconds, Claude Code 2.1.321's 30-second token request timeout plus
a margin. Claude Code touches a held lock every five seconds, so a lock untouched for ten seconds
counts as abandoned. The wait uses unreferenced timers and never delays daemon exit; a child left
behind still saves its renewal and exits once it sees its input closed. Tokens Rig passes in are
never renewed by the child, so those children use the SDK's own spawn. The Claude Code harness
spawns its children the same way and also defers its process-tree stop with
`afterClaudeCodeRenewal`.

## Trace and test coverage

`tests/vendors/captureClaudeTrace.mjs` captures vanilla CLI behavior with real inference,
native tools and skills, model switching, and native `/compact`. It is a reference for
Claude Code behavior, not a Rig-provider replay.

`tests/vendors/captureClaudeProviderTrace.ts` runs the real `ClaudeSession` through a local
forwarding proxy and records actual Anthropic requests and SSE responses. Its scenario
covers a Rig MCP tool call, external tool result, another turn, model switch, native
compaction with retention instructions, and post-compaction continuation.

`tests/vendors/claudeGolden.test.ts` replays the provider fixture through the real SDK and
compares every normalized request body exactly. Dynamic IDs, paths, timestamps, signatures,
and the SDK current-date reminder are normalized. `tests/claudeSession.test.ts` covers
message mapping, retry events, credential isolation, abort cleanup, images, models, and
plain/custom compaction. `tests/claude.live.test.ts` verifies real inference, complete
system prompts and schemas, model switching, both compaction forms, and continuation.

## Adding a new Claude model

Fable 5.2 needed every step below. Each one is a separate decision; none follows from another.

1. **Claude Code version.** Find the first Claude Agent SDK release whose bundled CLI lists the
   model (search the platform binary for its wire ID and read its catalog entry: context window,
   max output, default effort, capabilities). The API may refuse older CLIs outright, as it did
   Fable 5.2 below 2.1.290. Bump `@anthropic-ai/claude-agent-sdk` and all eight platform packages
   together, raise the minimum in `tests/resolveClaudeCodeExecutablePath.test.ts`, and run the whole
   provider suite against the new binary and against the old one: every failure that appears only
   on the new binary is a Claude Code behavior change to understand and record here, not to patch
   around.
2. **Wire ID.** Add the model to `impl/resolveClaudeModelId.ts` with the `[1m]` suffix and to
   `CLAUDE_MODEL_IDENTITIES` in `impl/claudeSessionAttachments.ts` with the CLI's display name and
   knowledge cutoff, then add it to the recreation-cache test so a rebuilt session keeps its cache.
3. **Publish this package**, then move every consumer to the new version in one change (see the
   root `AGENTS.md`).
4. **Catalog.** Add the model to `agentCatalog.ts` in `happy-agent-modules`: a `MODEL_CONTEXTS`
   entry (context window, 400k auto-compact for 1M models) and a `CATALOG` row. Offer `off` only if
   a raw request with disabled thinking succeeds. The first row per provider is that provider's
   fallback default as well as the top of its picker; placement is the person's call (they put
   Fable 5.2 first). `happy-agent-base/sources/models.ts` is frozen and is not part of this.
5. **Bedrock.** AWS often ships a Claude model on Bedrock the same day, and Anthropic's own docs do
   not say so. Check AWS's model card
   (`docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-<model>.html`) for the
   model ID, endpoints (Runtime, Mantle, or both), geo and global profiles, and any data-retention
   opt-in. Then probe a configured Bedrock account live: `aws bedrock list-foundation-models` and
   `aws bedrock list-inference-profiles` in its region and in `us-east-1`, plus one request on each
   route. Never conclude "not on Bedrock" without that probe; Fable 5.2 was first left off
   Bedrock on Anthropic's docs alone and had to ship in a follow-up release. When it is there, add
   the model to `resolveBedrockModelId.ts`, `resolveAnthropicBedrockModelId.ts`,
   `BEDROCK_RESOLD_MODEL_IDS`, the transport default and `BEDROCK_MANTLE_REGIONS` in
   `agentCatalog.ts`, and the table in [VENDOR_ANTHROPIC_BEDROCK.md](VENDOR_ANTHROPIC_BEDROCK.md).
   A model that needs an account opt-in must not become the Bedrock fallback default.
6. **System prompt.** Capture the CLI's own `claude_code` preset prompt for the wire ID through a
   loopback server (the API is never contacted), write it to
   `systemPrompt/prompts/claude/claude_<model>_system_prompt.ts`, and map it in
   `systemPrompt/impl/systemPromptForModel.ts`. Follow the porting rules in
   [`systemPrompt/AGENTS.md`](../happy-agent-modules/sources/systemPrompt/AGENTS.md): `{{identity}}`
   first, and no Session-specific guidance, Memory, Environment, hooks, games line, or token-count
   text. A missing mapping silently falls back to the generic prompt.
7. **Other model lists.** Add the model to `CLAUDE_TOOL_SEARCH_MODELS` in
   `toolDiscovery/ToolDiscoveryModule.ts`. Check `providerScan/ProviderScanModule.ts` (verification
   model), `auto/impl/reviewerModelForAgent.ts` (it matches `anthropic/opus-` and
   `anthropic/fable-` prefixes), and the gym catalog assertion in
   `happy_api_environment_onboarding_usage_matrix.test.ts`.
8. **Usage meters.** Send a real request and read every `anthropic-ratelimit-unified-*` header and
   the OAuth usage endpoint. A new window name (as `seven_day_fable` once was) needs parsing in
   `claudeUsageFromRateLimitInfo.ts` and `fetchClaudeProviderUsage.ts`; Fable 5.2 added none.
9. **Tools.** Read the model's "what's new" page for removed tool versions, tool-choice rules, and
   beta headers, and the Claude Code changelog for built-in tool changes. Happy runs Claude Code
   with only caller-owned MCP tools and ToolSearch, so most CLI tool changes do not reach it.
10. **Live test** on at least two existing accounts: a plain answer, a tool round trip, and the raw
    parameter checks (disabled thinking, each effort, forced tool choice). Never create logins.
11. **Benchmarks.** The happy.engineering benchmarks page is a separate task with its own evidence
    rules; adding a model does not update it.

## Intentional limitations

- Rig owns persistence; native Claude transcript files are not authoritative.
- Rig owns all tool execution and permissions; the SDK MCP handler only waits for the
  result committed by Rig.
- Claude Code settings, CLAUDE.md, attachments, native agents, and native skills remain
  disabled.
- Each Rig run returns one terminal outer-loop state. A compatible sequence of runs shares
  one live Claude SDK query and subprocess.
- The provider does not reproduce every Claude Code UI, hook, plugin, IDE, or local-command
  feature.
- Provider model catalogs are curated elsewhere in Rig; the SDK is not used for model
  discovery.
