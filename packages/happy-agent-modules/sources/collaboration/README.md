# Collaboration

Lets one agent put another to work.

```ts
const abort = new AbortModule(compute);
new CollaborationModule(config, abort, history, compute);
```

The module takes Config, Abort for transactional descendant-tree cancellation, History for
durable creation presentations, and Compute to release an archived collaborator's machine,
then reaches the rest of the runtime through the `AgentSystemRef` it is handed at `beforeStart`.
`features.cross_workspace`, enabled by default, controls whether a known Agent ID may route a
message outside direct collaboration ancestry.

## How it works

Agents are actors. Each one already has a durable inbox, a stable identity, and a parent, and all
three belong to Agent Base. So this module keeps almost nothing: no tables, no roster. Every
question it answers is asked of the agent collection, and every message it sends goes into the
recipient's real inbox. The single exception is one note in the run store, holding the last thing a
running model said so it can be reported when that run ends.

That is the whole design, and most of what this module used to contain was a second, worse copy of
things the runtime already does.

### How agents text each other

`send_agent_message` calls `AgentSystemRef.steer` in both directions. A creator's follow-up steers
its collaborator, and a collaborator's reply steers its creator, so either recipient incorporates
the message after its current response and complete tool batch. The message ID is the sender's own
durable tool-call ID, so a retried tool call delivers the same message rather than a second one —
Agent Base settles that, not this module.

The recipient's model only ever sees text, so the delivered message names its sender:

```
Message from agent a3f2:

Review the parser change.
```

That name is the address. Answering is not a separate operation: the recipient calls
`send_agent_message` back to the agent the message came from.

People see the message too, in the recipient's conversation, before they open it. The tool
therefore requires a one-line `explanation` of what the message is, and delivery stamps it on the
message's metadata as `senderAgentExplanation` beside `senderAgentId`. A created collaborator's
opening task uses the creation's title, when it fits on one explanation line. The automatic
settlement report carries a fixed one saying whether the collaborator finished with an answer or
stopped.

Every agent's own address is stated in the module's instructions, and its creator's address is
rebuilt every turn from `parentOf`:

```
Your Agent ID is b7c1.
When a file you mention will be read outside your own chat (...), link it as
[Foo.tsx:42](happy://agents/b7c1/files/<path from your workspace root>#L42-L50), ...
You were created by agent a3f2. When you stop working, only your final message is reported to it
automatically; nothing you wrote earlier, including text between tool calls, reaches it. Make that
final message complete: the whole result, what you verified, and anything still open. Use
send_agent_message only when it must hear something before then.
```

That matters because the `Message from agent ...` line ages out of history on compaction, while the
relationship does not — an agent that could not name its creator would have no way to answer it.
Nothing is stored to make this work; the ancestry is read from the agent collection each turn.

The collaborators an agent created are not in its instructions, because that list changes in the
middle of a turn and the system prompt must not. They arrive as a system notice in the
conversation, read from `childOf`:

```
Collaborators you created: b7c1, b7c2. Each reports back with only its final message when it
finishes, and that report wakes you, even when you are idle; you do not see its intermediate
messages.
```

The history's own store remembers the list it was last told. A changed list is told again with the
next message the agent receives; the turn that created a collaborator already has its ID from the
tool result. Compaction empties that store, so the list is told again before the next inference,
which is what keeps the addresses available after the tool results that carried them are gone.
Collaborators are listed in ID order, because the collection's own order differs before and after
a restart and the same list must not read as news.

The Agent ID also addresses the agent's files. A bare `path:line` is read against the reader's own
workspace, so a file mentioned in a message, a report, or a relay from another workspace is written
as a `happy://…/files/…` link through the agent (or a workspace) instead, as API.md specifies
under "File links". Links received from other agents, in either the `happy://` or the API's
`happy-file://` form, are copied unchanged.

### A collaborator's answer comes back on its own

Nothing waits, so a creator would otherwise depend on the model remembering to report — and a model
that has stopped working is no longer following instructions. The runtime closes that gap instead:
when a collaborator's loop settles, the module sends its creator whatever the collaborator said
last, verbatim.

```
Collaborator b7c1 finished working. Its answer follows, verbatim.

The parser change looks correct, but it drops the trailing newline case.
```

A run that said nothing still reports that it stopped. A hard stop may be settled after a restart,
when the process no longer retains the original error; reporting the stop ensures the creator never
waits for an answer that cannot arrive. A run explicitly interrupted by its creator is different:
the interrupt result already tells the creator what happened, so settlement sends no automatic
report and never relabels the child's last progress update as a finished answer.

A run that _failed_ is not silent, though. It stopped for a reason, and that reason is reported in
place of the answer:

