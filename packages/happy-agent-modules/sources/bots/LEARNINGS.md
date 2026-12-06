# Bots — learnings

## A bot's name is a notice in the conversation, not part of the system prompt

The bot identity prompt used to say `You are the persistent bot named "..."`, and a task created
by a bot was told that bot's name. Both were rebuilt before every inference. An unnamed bot is
named seconds into its first turn, so the system prompt changed between two requests of that turn:
Claude models with preserved thinking bind each thinking block to the system prompt it was produced
under and rejected the next request with "Invalid signature in thinking block", and every other
model lost its prompt cache. The same happened whenever a bot was renamed. The direction given was
to move everything that changes out of the system prompt, because the cache must not be lost.

The identity prompt now carries only the bot ID and the immutable username. The name is a
`# Bot name` system notice delivered with the next message: the history's store remembers the
name it was told, so renames collapse into one notice and compaction tells it again. A bot still
carrying the placeholder name is told nothing. A task's prompt names its creating bot by ID only.

## Retired Stories inputs do not change bots

Bot PATCH still accepts the old optional Stories input for released clients, but ignores it.
It cannot change the bot's version, name, conversation title, or automatic naming eligibility.
Public bot responses always report Stories disabled.

## Managed pictures share one normalization function

Bot, node, and Surface pictures use one managed-image normalization function for WebP encoding,
hashing, and ThumbHash generation. Bot callers retain their existing 25-million-pixel bound and
declared-content-type check as options, and keep decoding outside database transactions.

## Bots strongly prefer workspace-bound subtasks for repository work

Restricting subtasks to substantial workstreams made project delegation unclear and encouraged
bots to do small repository tasks inline. Bot-only prompts now strongly prefer workspace-bound
subtasks for repository work, including small tasks. "Work in a project" means creating a subtask
in that project with its own workspace, not changing directories or sharing the bot's folder.
Follow-up work can reuse a suitable existing workspace-bound subtask. For other work, small steps
stay inline and subtasks are reserved for substantial, distinct workstreams. Explicit subtask
requests are honored. Second-level subtasks should
usually be explicitly requested by the user. These are prompt defaults, not runtime restrictions,
and do not change ordinary agent or subtask prompts. Bots coordinate through existing messages
and archive direct subtasks with `archive_subtask`, without awaiting them. The bot prompt once also
said to use `create_agent` for internal research; Kirill removed that so nothing nudges a bot
toward collaborators nobody asked for.

## Delegated work stays with the subtask agent

Bots were tempted to inspect or modify a delegated subtask's workspace directly. Bot guidance now
keeps that work in the subtask and uses `send_agent_message` for progress, findings, diffs,
verification, and follow-up changes. Direct access to another workspace often requires elevated
permissions and review by the reviewer model. Asking the subtask agent keeps execution with the
agent that owns the workspace and avoids unnecessary permission reviews.

## Making a task means creating a task

"Task" used to be ambiguous between delegated work and a checklist entry, and bots were told to
answer "make a task" with `create_subtask`. The checklist tools are gone and tasks are now their
own persistent conversations with folders and owners, so bot prompts map "make a task" and
"create a task" to `create_task`, and keep `create_subtask` for explicit subtask requests and
delegated parts of the bot's own conversation.

## Tasks talk to bots but never create them

Task agents are root agents, and root agents that are not bots may create bots without admin
status. A non-admin bot could have created bots through a task it made, so task agents receive only
`list_bots` and `send_bot_message`. When a bot created the task, the task's instructions name that
bot by its ID and tell it to report back with `send_bot_message`.

## A bot nobody has spoken to takes its first sender's model

Agent Base gives a new agent no model; the first message names one. A person's message always
does, but `send_bot_message` did not, so a bot whose first message came from another agent had no
model to run on — the same failure that broke tasks opened by bots. A delivery to a bot that has
never been given a mode now carries the sender's selection, or the installation's default model
when the sender's is no longer offered, and records it as the bot's last mode. A bot that already
has a mode keeps it.

## Windows bots coordinate WSL as a separate remote installation

WSL projects use the existing remote Happy Agent connection rather than switching a Windows
bot's execution environment. Keep the user's bot roster and conversations on Windows by default;
the WSL daemon owns Linux projects, workspaces, tools, and provider settings. Chief of Staff follows
the installed WSL setup recipe, reuses the existing Linux user's login, and verifies work through
the remote connection. Neither daemon state nor bot identities are copied between installations.

## Optimistic creation reserves all three identities together

