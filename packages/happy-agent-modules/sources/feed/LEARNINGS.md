# Feed learnings

## The Feed holds references, never entity data

The first Feed copied a `snapshot` of its subject into every change and entry: the task's, bot's,
or Surface's name, the artifact's title, the Surface type, the new todo's text, and the agent that
opens a chat. Clusters carried the target's name. Steve saw a row still titled "New Task" after
the task had named itself, and ruled that the Feed carries references only and apps sync
everything. Changes and entries now hold the subject, actors, clusters, counts, times, and
`latest` — the newest change's type and the todo ID, document `seq`, or artifact version it made.
Clusters hold their `<kind>:<id>`, kind, choice, and last change. Clients resolve every title,
picture, and text from the entities they already sync, which keeps them current with no Feed
event.
Never add display data to a Feed record or payload; when a client cannot show something, give it
a way to read the entity.

## Everything about a todo list or document is one subject

The design first gave todo lists and documents subjects of their own beside their creation.
That split "Shopping created" from "Shopping: 5 new todos" into two rows and made opening the
list mark only one of them seen. Todo lists and documents became artifacts, so their creation,
new todos, and document edit sessions all share the subject `{ type: "artifact", id }` and the
clusters of the artifact's source, like any other artifact change. Other Surfaces keep the
subject `{ type: "surface", id }`.

## Your own change folds into your newest entry

Steve's rule is that a person's own direct change counts as seen. Opening a new seen entry for
every one of them would fill a person's feed with their own work, one row per todo they typed.
Their change folds into their newest entry for the subject, open or seen, and leaves it seen; a
new seen entry opens only when they have none. An agent's change never counts as seen, even
when it acts for that person, because agent work is what the Feed is for.

## Entries are replaced whole and ordered by their own version

Seeing an entry does not move its `cursor`, so the cursor cannot order two copies of it.
Entries carry a UUIDv7 `version` minted at every change, and `feed.item.updated` carries the
whole entry; clients keep the greater version.

## Fan-out is serial, and joining is ordered with it

Every fan-out holds the single lock key `feed.fanout`, so changes reach feeds in log order. A
reader records the newest change in the log when they join, and fan-out skips that change and
everything older for them, because seeding already covered it. Startup enrollment holds the same
lock, so a pending fan-out cannot race a reader's seeding.

## Background announcements answer no request

Fan-out, enrollment, and the task and agent read routes emit Feed events outside the request's
mutation scope. Only `POST /v0/feed/seen`, read-all, and subscribing echo a `mutationId`.

## Highlights filter in the daemon, not only in clients

Steve asked for a Highlights view of artifacts and tasks. Filtering pages on the client leaves
gaps and needs extra pages to fill a screen, so `GET /v0/feed` takes `subjects` and pages inside
the filtered list, with `filteredUnread` beside the reader's whole `unread`, and read-all takes the
same list so "Mark all read" in Highlights closes only what it shows. Live events stay unfiltered;
clients drop what their view leaves out.

## Other people's tasks have a view of their own

Steve asked that the Feed stop filling with other people's tasks without losing them. Each entry
now belongs to a view, decided when it opens and stored on it: an entry about a task whose owner
is not the reader, or that has no owner, is Team; everything else, and everything standalone, is
Main. A task's owner never changes, so neither does the view. `GET /v0/feed` and read-all take
`view`; every count answers `unreadByView` beside `unread`, whatever the query filters, so both
tabs show their badge from one read. Entries from before views were Main, apart from team
readers' task entries, which a durable backfill decides by asking each task for its owner; until
it reaches one, that entry counts as Main.

## A Surface's history moves with it into the catalog

When a todo, document, or calendar Surface becomes the artifact of the same ID, its Feed history
would otherwise point at a Surface nobody can open. The import tells transactional listeners
with `artifact_imported`, and the Feed rewrites that subject's changes and entries in the same
transaction: the subject becomes the artifact, `surface.created` becomes the artifact's first
version, and the Surface's own cluster becomes `team`. Entries keep their identity, cursor,
counts, and seen state, and nothing is announced, because nothing new happened. The log's
`surface.created` is the only record of when the Surface was made, so the Feed also asks the
artifacts module to date the new artifact from it, which only ever moves it earlier.
