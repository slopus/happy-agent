# Collaboration learnings

## Created children inherit supported service tiers

A Fast parent created regular-service collaborators and subtasks because creation carried its
provider and model but omitted its service tier. Both creation tools now pass the parent's current
tier into the shared selection validation. An omitted tier inherits when the chosen model/provider
route and the delegation schema support it; otherwise the child uses regular service. An explicit
tier still wins and is rejected if unsupported. Subtasks store the resolved tier before deferred
startup, so both their first inference and saved mode retain the selection. Model-switch messages
and module-owned creation retain their existing explicit selection behavior.

## Subtasks reuse messaging and model selection

Interactive subtasks are a separate creation surface, but use collaboration's same curated model
selection and message delivery. Archived agents refuse further collaboration messages, and a
settling child does not reactivate an archived parent with its automatic report. Model-tool
messaging runs transactionally so checking archival and admitting the message share a snapshot.

Broad creation guidance encouraged user-visible subtasks for small steps. Compact guidance now
reserves `create_subtask` for substantial, distinct workstreams, such as changes across projects,
or explicit subtask requests. Small steps stay inline; ordinary `create_agent` handles hidden
internal work such as research. Second-level subtasks should usually be explicitly requested by
the user. Eligibility and depth enforcement are unchanged.

## Each subtask has its own collaborator budget

Subtasks live in the same Agent Base parent graph as hidden collaborators, and the `create_agent`
limits once counted them as collaborators. A task with five subtasks could not create a
collaborator, neither could any of its subtasks, and a second-level subtask failed on depth before
creating anything. A subtask is now never counted itself. Sharing one tree budget across all
subtasks also starved them, so Kirill cut the budget at the subtask: like a workflow agent, a
subtask is the root of a separately governed tree. The collaborators under it count toward its own
`max_collaborators`, not its bot's, task's, or parent subtask's, accepting that a task with many
subtasks can hold far more collaborators in total. A subtask counts as one level, the root of its
collaborators' depth. Only subtasks and a parentless bot or task can sit above a subtask, so a
collaborator's depth is the same as when the whole tree shared one root. Subtask nesting is
limited only by the subtasks module. The check reads a local schema of the `subtask` marker because
the subtasks module depends on this one, not the other way round.

## Creators may switch a direct child's model on a message

A collaborator's model used to be fixed at creation, so a parent could not move a subtask or
collaborator off a failing or unsuitable model. Steve asked that tasks change their subtasks'
provider and model, including while sending them a message. `send_agent_message` now takes
optional `model`, `effort`, `harness`, `provider`, and `serviceTier`, accepted only when the
recipient's parent is the sender and refused for every other recipient, cross-workspace ones
included. There is no separate switching mechanism: the choice is validated like `create_agent`'s
and rides on the message as its mode, exactly as a person's composer selection does, so Agent Base
switches when the message is consumed (after the current tool batch for a working child), `lastMode`
follows, and an incompatible model gets the model-switch notice. A switch never changes the
child's permission mode: it records the child's own, and a child that never ran starts no wider
than the sender. Master plan 7 discourages switching an existing agent's model, so the tool
guidance says to switch only when the model is failing or wrong for the work.

## Broken collaborators can be archived to free their slot

Five collaborators created on a provider whose API key was invalid all failed at once. Their
model could not change, messages only reached the same broken provider, and nothing could remove
them, so they held every `max_collaborators` slot and the tree could create no collaborator on a
working model. `archive_agent` now lets a creator archive an ordinary collaborator it created
directly. Archival aborts the collaborator's subtree, marks only the collaborator archived,
preserves its history, and releases its machine after commit. Archived collaborators no longer
count toward the limit, but anything below them still does. The limit error and the
`create_agent` description point to `archive_agent`. Subtasks keep `archive_subtask`, and
workflow agents remain owned by their workflow.

## Finished collaborators are archived, not reused for unrelated work

At the old default limit of five, an agent auditing several sites handed new, unrelated jobs to
finished collaborators through `send_agent_message`, because the `create_agent` description and
the limit error both led with "reuse one" and offered archiving only for a collaborator that could
no longer work. Chats about one site filled up with work about others. The default is now 10 for
each task, bot, and subtask separately. Following Claude Code's Agent tool, the description says
`send_agent_message` continues a collaborator with its context intact, a new collaborator starts
fresh, and a finished one is archived with `archive_agent`. The limit error leads with archiving
finished collaborators, offers continuing a related one, and tells the agent to ask the user to
raise `max_collaborators` under `[settings]` in the user `happy.toml`, naming that file's full path
as other model-facing errors do. The agent asks rather than editing the file: the limit is the
user's choice, and it is the same plain error in every permission mode. No sentence told the model
to delegate only when asked, so the description now says, as Codex does, to create collaborators
only when the user or project instructions ask for delegation or parallel agents.

