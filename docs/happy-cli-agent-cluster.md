# Happy CLI, Happy Agent and Happy Cluster

Happy Cluster is the most flexible, fastest and safest of Happy's three generations of coding
agents, and the only collaborative one. The Happy CLI is v1: it runs vendors' native harnesses (Claude Code, Codex and others) and
connects them to the mobile app, but it is limited to what those harnesses do, inconsistent from
one to the next, not extensible, needs Happy's central (encrypted) relay for every connection, and
is the least secure. Happy Agent is v2: one harness native to every model, with peer-to-peer
networking that connects directly (or through a relay when it must), but its agents still live and
work on a single machine they share with their credentials and every person using it. Happy
Cluster is v3: agents live in the cloud on direct, cloud-grade networking, choose among many
repositories and computers for each task, scale across a fleet instead of one host, and keep
credentials, people and machines apart.

v3 is also a different kind of product, not only a better runtime. The CLI and Happy Agent run
agents for whoever sits at the machine; Happy Cluster is collaborative from the ground up, a place
where people and agents work together. Joining takes one invitation link,
and once in, people and agents share chat channels and direct messages, tasks everyone can see
and join, a team memory, a handbook, vaults, live documents, todo lists and calendars, Spaces
(shareable HTML apps), widgets, persistent bots and automations that run while everyone sleeps,
dozens of plugins, and one balance that pays for every kind of inference. The CLI has none of
this, and Happy Agent has only a few pieces of it (bots, artifacts), for the people on its one
machine.

It is the natural next step, not a replacement you switch to on day one. A self-hosted CLI or
Happy Agent is the right start for one person on one machine. Teams outgrow it when they need to
connect to many services, work together, use more than one computer, or keep people and secrets
apart, and those are exactly the things a single machine cannot provide and the cluster is built
for.

The three share a name, the mobile app and much of their vocabulary, so people and agents mix
them up. The rest of this page explains what each one is, what it is for, and why each is built
the way it is.

|                         | Happy CLI                                                            | Happy Agent                                                               | Happy Cluster                                                                      |
| ----------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Generation              | v1                                                                   | v2                                                                        | v3                                                                                 |
| What it is              | A wrapper around other vendors' agents                               | Happy's own agent harness, a headless daemon                              | Happy's hosted control plane for people and teams                                  |
| Who runs the agent loop | Claude Code, Codex, Antigravity, ACP agents, unmodified              | Happy Agent, with each model's native prompts and tools                   | The cluster's workers, in the cloud                                                |
| How work is organized   | CLI first: a session in the folder your terminal is in               | Repository first: projects are repositories, work runs in their worktrees | Task first: the agent picks the repositories and computers it needs                |
| Where commands run      | The machine the CLI runs on                                          | The one machine the daemon runs on                                        | Your own computers and rented sandboxes, driven remotely                           |
| Networking              | Always through Happy's central encrypted relay                       | Peer to peer: direct connections, a relay when needed                     | Direct and cloud grade: every client and computer connects straight to the cluster |
| How you use it          | The `happy` command in a terminal                                    | Happy Desktop, the mobile apps, or its HTTP API                           | Happy Desktop, mobile and web, against one server per team                         |
| People                  | One person                                                           | One person, or a team on one shared machine                               | Teams, with roles, policies and private spaces                                     |
| Security                | The least: each vendor tool's own rules, opt-in experimental sandbox | One sandbox and reviewer, but everything shares one machine               | The strongest: credentials, people and machines kept apart by the cloud            |
| Status                  | Legacy, in maintenance                                               | Current, open source (MIT)                                                | Current, Happy Cloud                                                               |

## Projects and repositories: one thing, two words

Happy Agent and Happy Cluster name the same thing differently, and people (and instructions
written for Happy Agent) bring Happy Agent's words with them.

- **Happy Agent has projects.** A project is a repository registered with the daemon on its one
  machine. Every conversation starts in a project, work is delegated into workspaces (Git
  worktrees) of it, and its tools speak of projects: `list_projects`, `create_project`,
  `clone_project`, and `create_subtask` with a `projectId`.