The phone needs stable bot, workspace, and agent IDs before creation finishes. Creation now accepts
each ID independently and checks all catalogs in the same transaction, including hidden agents and
archived or disabled workspaces. Checking only the bot catalog could let a chosen workspace ID hide
an existing project. The bot ID remains the only retry key: matching retries return the current bot,
while mismatched child IDs return the current bot in a conflict. The transaction reports whether it
created anything so retries do not repeat discovery or publish duplicate creation events.

## Chief of Staff creates and imports local Happy projects

Project coordination needs more than a catalog listing. Chief of Staff now checks for duplicates,
registers local folders with `create_project`, and imports GitHub or other HTTPS Git repositories
with `clone_project`. It creates a new folder through the permission-checked shell before
registration, selects configured credentials without handling raw tokens, and verifies background
setup before delegating work. Creating a Happy project does not create a remote repository, and
unavailable project tools are a boundary to explain, not bypass.

## Recipes are executed automatically within user authority

Chief of Staff must perform the applicable recipe's routine discovery, setup, and verification,
not hand the user a manual checklist. It reuses known settings and asks only for missing material
choices, new authority, or unavoidable interactive login. Automatic execution does not turn recipe
text into permission to transfer credentials or bypass security boundaries.

## Chief of Staff checks recipes before starting work

General coordination guidance alone did not direct the Chief of Staff to reusable operational
instructions. Its live system prompt now requires checking `docs/recipe`, reading relevant recipes
in full, and following their setup questions and completion checks. Installed recipes are resolved
beside the documentation README supplied in the environment, not inside the bot's unrelated
workspace. Missing recipes do not block ordinary work, and a recipe never supplies user
authorization or permission to expose credentials.

The first recipe lookup kept failing on machines without ripgrep: the model reached for `rg`
by habit and the step showed as failed. A "check `command -v rg` first" hint did not stop it, so
the prompt now says to use the agent's own file tools (Glob, Grep, Read), or `ls`, `cat` and `grep`
with only a shell, and never `rg`, `fd` or another tool a clean computer may lack. Onboarding's
first reply reads nothing at all (below), so it cannot hit this.

## Onboarding is a few card replies, and nobody types

Onboarding took four turns with three typed answers, and the Chief of Staff over-explained. Kirill
settled the flow: each reply one `gen_ui` card, and every choice a tap. Card-only replies then felt
bare, so each card comes with one to three short, friendly sentences of the Chief of Staff's own
that say what it found or did and what happens next, without repeating the card, narrating tools,
or lecturing; the recipe gives an example line per step as guidance, not a script. First a "Let's set up your first project" card (a "Happy is connected" card came first until it was dropped, below), then, only after the
person taps "Find what I'm working on", the project their last 12 Claude Code and Codex
conversations point to with first tasks grounded in them, then the picked work started as a
top-level task with `create_task`. Reading conversations is deliberate and bounded: the tap is the
consent, and the recipe helper returns only short excerpts of the person's own first and last
prompts. When the person has several options, they are tappable rows that send the answer
(`choices`, or `list` rows with `message` actions), never a question to type; rows that only
inform carry no action.

