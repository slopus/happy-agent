# Sidebar

Each person's own sidebar layout: spaces, the groups of items they pinned in them, and the recents
below. The daemon keeps and orders all of it, and clients only draw it. Its behavior is Happy
Cluster's, for the items a daemon has.

It arranges and nothing more. Bots, tasks, projects, workspaces, and Surfaces keep their own order,
which this module reads to lay out a first sidebar and never writes. It has no tools, and nothing it
keeps reaches an agent.

It depends on the team module, to find whose layout it is, and on the bots, tasks, surfaces, and
artifacts modules, to know what a person sees.

## Public operations

Each takes its owner from the caller's context: the authenticated member in team mode, which throws
`TeamAuthenticationError` without one, and `standalone` otherwise.

- `read(ctx)` returns the layout as the person is shown it, making it on the first read.
- `change(ctx, change)` applies one `SidebarChange` and returns the layout after it, with the ID of
  what it made.
- `visit(ctx, item)` records that the person opened something, and is never refused for what it
  names.
- `folder(ctx, folderId)` returns one folder and where it stands.
- `onEvent(listener)` delivers `{ owner, revision, background }` after each change commits.
  `background` marks one that answers no request for a sidebar change.

A refused change throws `SidebarError` and leaves everything as it was. Its codes are those of the
API's Sidebar section.

## How a change is made

A change works on a draft, a copy of what is stored. New implicit items (the person's bots, joined
tasks, and vaults) are placed at the bottom of the recents first. Then the change is applied, and
what differs from the stored rows is written with the next revision, all in one transaction. A
change that changes nothing writes nothing and announces nothing.

What the person does not see now is kept in its place and left out of what is returned. An item that
a split or a standing folder places has no entry of its own in that space; one it had before the
folder came is passed over and kept.

## What moves by itself

A message the person sends in a bot or task raises it to the top of the recents, as do making a bot,
joining or making a task, and becoming a member of a vault. Pinned items stay. Someone who has never
read their sidebar is passed by. Things deleted for good leave every layout. When something is
archived or comes back, the revision moves on so that clients read again.

## Storage

Migration `001-sidebar` creates one table each for heads (the revision), spaces, widgets, entries,
splits, folders, and folder items, keyed by owner, and one that remembers each reader's vaults. It
touches no other module's table, so an upgrade changes nothing that existed.