- **Happy Cluster has repositories.** The server keeps the team's list of repositories
  (`list_repositories`), and that list is where Happy Agent's projects are. There is nothing to
  register, open or switch to, and no project workspace: an agent works with repositories
  directly, checking out the ones the task needs on the computer it joined, or giving each
  subtask its `repository`. A workspace in the cluster is the agent's own folder on a computer,
  where those checkouts land, not a worktree of a project.

So in the cluster, when someone says "project", read "repository", and find it in the server's
list. The agent picks it itself, from the request, the conversation and each repository's name
and description; usually one clearly fits. Ask only when the person named none, several fit
equally, and a wrong pick would cost real work. The project tools do not exist in the cluster:
never call them.

## Happy CLI (v1): the original wrapper

Repository: `slopus/happy`, package `packages/happy-cli`, the `happy` command on npm.

The CLI is the legacy product. It runs other vendors' harnesses unmodified and adds remote
control on top:

- `happy claude` starts Claude Code, `happy codex` starts Codex, `happy agy` starts Antigravity,
  and `happy acp <agent>` starts any Agent Client Protocol agent. Each runs exactly as its vendor
  ships it: its own prompts, tools, permission prompts and session files.
- The CLI sits between that process and the Happy mobile app. It shows a QR code, relays the
  session end to end encrypted through Happy's relay server, and lets you read, steer and
  approve from your phone. A small daemon lets the phone start new sessions while the computer
  is online.

It is CLI first. You open a terminal in a folder and start a session there, and that folder is
the work: one session, one checkout, one machine, chosen by where you typed the command. It can
put a session in a Git worktree, but the unit is still the terminal session, not the project.

Running the native harnesses is the CLI's strength and its limit:

- **Limited to the harnesses.** The CLI can only do what each wrapped tool exposes. It adds
  remote control, not capabilities.
- **Not consistent.** Every vendor has its own session model, permission system and quirks, so the
  same action behaves differently in Claude Code, Codex and Antigravity, and features that span
  models (subagents on another model, one permission mode, durable goals, shared tools) cannot be
  built on it.
- **Not extensible.** There is no plugin, tool or API layer of the CLI's own to build on; anything
  new has to come from each vendor separately.
- **Central relay required.** The phone never talks to the computer. Every session goes through
  Happy's relay server, end to end encrypted so the relay sees only ciphertext, but with no
  direct path: when the relay is slow or down, so is every session. It stays in maintenance for people who want the vendor tools exactly as they are.
  New work goes to Happy Agent and Happy Cluster.

The `happy` command in a terminal is always the CLI, never Happy Agent.

## Happy Agent (v2): the harness, on one machine

Repository: `slopus/happy-agent`. The runtime the Happy Desktop app is built on.

Happy Agent is its own agent harness. It does not wrap the vendors' agents: it reimplements their
behavior closely enough that each model sees what it was trained on, about 99% of the vanilla
harness, while everything around inference is shared.

It has no interactive terminal interface of its own. It is a headless daemon with a stable,
versioned HTTP API (`packages/happy-agent/API.md`), and clients drive it: Happy Desktop, the
mobile apps, scripts, or anything else that speaks the API.

### Native to each model

- GPT models get Codex's prompts and tool contracts, implemented inside Happy Agent from OpenAI's
  open-source client rather than by wrapping the Codex CLI.
- Claude models run through Anthropic's official Agent SDK for inference, with its built-in tools
  turned off and Happy Agent's own Claude Code-shaped tools in their place.
- Grok gets the Grok Build prompt and tools against xAI's Responses API.
- When a vanilla harness is really wanted, Happy Agent can still hand the loop to Claude Code,
  Codex CLI, Antigravity, OpenCode or any ACP agent. The conversation stays a Happy Agent
  conversation: its history, Happy Agent's tools over MCP, the permission mode, steering and Stop
  all still apply.
- It reuses the sign-ins already on the machine (`claude`, `codex`, `grok login`). There is no
  Happy account and no extra bill. Several accounts of one vendor can be pooled round-robin.

### Repository first

Happy Agent is organized around repositories rather than terminal sessions. A project is a
repository the daemon knows; every conversation starts in one of its projects, and work is
delegated into Git worktrees of that project, each on its own branch, which the daemon creates,
tracks and archives. Projects, their workspaces and the agents in them are listed and managed
through the API, so the desktop shows them side by side and an agent can start another agent in
another workspace of the same project. Worktrees are not new (the CLI uses them too); what changes
is that the repository, not the shell you happened to open, is what the work belongs to.