## Spawn rows describe resolved execution, not task titles

A creation row cannot infer its model from the task name or wait for an arbitrary result string.
The creation path now resolves the eligible model/provider pair once, writes its complete typed
identity through History before creating the child, and adds the child ID only after initial
delivery succeeds. Replay keeps the recorded model name and provider; catalog/configuration
changes must not relabel historical spawns. The call's status describes creation, not the child's
later work. These facts belong to the feature modules, without changing frozen Agent Base.

## The opening task records the collaborator's mode

A collaborator ran on the model its creator chose, but nothing recorded that choice as the
agent's mode, so the mode endpoint and bootstrap reported `null`. Clients treat a null mode as
"use the daemon defaults", so the first user message to a user-visible subtask silently moved it
onto the default model, and could reset its context when the default was another provider type.
Every creation path now resolves the provider, sends the opening task with an explicit
permission mode, stamps the full mode on that message's metadata, and records it as the
agent's `lastMode`, so a person joining composes on top of the coordinator's selection.

## Messages and interruption

Messages between a creator and collaborator are steering in both directions. After the opening task
starts a collaborator, either recipient should incorporate a later message after its current
response and complete tool batch rather than waiting for its active run to finish normally.

Steering an agent message into a working recipient used to end the recipient's run as
`aborted/steering` and open a new one, so a busy coordinator's conversation became a row of tiny
turns, each with one reply and a "Steered after" footer. Steve asked that agent messages not create
a new turn. The Events module now keeps steering that did not come from a person inside the active
run; the model still receives it at the same point. A message that reaches an idle agent still
starts a run, because a finished run cannot be reopened and the work needs its own status, abort,
and usage; its first message is the agent's, which tells a client it was not a person's turn.

An explicitly interrupted collaborator sends no automatic settlement report. Its creator already
observed the interrupt result, and any earlier commentary is incomplete progress rather than a
final answer. The interrupted agent remains durable and can still receive a later follow-up.

## Only the final message reaches the creator

A collaborator's or subtask's creator should receive only its final message, not its
progress. The settlement report kept the run's last text block, even one written before a tool
call, so a run that said "Let me run the tests", ran them, and then failed reported that note as
its finished answer. A tool call now forgets the kept text: only text after the run's last tool
call is reported, and a run that stops without speaking again reports that it stopped. The
instructions tell a reported agent that nothing it wrote before its final message reaches its
creator, so that message must carry the whole result, what was verified, and anything still open;
creators are told they do not see intermediate messages. `send_agent_message` remains the
deliberate way to say something sooner.

## Subagent model availability

Ordinary model availability and delegation availability are separate choices. Provider-level
`include_subagent_models` and `exclude_subagent_models` narrow only new collaborator selection,
with exclusions winning. The same filtered list must drive the creation tool's description and its
runtime validation, including direct creation from workflows, so a hidden path cannot select a
model the creating agent was not offered.

## Agent IDs and cross-workspace messaging

Every agent is told its own Agent ID on every turn, including a root with no collaborators.
`features.cross_workspace` is enabled by default; while enabled, `send_agent_message` accepts any
existing agent whose unguessable ID was shared with the sender. Explicitly disabling it limits
messaging to direct creator and collaborator relationships. Unknown IDs are rejected before
delivery. Cross-workspace access does not broaden `interrupt_agent`, which remains ancestry-scoped
because it is destructive.

## Unreported agents are told nobody collects their answer

An exported bot's conversation is a subtask whose runs answer a person in an outside chat, so reporting
each one to the bot would flood the bot with chats it did not start. `unreportedAgentMetadata()`
gives a module that creates such an agent itself the same `reportToCreator: false` decision
`createAgent` records, so its settlement never reaches the creator. The creator line in the
instructions now follows that decision: an unreported agent is told to use `send_agent_message`
when its creator needs to hear from it, rather than that its final words are reported.

## A bot can keep its agents' messages inside its own tree

`features.cross_workspace` remains the installation switch, and a bot setting can only narrow it.
When a bot keeps its agents inside its own tree, `send_agent_message` reaches only agents of that
tree, the cross-workspace instruction is withheld, and the tool describes itself without
cross-workspace reach. Direct parent and child messages are always allowed. The tool hook became
asynchronous because the answer depends on the agent's bot.

## Files in text read elsewhere are linked through the Agent ID