```
Collaborator b7c1 stopped without answering. It failed with, verbatim.

You've hit your Codex usage limit on the ChatGPT Pro plan. Try again at Aug 19, 2026, 11:30 PM.
```

Nothing waits for a collaborator, so a failure that reported nothing would leave its creator
expecting an answer that can never arrive. The reason is also what decides whether to retry, to send
the work to a different model, or to give up, and the creator can discover it no other way. The
reason comes from the settlement itself: every run settles, failed ones included, and the settlement
carries the failure that ended the run — including one thrown out of the loop, which the
conversation could never record. A run that recovers and goes on to speak settles without a failure,
so it reports what it said rather than what it survived.

When settlement has no retained reason and the collaborator said nothing, the creator receives the
short terminal report `Collaborator b7c1 stopped without answering.` instead.

The message is tagged
`collaboration.kind = "subagent_report"` with the collaborator's `fromAgentId`, which is what a
presentation layer keys on to render it as a notice rather than as an agent talking. It is sent
under the settlement's own identity, so a retried report is the same message rather than a second
one.

The last thing the model said is kept in the **run store** while the run is in progress — the only
state this module keeps. A tool call forgets it, because text followed by a tool call is progress
rather than the final message; only text after the run's last tool call is ever reported. That
store exists only for the duration of a run and is erased by the transaction that settles it.

Reading it and delivering the report both happen inside that settling transaction, which is what
makes the report reliable. The report uses `steer`, so an active creator receives it after its
current response and tool batch instead of waiting until the creator would otherwise stop.
`steer` composes with an outer storage transaction: the queue entry is written in it, an idle
creator is loaded to receive it, and the run that reads it starts only once the transaction
commits. So the collaborator has stopped and its creator has been told, or neither is true. If the
delivery fails, the settlement rolls back with it and the run stays recorded as unfinished, so the
report is made again the next time it settles rather than being lost.

### Messages are asynchronous, always

Nothing here waits. There is no `wait_for_reply`, no reply obligation, and no record that an answer
is owed. A message is delivered and the sending agent carries on with its turn. Messages in either
direction steer an active recipient after its current response and complete tool batch. The
message joins the recipient's active run rather than ending it, so the recipient's conversation
shows it inside the turn already going; only a person's steering opens a new run.

This is what makes the module small. A synchronous request/response would need the answer to reach
an agent that is parked inside its own tool call — which its own run loop cannot deliver, because
that loop is busy running the tool that is waiting. Every mechanism that used to exist here
(obligations, a doorbell, a message log, retention) existed to work around that one problem.

### Who can reach whom

Direct ancestry, read from `parentOf`, is always allowed. An agent may message the collaborators it
created and the agent that created it in both directions, which is what makes an answer an ordinary
message.

When `features.cross_workspace` is enabled, an agent may also message any existing agent whose
unguessable Agent ID has been shared with it. Agent Base resolves that ID from its own durable
collection, so this needs no second roster and works for roots in different workspaces. The prompt
states the current agent's own ID and explains the routing rule. Unknown IDs are refused. This
broader access applies only to messaging; interruption remains direct-ancestry-only. A bot's
settings can narrow it for the bot's agents: a bot kept inside its own tree lets them message only
agents of that tree, and they are not told about cross-workspace messaging. No bot setting enables
it when `features.cross_workspace` is off.

### What a collaborator runs on

Chosen on the message that starts it working; only its creator may switch the model later.

`create_agent` creates the agent and sends its opening task in one call, because that first message
is the only place a model, effort, provider, service tier, and permission mode can be expressed —
`AgentCreateOptions` carries no selection. A later message carries a selection only when the agent
that created the recipient directly asks for a switch, and it never carries the sender's permission
mode, so nobody can widen a collaborator's permissions by talking to it.

`send_agent_message` takes optional `model`, `effort`, `harness`, `provider`, and `serviceTier`;
`model` and `effort` come together. They switch a direct child — a collaborator or a subtask — and
are refused for any other recipient, cross-workspace ones included, before anything is delivered.
The choice resolves exactly as `create_agent`'s does, with the sender as creator, and the message
carries it the way a person's message carries their composer selection: stamped as the message's
`mode`, recorded as the recipient's `lastMode`, and applied by Agent Base when the recipient
consumes the message, after its current response and tool batch. An incompatible model resets the
context and receives the Model switch module's notice. The recorded permission mode is the
recipient's own `lastMode` one; a recipient that never ran starts no wider than the sender. The
service tier is sent as `null` when none is chosen, so a switch leaves priority service the way a
person's message without a tier does.

The permission mode is the creator's own persistent mode, read from the module scope the tool is
built with, so Full access an Auto review lends one call never counts. `read_only: true` hands the
collaborator Read only; `full_mode: true` asks for Full access and is refused unless the creator is in
Full access; both together are refused. The check runs before the spawn presentation is recorded
or anything is created. Direct module callers pass `creatorPermissionMode`; without it they get
the product default. A first message to a conversation that has never run, such as a task seeded
with an initial mode, starts it no wider than the sender's mode.