### What the shared runtime adds

These are things a wrapper cannot do, because they need one runtime underneath every model:

- **Agents never die.** Every conversation and subagent is a durable session in the daemon's
  database. It survives a closed client and a daemon restart, and can always take another
  message and continue with its full context. The model can change between responses.
- **Subagents and collaboration on any model.** An agent starts subagents, sends them follow-ups,
  and is woken by their reports. A Claude session can hand a task to Gemini. Agents address each
  other by unguessable IDs and message each other directly.
- **Durable time.** Agents schedule messages into the future and wait durably for a reply, an
  event or a moment, across restarts.
- **Goals.** `/goal` keeps an objective running across many turns until it is done, paused or
  cleared. `/review` reviews the working tree without touching it.
- **One permission model for every provider.** Auto runs routine work in a sandbox (Seatbelt on
  macOS, Bubblewrap on Linux) with writes kept to the workspace and no network, and sends risky
  actions to an automatic reviewer that judges the single action against what the user asked.
  An approved action gets temporary Full access for that one call only. Full access removes the
  limits. The same rules hold for Codex, Claude, Grok and MCP tools alike.
- **Bots.** Persistent agents with their own responsibility, such as each person's Chief of
  Staff. A bot can be exported to Telegram or, through a bridge, to Slack or any chat service,
  with access requests the Chief of Staff approves.
- **Extensions.** MCP servers (stdio and HTTP, with logins), skills (including those already
  written for Codex and Claude Code), and plugins: TypeScript processes that add MCP tools and their own UI through the
  `happy-plugins` SDK.
- **More surfaces.** Terminals in the apps, with Ghostty-backed PTYs and scrollback, Docker-backed
  sessions, Gen UI cards, live HTML artifacts, and an end to end encrypted mobile app that sees
  every session live.

### Easy to deploy anywhere, on one machine at a time

Happy Agent is one self-contained binary per platform. The same binary runs on a laptop, a Linux
box, a Mac in a closet or a cloud VM, and Happy Desktop on your laptop connects to any of them,
local or remote.

Each Happy Agent is still a single machine. Its agents work on the machine the daemon runs on and
cannot reach out to another one: a task that needs a Mac for one step and a Linux box for the
next needs two separate Happy Agents and two separate conversations.

### Peer-to-peer networking

Where the CLI must go through a central relay, Happy Agent connects devices to it directly:

- **Tailcat built in.** Every release embeds Tailcat, an encrypted, NAT-traversing peer-to-peer
  transport that needs no account, VPN or open port. A daemon behind a home router or a
  corporate NAT gets a stable address that the desktop or a team's members reach directly, and
  Happy Agent's own token still guards the API behind it.
- **Phones connect directly.** The mobile connector pairs a phone with the daemon over its own
  Tailcat socket: the phone scans a QR code, both screens show the same emoji, and once both
  people confirm, the phone talks to the daemon with no server in between.
- **A relay when it must.** Where a direct path is not possible, sessions sync through Happy's
  end to end encrypted relay, as the CLI's do.
- **Peer messaging.** Two Happy Agents talk over one outbound WebSocket, so a desktop with no
  incoming port exchanges messages with another Happy Agent, with health checks and reconnects.
- **Peering (in progress).** One primary Happy Agent invites secondaries on other Macs, Linux and
  Windows machines, verified by comparing emoji on both screens, and then configures them and
  provisions their credentials centrally.

Peer-to-peer is fast when a direct path exists, but it depends on both ends: the daemon's machine
has to be awake and online, NAT traversal can fail on strict networks, and each device keeps its
own connection to each daemon.

### Secrets and teams, on one machine

Happy Agent has secrets and a team mode:

- **Secrets** are named bundles of environment variables attached to a session or project. A
  command receives only the bundles it names.
- **Team mode** runs one daemon for the members of one WorkOS organization (or an enterprise
  identity provider), each signing in as themselves.