A subtask's report named files as `path:line`, and a parent relaying it showed paths that resolved
against the parent's workspace, so they could not be opened. Agents are now told, next to their
Agent ID, to write a file that will be read outside their own chat as
`[name:line](happy://agents/<own ID>/files/<path>#L…)`, to use another agent's or a workspace's
ID for files elsewhere, and to copy received links unchanged. Steve chose `happy://` for links
agents write in Markdown, and kept `happy-file://` as the API's form; both stay valid, so a
`happy-file` link an agent receives is copied as it is. Plain `path:line` remains the default
inside the agent's own chat. The guidance lives here because the Agent ID it builds on does.

## A message carries the mutation its sending run answers

The API echoed a collaboration message's `mutationId` by looking up the sender's run when the
recipient accepted the message. A message that waited in a busy recipient's inbox took the
sender's later run, or nothing once the sender had settled, and every settlement report lost it.
Delivery and the settlement report now stamp `mutationId` from History's `runMutationId` for the
sending agent when the message is sent, inside the same transaction; the report reads it before
its settlement ends the run. The run the message starts echoes that mutation, whatever the sender
does meanwhile.

A created collaborator's `agent.created` echoed nothing, because it is announced before the
collaborator has a run. Creation now records the same mutation in the collaborator's own
metadata under `mutationId` (the shared key in `impl/mutationEcho.ts`), and the API announces
the agent with it. A retried creation keeps the mutation the collaborator was created with.

## Messages say what they are before they are opened

A person reading a conversation saw every collaborator message as the same row, "Message from
<name>", repeated with nothing to tell one from another until each was opened. `send_agent_message`
now requires a one-line `explanation`, recorded as `senderAgentExplanation` metadata beside
`senderAgentId` and carried to clients, so the row can say what the message is. The settlement
report, which this module writes rather than the model, carries a fixed explanation for finishing
or stopping. Direct module callers may still send without one.

Two-to-eight-word explanations still left people unable to follow delegated work: "Message
from Header redesign" told them nothing of what was asked, and descriptions such as "Asks whether
the feed should group by sender" read as narration. `send_agent_message` now takes `textShort`
instead: the message said in far fewer words, in the sender's own voice and the active form
("Should the feed group messages by sender?"), up to 4 lines and 250 characters. `create_agent`
and `create_subtask` require one too, preferably the steps the child will take, never repeating
its title. It travels as `senderAgentTextShort` metadata and in the API; clients show it under
the row with the whole message one action away. `senderAgentExplanation` is deprecated and
filled from the short text's first line, cut to 120 characters, for older clients. Module
callers may still send without one, and an opening task without one keeps its title as its
explanation. `send_bot_message` and `send_task_message` keep the one-line `explanation`.

## A collaborator runs in its creator's permission mode

Every collaborator started in Auto, whatever its creator ran in, because the opening task always
sent the product default. A Read only or Workspace write agent could hand work to an Auto child,
and a Full access agent's children were sandboxed. The opening task now carries the creator's
persistent mode. `read_only: true` is the one way to hand on less, and `full_mode: true` asks for Full
access, accepted only from a creator already in Full access; both together are refused. The
creator's mode is read from the module scope the tool is built with, never from the call's
context, because an Auto review may lend that call Full access for one action. The check throws
before the spawn presentation or the child exists. A first message to a conversation that never
ran starts it no wider than the sender's mode, since that message is the one that sets it.

## The collaborator list is a notice in the conversation, sorted

"Collaborators you created" used to be a line of the system prompt, rebuilt before every
inference. An agent creates a collaborator in the middle of a turn, so the system prompt changed
between two requests of the same turn. Claude models with preserved thinking bind each thinking
block to the system prompt it was produced under and rejected the next request with "Invalid
signature in thinking block"; every other model silently lost its prompt cache at that point.

The list is now a system notice. The history's store remembers the list it was last told; a
different list is told with the next message, and a history that was told nothing — a fresh or
compacted one — is told before its next inference. The turn that creates a collaborator gets no
notice, because the tool result already carries the new ID. The system prompt keeps only what is
true for the agent's whole life: its own ID and its creator.

The parity export once showed the list naming the same children in a different order between
runs: the collection appends children in creation order while running but rebuilds its index in
storage key order after a restart. The list is sorted by agent ID so the same collaborators never
read as a change.

## Every agent starts agents on every harness

Happy's loop used to reach only Antigravity by default, foreign harnesses reached each other but
not Happy's loop, and `[harnesses.<id>] subagent_harnesses` replaced either default. Kirill found
this needlessly limiting and asked for no default restrictions on who can call what, in both
directions. `create_agent`, `create_subtask`, `switch_subtask_model`, the model fields of
`send_agent_message`, workflow agents, and `agent_options` now offer every enabled harness to every
agent; only the structural limits (subtask eligibility and depth, collaborator count and depth,
ownership for switching and archival) remain. To keep a harness out of choices, disable it or
narrow its models. An account several harnesses run on reports its usage once in `agent_options`.
