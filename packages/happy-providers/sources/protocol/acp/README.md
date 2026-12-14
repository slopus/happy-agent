# ACP protocol

Drives a foreign coding agent — unmodified Claude Code, Codex, Antigravity, or any other agent
with an [Agent Client Protocol](https://agentclientprotocol.com) server — as an ordinary
`BaseProvider`. The agents themselves are in [`vendors/foreignAgents`](../../vendors/foreignAgents/README.md). Agent Base keeps the durable transcript, queue, steering, permissions, and Happy's
own tools; the foreign agent keeps its own loop, prompts, native tools, and context.

```text
Agent Base ── run(context) ──▶ AcpSession ── ACP over stdio ──▶ adapter ──▶ foreign agent
     ▲                            │  ▲                                            │
     │   text / reasoning         │  │ MCP (loopback HTTP, random path + token)   │
     │   own tool calls (server)  │  └──────────── AcpToolBridgeServer ◀──────────┘
     │   Happy tool calls ◀───────┘                 Happy's tools, executed by Agent Base
```

## Who owns what

- **The foreign agent's own tools** (shell, edit, browser, its subagents) execute inside the
  agent. Each call is reported as a provider-owned server call (`server: true`) and settled inside
  the same response; Agent Base never executes it.
- **Happy's tools** reach the agent through an MCP server on loopback. When the agent calls one,
  the response ends with that call (`done: tool_call`); Agent Base executes it under the ordinary
  permission and tool loop, and the next `run` answers the still-open MCP request and keeps
  draining the same foreign prompt.
- **Session truth.** Happy's history is canonical for people and for every other provider. The
  foreign session is a cache of it. `acpSessionStore` records, per Happy agent, which ACP session
  continues the conversation and a fingerprint of the input prefix it has seen. A run whose
  prefix matches sends only new input, restoring the ACP session with `session/resume` or
  `session/load` after a restart. Anything else — compaction, a provider switch, an edited
  history, a lost session — opens a new ACP session and replays Happy's instructions and
  transcript into its first prompt.
- **Permission.** The agent's own permission is mapped onto its config options by the vendor
  profile, and the agent's own reviewer decides what it does without asking. An ask about a call
  of a bridged Happy tool is allowed in every mode, because Happy decides that call under the
  conversation's own mode, sandbox and reviewer when it runs. The ask is recognized by
  `happy/bridgedCall` metadata from a first-party driver, or, for Antigravity, by the operation's
  own `name` and never its title: `call_mcp_tool` of kind `execute` with exactly
  `{ ServerName: "happy", ToolName, Arguments }` and agy's notes as input (since 0.0.66; 0.0.65
  recognized only the metadata, which Antigravity never sends), or `mcp_happy_<tool>`. An action
  of the agent's own with Happy-looking input or title is not a Happy call;
  an ask about `call_tool` is judged as the tool it names, and one that only reads a description
  passes. Other `session/request_permission` asks are answered from the Happy mode: Read only
  refuses, Full access allows, and otherwise the turn environment's `askPermission` decides: in
  Auto Happy's own reviewer first, else the person, offered Allow for this session only when the
  agent offers `allow_always`. A refusal may carry a reason, sent back in the response's
  `happy/refusalReason` metadata for a first-party driver to tell its model. Stopping the turn
  withdraws the question and answers the agent `cancelled`. New sessions carry the never-reviewed
  Happy tool names in `happy/approvedTools` metadata so a first-party driver can approve them in
  advance.
- **System prompt.** An agent that takes system-prompt text in a session's `_meta` sets
  `systemPromptMeta` in its profile. Happy's instructions and `acpToolGuide`'s guide to its tools
  (tools not marked `defer` in full with their parameters, deferred ones as one line each) are
  then sent that way on every new, resumed and loaded session instead of in the first prompt.
  Notices Happy adds later still reach the agent only inside a prompt, as `<system-reminder>`.
- **Tool schemas.** The bridge drops string `pattern` keywords from the schemas it advertises:
  Antigravity validates them with Go's regex dialect and rejects its whole toolbox on one it
  cannot compile. Agent Base still validates every call against the full schema.
- **Tool budget.** An agent that hands its model only part of a large toolbox, or only tool names,
  sets `toolDeclarationBudget` in its profile. The bridge then declares the tools not marked
  `defer` first and the rest after, each smallest first, within the budget, and always one
  `call_tool` naming whatever was left out; `call_tool` with only a name answers any tool's
  description and schema, and with arguments it reaches Agent Base as a call of the named tool.
- **Compaction.** ACP has none. `compact` asks the agent for a handoff summary and the next run
  starts a new ACP session from it.

A consumer stops reading at `done`, so a session commits its record and settles its turn
before yielding the terminal event.

## Turns the agent starts on its own