Both are limited by the same fact: everyone uses the same machine. The daemon, its database and
every member's agents share one host. Secret values are stored as plaintext JSON in the daemon's
SQLite database (file mode `0600`, not encrypted), and injecting a value into one command is not
process isolation: processes running as the same operating-system user can read each other's
environments, and a command that prints a value sends it to the model. Members of a team server
therefore have to trust each other and the machine. Separate Linux users, per-bot users and
dedicated runners narrow this a great deal, but they are hardening steps an operator has to set
up and maintain, not a boundary the product can guarantee. Getting real isolation between people
needs a control plane that lives somewhere other than the machine doing the work. That is
Happy Cluster.

## Happy Cluster (v3): the agent in the cloud, the team around it, the work on your machines

Repository: `slopus/happy-cluster` (private). The service behind Happy Cloud.

Happy Cluster moves the agent itself into the cloud, gathers the team around it, and keeps the
work on real machines. Agents,
their history, memory, files, secrets and permissions live in the cluster. Commands run on
computers the cluster operates remotely: your laptop, a team's Linux or Mac build boxes, or
sandboxes rented by the minute. It serves the same `/v0` API as Happy Agent, so Happy Desktop,
mobile and web connect to it unchanged.

It is built this way for six reasons.

### 1. Agents keep working when your computer is off

The agent loop runs on the cluster's workers, not on a laptop. Most work needs no computer at
all: talking things through, research, documents, reports, images and video, tasks and every
connected service run in the cloud and keep going while the person's machine sleeps. A computer
is needed only to run commands, and then the agent joins one, works there and leaves.

A computer joins by installing happy-supervisor, which dials out to the cluster over one
WebSocket. It has no inbound listener and needs no open port, VPN or public address. The same
agent can use several computers in one conversation, and many agents share one computer, each in
its own workspace. A private computer serves only its owner's agents; a shared one serves the
team. When no computer fits, an agent rents a fresh Linux sandbox and the team pays per minute.

Durability is built for this. Postgres is the record, every agent write is fenced so a stalled
worker can never commit after another took over, and a crash restarts the interrupted inference
rather than losing it.

### 2. Direct, cloud-grade networking

The CLI relays everything through one server and Happy Agent connects peer to peer. The cluster
needs neither: it is the place everything connects to.

- **Every client connects straight to the cluster.** Desktop, phone and web reach the server at its
  own address over ordinary HTTPS, from any network that allows outbound web traffic: cellular,
  hotel Wi-Fi, a locked-down office. There is no relay hop, no peer to discover and no NAT to
  traverse, and nothing depends on a laptop being awake.
- **Every computer dials out.** happy-supervisor holds one outbound WebSocket to the cluster;
  Happy tunnels do the same for private networks. No machine opens a port or needs a public
  address.
- **Built like a cloud service.** Stateless API nodes sit behind load balancers, so any node serves
  any request. When a computer reconnects to another node, its processes keep running and its
  commands carry on; nothing is run twice. Live updates fan out over pub/sub to every client at
  once, designed for streaming deltas in milliseconds across tens of thousands of agents.
- **Agents reach each other without networking.** Agents on the same server message, schedule and
  wait on each other inside the cluster, whatever computers they happen to use.

### 3. The agent finds the repositories and computers the work needs

The CLI starts from a terminal and Happy Agent from a repository, and both stay on one machine.
In the cluster the work starts from the task, and the agent works out what it needs:

- The server keeps a list of the team's repositories. An agent reads the task, decides which of
  them it needs, and checks them out itself, several at once, each in its own folder on its own
  branch. A change that spans a backend, an app and a website is one piece of work, not three
  sessions.
- The agent picks the computer that fits each step (a Linux box for a Rust build, a Mac for an
  iOS build, a rented sandbox when nothing else is free) and can move between computers in one
  conversation.
- Bigger work is split into subtasks, each with its own repository and computer, which run in
  parallel and report back. Each subtask receives its repository's own agent instructions.
- Nothing about a computer is set up for git: checkouts and pushes go through the cluster, so
  any computer the agent joins can work on any repository the person may use.

### 4. Everything connects from one place

Because the agent and its credentials live in the cluster, a service is connected once, for the
whole team, and every agent can use it without any machine holding the key:

- **Plugins** for code and deploys (GitHub, GitLab, Vercel, Cloudflare, Kubernetes, Grafana),
  sandboxes (E2B, Daytona, Namespace, Boat), mobile stores (App Store Connect, Google Play),
  business (Stripe, RevenueCat, Mercury), the web (Firecrawl, Browser Use, Browserbase, Search
  Console), messaging (Telegram, email inboxes, phone numbers), home devices, any remote MCP
  server, and custom plugins a team writes itself.