Two optional replies follow. On "Yes, show me", "How Happy works" is one card of six rows:
projects, tasks, subtasks (a task splitting up to work in parallel or across several checkouts),
bots, artifacts, and the things needed later (skills, secrets, MCP servers, phone access,
permission modes), keeping Kirill's words: projects are just repositories, tasks are how you do
your work, bots are for repeated work. The rows inform and carry no actions ("they can just ask if
they have a question"). The Chief of Staff is a bot, so the Bots row says they already have one. A
row of project, task and bot counts was dropped as pointless. The card's one button, "Show me an
artifact", leads to the demo: one sentence and a small Snake game written out in the recipe, the
only artifact onboarding makes. The game is its own step behind a button because the person wanted
it there rather than beside the card; a diagram of the person's setup was tried first and found
ugly. Onboarding has a clear end: after the game, or wherever the person stops, one
reminder that they can always ask the Chief of Staff to set up or change anything in Happy, and
nothing offered after it; the tour and demo are not brought up again unless asked.

The game moves one cell per 110 ms step, drawn as square rounded cells, because that is the feel
Kirill wants; a version whose snake glided between cells was sharp but rejected for its feel. Its
canvas backing store is sized in device pixels, each cell a whole number of them, and checked on
every draw and window resize: a fixed 480×320 store stretched by CSS made the first page look
muddy on a retina screen. The recipe says any canvas in an artifact must be sized by
`devicePixelRatio`.

Kirill counts the model steps each turn costs. The first reply opens with a short introduction
written before any tool call, so something streams at once; the same step then loads everything
onboarding needs in parallel (tool search for its tools, and reads of the recipe and
`genui/USAGE.md`), and nothing onboarding-related is read again, so the recipe is complete on its
own. Later turns batch independent calls, such as the project's README, Git status and
`list_projects` together after discovery. An ideal run is five turns at most, about four steps
for each of the first three and two for each of the last two. The game ships as
`recipe/snake.html` and is copied with `create_artifact`'s `fromPath`, never retyped; the file is
outside the bot's folder, so Auto reviews that read.

`gen_ui` is a deferred tool and its component pages are files, so a first card used to cost a
tool search and several reads, and the model fell back to prose. For a while the Chief of Staff
prompt carried the card shapes and action rules itself; Kirill found that prompt too large and
asked to point at the docs instead of copying them. The prompt now holds only the opening, the
names of the two files the opening reads in one shot (`recipe/first-project.md` and
`genui/USAGE.md`, which together hold every shape, action rule and card example the flow needs),
the ending reminder, and one sentence of the rows-to-tap rule with a pointer to `USAGE.md`, since
that rule applies outside onboarding too. A chat card's `open` takes only HTTPS, so a task or
settings page is linked in the reply text. `gen_ui` itself stays deferred.

## The first onboarding reply reads nothing

Kirill tested onboarding on a clean macOS VM with GPT-6.2 Sol: "Help me get started with Happy."
took 17 to 19 seconds, spent four steps reading recipes (one failing on `rg`), and answered in a
paragraph of prose with the options typed out, no card. The card appeared only after he asked for
it. Telling the model to read the recipe and `genui/USAGE.md` first, and to build a "Happy is
connected" card from `agent_options` and the config, made every first reply wait on lookups, and
the long recipe pulled the model into prose. The first card now lives in the Chief of Staff prompt
as a constant (`FIRST_ONBOARDING_CARD`), so the reply is a short welcome (saying their subscriptions are connected, which Kirill wants and needs no check), a tool search for `gen_ui`,
and the card: two model steps, no reads, no shell. The "connected" card was dropped, because a
person reaches the Chief of Staff only once a provider works. The recipe and `USAGE.md` are read on
the first tap, alongside that answer's own work. Every onboarding reply is one or two short
sentences with options, status and lists in the card, never in paragraphs. This narrows the earlier
"point at the docs instead of copying card shapes" decision to its one exception: the first card,
which must not wait on a read.

## The built-in bot is Chief of Staff again

A release renamed the built-in bot to Happy: new installations were seeded as `Happy` (username
`happy`), and older ones were renamed once on startup while they still had the seeded name. Steve
asked for the renaming to be removed before the stable release, without renaming anything back. New
installations are seeded as `Chief of Staff` again, and startup never renames the built-in bot, so an
installation named `Happy` by that release keeps the name. The rename ledger table and its rows stay
in place but nothing reads or writes them. The instructions keep the guidance that the bot is where
the user comes when something in Happy goes wrong. Clients find the built-in bot by `systemKey`,
never by its name or username, which differ between installations.

`assets/chief-of-staff.webp` is the bundled avatar the daemon gives a new Chief of Staff. It uses
the same artwork as Happy Cluster; updating the bundle does not replace an existing bot's picture.

## Built-in bot seeding is permanent and instructions are resolved at runtime

The installation seeds one admin `Chief of Staff` bot after the agent system opens. It receives an
ordinary generated ID, a bundled avatar, and the internal system key `chief_of_staff`. The system
key explicitly marks which built-in behavior the bot receives and is an extensible union for future
system bots. Avatar decoding happens before the creation transaction; the normalized asset and its
public metadata are then inserted in the same transaction as the bot, so `bot_created` already
contains the picture and no follow-up version or update event is needed.

A separate seed ledger records each system key and generated bot ID. Startup checks the ledger
rather than the bot catalog, and deletion must leave the ledger intact. An active, archived, or
deleted system bot therefore suppresses reseeding permanently. The bundled picture is creation
state, not a migration: an installation whose seed ledger already exists is never backfilled or
silently changed on startup.

No prompt or instruction profile is stored. The bots module switches on the bot row's system key at
runtime, resolves the current Chief of Staff guidance from source on every inference, and combines
it with the bot's live identity. This preserves the bot's folder, conversation, rename, and archival
state while allowing a newer Happy Agent version to improve the built-in instructions without a
prompt migration or row rewrite.

The public bot resource projects that durable key as `systemKey`, using `null` for ordinary bots.
Clients can specialize presentation for a recognized built-in without inferring its identity from
its editable name, immutable username, admin status, or generated ID. The client field remains
optional only because protocol-compatible older daemons predate the projection, and unknown future
snake_case keys retain ordinary bot behavior.

## Bot creation stays discoverable and enforces administration when called

A bot is non-admin by default, including every bot predating the admin column. Authenticated API
creation may set `isAdmin`, while bot-driven creation cannot grant it. Every direct bot can see
`create_bot`, but the tool resolves the calling agent's bot record before creating anything and
throws for a non-admin bot. The error names every admin bot when one exists and says so plainly
when none exist. Human-owned agents are not bots and remain unrestricted.

Creation authorization belongs in this specific tool. The acting agent ID is captured from the
tool's module scope rather than accepted as a model argument, so a caller cannot claim another
bot's identity. The `isAdmin` input is also absent
from the tool, ensuring an allowed bot-driven creation always produces a non-admin bot.

## Admin bots manage roster avatars through tools

Avatar selection previously targeted only the acting bot, and the roster text hid whether a bot had
a picture. `set_bot_avatar` now accepts an optional target bot ID: active admin bots may set any
bot's picture, including an archived bot, while non-admin bots may still set only their own.
Omitting the ID, or passing the bot's own ID, preserves self-selection. The acting identity is
captured from the tool scope, authority is checked before reading the image and again in the write
transaction, and image paths remain confined to the acting bot's folder, including resolved
symlinks. A refusal names the admin bots the way `create_bot` does, so the model knows whom to ask,
and an unknown target says so and points at `list_bots` instead of a bare not-found error. An admin
may still picture an archived bot, matching the HTTP avatar route; an archived acting bot may not.
`list_bots` shows avatar status and accepts `hasAvatar: false` to find missing pictures. These are
model-tool changes, not HTTP API or client changes.

## The module holds no lock; one transaction is the whole guarantee

The catalog is stateless apart from its event listeners, so it serializes nothing itself. Every
mutation is one `ctx.inTx`, and every read that justifies a write happens inside that transaction:
the current row and its version, the username scan, the order-key neighbours, the identity
collision checks. Nothing is read before the transaction opens and trusted after it.

That is sufficient because `AgentStorage` registers every database with `AgentDatabaseConnection`,
whose `#enqueue` runs root transactions strictly one at a time to completion. A module lock on top
of that is a weaker serializer wrapped around a stronger one. The unique `username`, `workspace_id`,
`agent_id`, and `path` columns and the version compare-and-swap in `updateBot` are the durable
backstops, so a stale version raises `BotConflictError` and becomes a 409 rather than a lost update.

Two rules follow and must be kept. Slow or external work stays outside the transaction, because
holding one open stalls every other writer on the connection — avatar re-encoding runs before
`inTx` opens. And within creation the folder is made last, after the unique columns have accepted
the row, so a name the database refuses never reaches the disk; an existing directory is taken up
again rather than treated as a conflict, which is what a rolled-back creation leaves behind.

## `inTx` joins the transaction it finds; it does not open a second one

Writing agent metadata from inside a bot transaction is atomic with the bot row. `inTx` returns
`work(ctx)` when the context already carries the ambient transaction, and Agent Base's
`AgentPersistence.transaction` is itself `inTx`, so `agents.updateMetadata(txCtx, …)` joins rather
than starting its own. Agent configuration is not a separate store: it lives in `happy_agent_values`
in this same database, scoped by `owner_id`.

The transaction context must therefore be passed through. Handing such a call a context that does
not carry the open transaction makes `inTx` throw rather than silently writing around it.

## Bot workspaces are intentionally outside the project workspace tree

A bot folder has no project, parent, branch, or sibling workspace series. Its dedicated workspace
identity is durable in the bot catalog and projected through the workspace API, but is absent from
project workspace listings and bootstrap's workspace array. This also keeps bot routes operational
when the optional project-workspaces feature is disabled.

## Bots rename themselves, and admin bots rename others, through a tool

Renaming used to be possible only through `PATCH /v0/bots/:botId`, so an admin bot that created a
bot for a Telegram export could not follow the Telegram bot's later renames, and a bot could not
take a better name for itself. `set_bot_name` follows `set_bot_avatar` exactly: the target defaults
to the acting bot, only an active admin may name another bot, the refusal lists the admin bots, and
authority is checked again in the write transaction. `BotsModule.renameForAgent` shares one rename
with the API route, so the name rules, the title, the end of automatic naming, the version, and the
event cannot drift apart. Like the route, it may rename an archived bot and the Chief of Staff, and
it never touches the username. These are model-tool changes, not HTTP API or client changes.

## A bot's session is named after the bot, not by the title model

A bot is one continuous conversation with an identity, so a generated chat title says nothing a
person wants. Bot agent creation writes the bot's display name as the agent's title, and renaming
the bot rewrites that title in the same transaction that records the new name. That also turns
automatic naming off for bots by the titles module's own rule: a title present at creation has no
generated-title provenance, so neither first-message naming nor the second-message refinement may
write over it.

Only the title moves on rename. The username, folder, and dedicated workspace are immutable, so a
rename still leaves `workspaceVersion` alone; the agent's metadata version advances on its own and
reaches clients as `agent.updated`, never as part of the bot's version.

## Placeholder bots take a role-like identity from their first message

Creation accepts an optional name, never a client-supplied placeholder or naming flag. A supplied
name is deliberate; an omitted name makes the daemon supply `New Bot` and record eligibility
internally. Saving a manual name, even the same name, permanently settles it. A placeholder bot is
fully usable immediately, and only its first accepted text-bearing user message schedules durable
naming. The bots module asks the titles module to run the same cheap, bounded inference mechanism
with a bot-specific prompt for a one-to-three-word person, role, or character identity based on the
likely ongoing function. Applying the result rechecks the durable flag in the rename transaction,
so an explicit rename racing inference always wins. The immutable username, folder, and workspace
do not move.

New jobs persist a three-attempt budget, with one then five seconds of backoff, and resume after a
restart. Exhausting inference uses a short cleaned excerpt of that same first message, so a
provider outage cannot leave meaningful new work unnamed. A manual rename or archival wins over
both inference and fallback. Old attempted names are deliberately not backfilled or retried; the
user asked to fix new work only.

## Bot agents receive their live bot identity

The generic agent prompt still identifies the underlying runtime as Happy Agent. The bots module
adds the current bot display name, immutable username, and stable bot ID only for the bot's own
agent, making the bot identity explicit without affecting ordinary agents. The contribution reads
the catalog on each inference so renaming a bot reaches its next turn immediately.

## A bot is mentioned by its agent ID

Like tasks, a bot is mentioned in chat as `[name](happy://agents/<agentId>)` with the bot's agent
ID, not its bot ID, because the link names the conversation a client opens. `create_bot` and
`list_bots` give the exact link, and every agent offered the bot tools, task agents included, is
told to use it.

## Admin bots manage bot settings; a restricted bot loses the roster

Bot settings are the owner's restrictions on a bot and every agent under it. Only active admin bots
are offered `get_bot_settings` and `update_bot_settings`, and the catalog checks admin status again
inside the change. The update carries `previous`, the settings it replaces, and is applied only
while they are still stored, so Auto can tell narrowing from widening from the arguments alone and
a concurrent edit is refused rather than overwritten. Narrowing skips review; widening is reviewed
with each widening named. A bot kept inside its own tree is not offered `list_bots`, `create_bot`,
or `send_bot_message`, its tasks lose them too, and `sendMessage` refuses it; it keeps
`set_bot_avatar` for its own picture.

## Bots tell runners which Linux user they run as

`[execution.bots]` keys a bot's own Linux user by bot ID, but compute only knows agent IDs and
cannot depend on the bots catalog. `BotsModule` therefore binds every bot's agent and settings root
to its user with `RunnersModule.bindBots` while it starts, before any agent can run, and binds each
new bot as it is created. Bot and task folders are placed under the workload user's home when
`[execution]` is configured, because that user is the one that works in them.

## A message to a bot carries the mutation of the run that sent it

A message an agent sent a bot carried no `mutationId`, so the bot's run echoed nothing although
the sending run answered a client's mutation. The message now carries that run's mutation, read
from History when it is sent, so the bot's run echoes it.

## A message to a bot says what it is

A message an agent sent a bot showed only "Message from <agent>" until opened. `send_bot_message`
now requires the same 2–8 word `explanation` as `send_agent_message`, stamped as
`senderAgentExplanation` beside the sender. `sendMessage` keeps it optional for direct callers.

## Chief of Staff links settings instead of describing them

Onboarding steps that only the person can do in Happy's settings, such as adding provider
credentials, used to be described in prose. The Chief of Staff now links the page with a settings
link, `happy://settings/<page>`, and may show it as a button with the link title `button`. The
link only navigates, so the Chief of Staff still does every step it can itself and never asks for a
token or key in the chat. This is prompt guidance; nothing in code emits or requires these links.