Claude Code starts a turn by itself when a background command it started finishes, after the prompt that started the command has already ended. An agent that does this announces the turn with the `_happy/turn_started` extension notification and ends it with `_happy/turn_ended` (`AcpConnection.ts`); agents that never send them behave as before. The session keeps what such a turn reports in a live turn of its own and calls the turn environment's `wake` once with a hidden system notice (`ACP_SELF_STARTED_NOTICE`). The run that notice starts takes the turn over and shows it; so does any other run that comes first, which hands its new input to the turn like steering. The notice only starts a run: it is never sent to the agent or counted as input the foreign session consumed. A notice whose turn is gone — already shown, or lost with a daemon that restarted — ends its run empty without prompting the agent. Compaction waits for such a turn to end, so its summary request is not answered by the turn's own output. The ACP connection does not hand notifications to the client in the order the agent sent them, so updates that arrive while no turn is live are held (up to a bound) for an announcement that follows them, and the end of such a turn is applied a moment after its notification arrives.

## Work the agent keeps running after its turn

An agent may keep work going after its turn ends: Claude Code's background commands, monitors, subagents and workflows run on inside its process. An agent that does this sends the `_happy/background_work` extension notification (`AcpConnection.ts`) with how many such tasks run now, each one replacing the last; agents that never send it report none. The session passes each new count to the turn environment's `backgroundWork`, the environment of the latest run, since the count changes between turns as much as during them. That work belongs to one foreign session in one agent process, so the session reports 0 once either is gone or replaced: the agent exits or is stopped, a new session is opened or restored, compaction leaves the session, or the Happy session is destroyed.

## Steering and stop

A foreign agent runs its own loop, and to Agent Base one foreign turn is a single long response.
Agent Base raises `SessionRunRequest.steered` when it accepts steering while that response is
streaming. The session then ends the response with `done: normal` so Agent Base can deliver the
steered input on the next run, and what happens to the running foreign turn depends on the
connection:

- **Steerable connections** (the first-party Claude and Codex drivers implement
  `AcpAgentConnection.steer`) keep the turn running. The next run hands the new input to the live
  turn and keeps draining it.
- **Plain ACP agents** have no mid-turn input, so steering interrupts: the turn is stopped exactly
  as below and the next run sends the steered input to the restored session.

Either way the client shows plain steering; there is no separate "stop and steer".

Stop means stopped. Agent Base stops a response by returning its iterator, so `run` returns an
iterable whose `return` aborts the turn at once, even while the agent is silent inside a long
command. The session sends `session/cancel`, records that the agent saw the stopped input, waits
briefly for the prompt to end, then ends every process group in the agent's tree; agents leave a
cancelled command running, and some run each command in a group of its own. The next run starts
a new agent process and restores the same foreign session, sending only what is new.

A prompt the agent's service refuses as too many requests before the agent says anything is sent
again after 3, 10 and 30 seconds, with a `retrying` event each time. Agents retry only for a
moment themselves, and bursts — several sessions on one account, or a restarted agent's first
request — clear within seconds. Only a prompt the agent has reported nothing on is resent, a
stop ends the wait as a cancellation, and steering ends it without resending: the agent never took
the refused prompt, so the next run sends it once, together with the steering. A 429 that names a
quota, usage, weekly or session limit, or a reset hours away, is not retried.

## Connections and models

`AcpProvider` talks to an `AcpAgentConnection`. By default that is a spawned ACP server
(`impl/acpConnectionSpawn.ts`); a vendor can supply `connect` instead and drive the agent through
its own typed API, presenting it as the same ACP surface. `acpDiscoverModels` opens a throwaway
session and reads the agent's model selector, so the catalog lists the models the installed agent
actually offers. A profile option may name an ACP `category` instead of an exact ID, for agents
that call their model selector something else.

## Files

- `AcpProvider.ts` — the provider and the profile contract a vendor fills in.
- `AcpSession.ts` — one Happy conversation inside one foreign session.
- `AcpConnection.ts` — the connection contract shared by spawned adapters and typed drivers.
- `acpDiscoverModels.ts` — reads an agent's live model selector.
- `impl/acpConnectionSpawn.ts` — process start and the ACP handshake.
- `impl/processTree.ts` — ends every process group in an agent's tree on stop.
- `impl/acpConfigOptions.ts` — reads select config options, including their `_meta`.
- `impl/AcpToolBridgeServer.ts` — the MCP bridge for Happy's tools.
- `impl/acpToolGuide.ts` — Happy's tools written out for an agent's system prompt.
- `impl/acpResponseEvents.ts` — ACP `session/update` → Happy session events.
- `impl/acpPromptFromMessages.ts` — Happy messages → ACP prompts, including replay.
- `impl/acpSessionStore.ts` — the durable join between a Happy agent and its ACP session.
- `impl/acpCompactWithAgent.ts` — summary-based compaction.