- **Inference, all of it, in one bill.** A team can sign in with its ChatGPT or Claude
  subscriptions or add API keys, or run on Happy Inference with no key at all. Images, video,
  speech, music, transcription, sandboxes, inboxes and phone numbers are bought the same way.
  Everything is paid from one prepaid balance of Happy credits, with an optional monthly cap,
  and every paid call is reviewed with its cost before it runs.
- **Happy tunnels** reach HTTP services inside a private network over an outbound link, with no
  inbound port.
- **Workload identity.** Each server is an OIDC issuer: an agent gets a short-lived signed token
  that AWS, Google Cloud, Vault or Cloudflare Access accept in place of a stored key.

### 5. Collaborative: easy to join, easy to work together

The CLI and Happy Agent have no shared place for a team: the CLI is one person's, and a team on
Happy Agent shares a daemon, not a workspace. The cluster is collaborative by design. People and
agents are members of the same server, every conversation can be shared, and every person's
agent acts with that person's own permissions, so working together never means handing someone
your access:

- **Joining is one link.** An owner sends an invitation link; it opens a join page, and the person
  is in, on desktop, phone or the server's own web address. There is nothing to install, no
  daemon to deploy, no provider to sign in to and no machine to share. A new server sets itself
  up through an onboarding chat, and a phone that is already signed in can sign in a new device.
- **Chat with people and agents together.** Channels, public or private, and direct messages
  between members sit next to the agents' conversations. Voice calls are in testing.
- **Shared work, visible to everyone.** Tasks are conversations the whole team sees and joins from
  the sidebar; people watch the same agent work and either of them can steer it. Subtasks show
  how big work was split and how each part is going, and activities show live what every agent
  is doing.
- **Shared knowledge.** A team memory graph of people, customers and decisions, each fact with its
  evidence; a handbook of how the team works that every agent follows; vaults of files with every
  version kept; and skills written once for everyone.