The requested selection is validated against the live `AgentSystemRef.models` filtered by each
provider's `include_subagent_models` and `exclude_subagent_models` before anything is created, so a
model the collection does not offer to subagents is refused rather than reaching a provider. The
same filtered list is rendered in the model-facing tool description. When the call omits
`provider`, the tool uses its creator's current provider if that provider serves the requested
model; otherwise an unambiguous model route is still accepted and an ambiguous one is refused.
Direct workflow creation passes through the same validation.

Before `create_agent` creates its child, it resolves the exact provider/model pair and writes
`agent_spawn` with the catalog name to the original History tool-call record. History publishes
that committed presentation through the API's ordinary message update. The child's ID is added
only after creation and initial-task delivery succeed. A replay reads the retained identity,
including its original catalog name, instead of relabeling history from today's catalog. Failed
creation keeps the resolved model but never fabricates a successful child ID. Workflow-owned
creation has no `create_agent` call to present and continues through its own operation.

`max_collaborators` in `[settings]` controls how many collaborators created through `create_agent`
the nearest subtask or top-level bot or task retains across all branches and defaults to 10; each
task, bot, and subtask has its own limit. Collaborators are durable, so completed agents still
count until archived; `send_agent_message` continues one with its context intact. Its creator archives a collaborator with `archive_agent` once its work is done, or when its
provider stopped working and switching its model with a message does not help. An archived
collaborator no longer counts; the collaborators below it are not archived and still count.
At the limit, `create_agent` fails with the same plain error in every permission mode. The error
names the counted collaborators and the limit, points to `archive_agent` and `send_agent_message`,
and tells the agent to ask the user to raise `max_collaborators` under `[settings]` in the user
`happy.toml`, whose full path it gives. Parallel tool calls share one serialized check and cannot
race past the configured limit.
Workflows call the module operation directly instead of going through the tool and remain under the
workflow system's separate call limit. Workflow metadata is an explicit tree boundary, so those
agents do not consume their owning agent's tool budget; if a workflow agent itself calls
`create_agent`, it receives a fresh tool budget rooted at that workflow agent. A subtask is the
same kind of boundary: the collaborators created under it draw on its own budget, never on its
bot's, task's, or parent subtask's, and theirs never on its. A subtask itself is not a collaborator
and never counts, so a bot or task may have any number of subtasks. Subtask nesting is limited
separately by the subtasks module.

`max_collaboration_depth` in `[settings]` controls `create_agent` ancestry and defaults to three
agents including the root: root, child, and grandchild. A subtask is the root of its own
collaborators, so a second-level subtask's collaborator sits at the same depth as one created by
the bot or task.
Direct workflow creation is excluded because workflows enforce their own limits.

A collaborator inherits its creator's environment and module configuration, and the `title` the
call gave it is written to the agent's **real** `AgentMetadata` — not to a record of this module's
own — so whatever shows a person their agents names it the same way it names every other.

## Tools

| Tool                 | Effect                                                                                       |
| -------------------- | -------------------------------------------------------------------------------------------- |
| `create_agent`       | Creates a capped collaborator and delivers its opening task.                                 |
| `send_agent_message` | Delivers one message to an allowed agent by Agent ID, and may switch a direct child's model. |
| `interrupt_agent`    | Aborts a collaborator subtree and hard-kills its processes.                                  |
| `archive_agent`      | Stops and archives a collaborator, freeing its limit slot.                                   |

`interrupt_agent` and `archive_agent` are reviewed in Auto mode; the other two are not.
`archive_agent` accepts only an ordinary collaborator the caller created directly. Subtasks use
`archive_subtask`, and workflow agents belong to their workflow. It runs in one transaction that
aborts the collaborator's subtree and marks only the collaborator archived, then releases its
machine after commit. Repeating it is harmless. Before process trees receive
their immediate hard kill, Compute stores a one-shot notice for each affected process owner and
prepends it to that agent's next inference. The tool never waits for any run to settle.

## Host operations

None. Listing an agent's collaborators is `AgentSystem.childOf` plus `config(id).metadata.title`,
which callers do directly.

## Migrations

The module declares four, and none of them creates anything. `001-collaboration`,
`002-drop-collaboration-receipts`, and `003-collaboration-run-state` are the released keys, kept as
markers with empty bodies, and `004-collaboration-storage-removed` drops the tables they used to
install. They exist because Agent Base requires a database's applied migrations to remain a prefix
of the module's declared list: removing a released key would stop every agent whose database
remembers it from starting at all. The list can only shrink, and only once no such database is
left.