- **Things to make and share.** Versioned artifacts (documents, HTML pages, PDFs, images, video),
  collaborative documents, todo lists and calendars edited by people and agents at once, Spaces
  (HTML apps Happy hosts, with drafts, releases and forks, that can read the team's memory), and
  widgets: live cards an agent keeps up to date and anyone can pin to their sidebar.
- **Working side by side.** Mentions bring a person or an agent into a conversation, presence shows
  who is looking at what, and Spaces and automata can be shared with a teammate, appearing in
  their sidebar as new.
- **Automations.** Bots own ongoing responsibilities and keep running; automata work on goals
  without ever being put to sleep; agents schedule messages and wait for events. Outside people
  reach agents too: a Telegram bot gives each person who writes to it their own task, and agents
  get their own email inboxes and phone numbers.

### 6. Teams can work safely together

A team needs more than shared access: it needs people to have different powers, private things
to stay private, and actions to be checked. The cluster models this directly:

- **Servers, teams and permissions.** Each team gets its own server. People belong to named
  teams, and their permissions are the union of their teams'. A server can also be private: one
  person's alone, with no invitations at all.
- **Agents of every kind.** Each member has a Chief of Staff. Tasks are visible to everyone,
  bots own ongoing responsibilities, subtasks split the work, and shared bots start with no
  access until a policy grants it.
- **Policies.** The engine denies by default, and every server gets default allow policies that
  owners narrow. A policy, written as rules or as a short Python program, can decide who joins a
  computer, who pushes or force pushes to a branch, who writes a vault, who calls a plugin tool,
  who reads part of the memory, who uses a tunnel and who mints an identity token. Whoever is
  refused is told which policy refused them and why.
- **Reviewed actions.** Agents act for a specific member, within that member's authority, and an
  automatic reviewer judges risky calls against what that person asked.

## Security, from least to most

The three are not equally secure, and the difference follows from how each is built.

**Happy CLI is the least secure.** It runs each vendor's tool unmodified, so each session is only
as safe as that tool's own permission system, and the systems differ: Claude Code asks before
risky actions, while Antigravity's `agy --print` has no approval step at all and its bypass modes
pass `--dangerously-skip-permissions`. Happy cannot add a gate the wrapped tool does not have.
Its OS-level sandbox is experimental and off until someone configures it. Provider sign-ins,
session files and the code all sit on the one machine, under the user's own account.

**Happy Agent is safer, within one machine.** Every model and tool goes through one sandbox and
one automatic reviewer, denials cannot be routed around, and Full access is granted one call at a
time. But the daemon, its database, the provider credentials, the secrets and every agent share
the host, as the section on secrets and teams above explains. Its security is as good as that
machine and the trust between everyone on it.

**Happy Cluster is built to be secure from the start.** It is the only one of the three where the
control plane lives apart from the machines doing the work, so it can keep credentials, people
and computers separated rather than asking them to trust each other. The next section is how.

## Why Happy Cluster is a secure deployment

Happy Cluster is the most secure way to run Happy agents, and it is designed that way rather
than hardened afterwards. Happy Agent's limit is that the people, their agents and their secrets
share a machine. Happy Cluster removes that by making the control plane the security boundary and
treating everything else as untrusted: computers, agents and plugins alike.

- **Credentials never reach the machine.** Git goes through the cluster's git relay, so a
  computer never holds a git credential. Provider credentials are opened only by the inference
  worker; a model never sees one. Endpoint secrets are added to requests by the computer's
  egress proxy, so a command can call an API without the key ever entering the process. An
  environment secret is given only to the one command or call that names it, and its value is
  redacted from the output.
- **Secrets are sealed at rest**, typed by what may open them, and entered by people in a form,
  never in chat.
- **Computers are sandboxed and dial out.** happy-supervisor has no inbound listener. Commands
  run as a workload user, never root, inside Bubblewrap and seccomp on Linux or Seatbelt on
  macOS. Network access leaves the sandbox only through a reviewed request.
- **Tenants are isolated by construction.** One small, frozen crate is the only code that can open
  a server's data or name its keys. Every table is guarded by row-level security in Postgres, and
  the boundary has a machine-checked model in Lean. Changing it takes an explicit human decision.
- **Revocation takes effect at once.** Live streams recheck a member's authority on every page,
  and compute tunnels close within seconds of access being removed. No cached token extends it.
- **Short-lived identity instead of long-lived keys**, through each server's own OIDC issuer.
- **Zero operator access.** Nobody can look inside production; what must be diagnosed is
  exposed only as aggregate metrics with no user, tenant or agent IDs.

## When self-hosting is no longer enough

The three generations are a path, and most people walk it in order. The CLI puts a vendor's agent
on your phone. Happy Agent gives you one harness across models on a machine you control. Both are
self-hosted, and both are enough while the work is one person, one machine and a few repositories.

The limits show up as the work grows:

- **More services.** Every new service on a self-hosted install is another key on the machine,
  another MCP server to run and another login to keep alive. On the cluster it is a plugin
  installed once for the whole team, with its credentials held by the cluster.
- **More people.** Self-hosting offers either one person's install or a shared daemon on a shared
  machine whose users have to trust each other. The cluster gives every person their own agents,
  permissions and private spaces, inside one shared server.
- **More machines.** A Happy Agent works on one machine. The cluster's agents pick the computer
  each step needs, Mac, Linux or a rented sandbox, in one conversation.
- **More inference.** Subscriptions and keys for each vendor, plus images, video and speech from
  other providers, each with its own bill. The cluster consolidates them into one balance.
- **Always on.** A self-hosted agent stops when its machine sleeps; the cluster's agents,
  automations and scheduled work keep going.
- **Security a team can rely on.** Hardening a shared host is an operator's ongoing job; in the
  cluster the separation is the design.

Moving does not mean giving anything up. The cluster serves the same API, the same Happy Desktop
and mobile apps connect to it, the same sign-ins and subscriptions work there, and the machines
you already have join it as its computers.

## Which one to use

- **Happy CLI**: you want Claude Code or Codex exactly as the vendor ships it, from your phone.
- **Happy Agent**: you want the best single harness across models on one machine you run, for
  yourself or a small team that trusts each other and the host.
- **Happy Cluster**: you have outgrown one machine, or you want a collaborative place where a
  team joins with one link and works with agents together: agents that live beyond any one machine, connect to everything a team uses, pay for
  every kind of inference in one place, and keep people, secrets and permissions separate.
