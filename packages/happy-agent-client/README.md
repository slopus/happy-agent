# `@slopus/happy-agent-client`

A typed client for the Happy agent HTTP API, specified endpoint by endpoint in
`packages/happy-agent/API.md`. It is internal to this repository: private, consumed as
`workspace:*`, and no longer published to npm.

Surfaces are named instances of predefined shared features. `createSurface()` creates a todo
list with its own CUID2 ID, name, and optional managed image. `listSurfaces()` returns the catalog with `members`
nested inside every Surface, `[]` when nobody joined. Each member's `orderKey` places that
Surface in that person's sidebar. `joinSurface()`, `leaveSurface()`, and `reorderSurface()`
change only the caller's member record. Standalone members have `userId: null`, as in the
profile; team members use their installation-local Happy user ID. Desktop bootstrap's optional `surfaces`
field composes these same objects. Older daemons return `404` or `501` for the catalog. Follow
shared `surface.updated` and use its normal version chain to reconcile the complete member array.
When health reports `capabilities.surfaceEditing`, `updateSurface(surfaceId, { name, image })`
renames a Surface or replaces its image, and `image: null` removes it. `surface.updated` then
carries the new `name` or `image`; refetch the image bytes when `image` is present.
A document Surface may carry `promptDocument`: `null`, or `{ description, name? }` when admin bots
marked it as one of the installation's important documents that every agent is told to read.
It is resolved when the catalog is read, so events never carry it; refetch to see a change.
Older daemons omit it, which means not an important document.

The first Surface type is Todo, served at `/v0/surfaces/todo/:surfaceId`. Every todo method takes
the Surface ID first. `listTodos(surfaceId)` loads every active todo
in fractional key order; use `scope: "completed"`, `"deleted"`, or `"all"` for other states.
`createTodo()` appends; supply an ID to resolve an uncertain creation result. `updateTodo()`
edits text or status, and `reorderTodo()` moves active items only. `deleteTodo()` retains a
tombstone; updating an inactive todo to `status: "active"` appends it at the end. Every mutation of an existing todo takes
`ifMatch` with its current version. `listTodoVersions()` and `getTodoVersion()` expose permanent
full revisions with trusted actor and source details. To apply a previous state, read its fields
and use ordinary update and reorder operations with the current version. There is no separate
restoring command. Todo access never joins the caller.
Follow shared `todo.created` and `todo.updated` from the list cursor, refetching on a version gap.
The client exposes these events without adding an automatic Todo store to `HappyReducer`.

System Monitor Surfaces are served at `/v0/surfaces/system-monitor/:surfaceId` when health reports
`capabilities.systemMonitorSurfaces`. `getSystemMonitor(surfaceId)` returns the host snapshot
directly, including CPU, GPU, memory, disks, disk activity, bounded history, and a nullable live
process list. Poll at `intervalMs` while visible. Missing readings are null or empty arrays;
there are no telemetry events or content versions. Process CPU uses a whole-machine percentage,
and process names never include arguments or environments. When health reports
`capabilities.hostSystemMonitor`, `getHostSystemMonitor()` reads the same snapshot from
`/v0/system-monitor` without a Surface, for showing the host outside the Surface catalog.

Calendar Surfaces are served at `/v0/surfaces/calendar/:surfaceId` when health reports
`capabilities.calendarSurfaces`. `listCalendarEvents(surfaceId, { from, to, timeZone })` reads at
most 100 days of daemon-expanded occurrences with the events they belong to; never expand
recurrence in the client. `createCalendarEvent()`, `updateCalendarEvent()`, and
`deleteCalendarEvent()` change whole series, and mutations of existing events take `ifMatch`.
`listCalendarEventVersions()` and `getCalendarEventVersion()` expose permanent full snapshots;
restore one by sending its fields through ordinary update. After `calendar_event.created` or
`calendar_event.updated` for a shown calendar, read the visible range again.

Chat Surfaces are conversations among people, served at `/v0/surfaces/chat/:surfaceId/messages`
when health reports `capabilities.chatSurfaces`. Their messages are separate from every Surface's
shared agent chat (`ensureSurfaceChat()`). `listSurfaceMessages(surfaceId)` reads the newest page,
oldest first; continue older with `beforeSeq: nextBeforeSeq` or forward with `afterSeq`.
`sendSurfaceMessage()` takes a client-generated `id` so a retry never posts twice.
`editSurfaceMessage()` and `deleteSurfaceMessage()` take `ifMatch` and are refused with
`forbidden` for anyone but the author. `listSurfaceMessageVersions()` and
`getSurfaceMessageVersion()` expose permanent snapshots, including a deleted message's text.
Follow `surface_message.created` and `surface_message.updated`; when a created message's `seq` is
not one past the newest held, read forward with `afterSeq`.

Vault Surfaces are shared trees of folders and files, served at `/v0/surfaces/vault/:surfaceId`
when health reports `capabilities.vaults`. Folders and files are separate resources told apart by
`kind`: `createVaultFolder()` makes an empty folder, and a file is a plain file or an artifact, a
vault app (a small web app) whose name ends in `.artifact` (`isVaultArtifactName()`). `listVaultItems()` pages
one folder, folders first; `listVaultTree()` pages every live item for a client that keeps the
whole tree, and `resolveVaultPath()` finds an item by path; `search()` finds them by name or text. Bytes
arrive as resumable uploads: `createVaultUpload({ size })`, then `uploadVaultChunk()` from the
upload's `received` until it is complete; a `conflict` error carries the current upload to resume
from. Place an upload with `createVaultFile()` or `createVaultVersion()`; an artifact's upload is a
`.artifact` file, a zip with `artifact.json` (`vaultArtifactManifestSchema`) beside the app's
files. Give `createVaultVersion()` an `operationId` and reuse it when retrying, so a retry
answers with the version the first attempt made instead of making another. Renames, moves, Trash, restore, and new versions take `ifMatch`; a name used in the
destination folder is refused with `name_taken`. Versions are pruned by the vault's retention
policy (`getVaultSettings()`, `updateVaultSettings()`), except pinned ones, so a version that
answers `404` was pruned. Show bytes through `vaultFileContentUrl()` and artifact pages through
`vaultArtifactFileUrl()` at a numbered version; `vaultArtifactZipUrl()` downloads the `.artifact`
file, saved as `vaultArtifactDownloadName(file)`. Follow `vault.folder.*`, `vault.file.*`,
`vault.version.updated`, and `vault.settings.updated`; deleting or restoring a folder announces
only the folder.

A Happy Cloud cluster also marks a folder's `role`: `"skills"` for a Skills folder of agent skills,
set with `updateVaultFolder(surfaceId, folderId, { role: "skills" }, { ifMatch })`. It marks its
settings' `defaultVault` for the vault a team starts with. Happy Agent sends neither and refuses a
`role` change; read a missing `role` as `null` and a missing `defaultVault` as `false`.

When health reports `capabilities.media`, files are global objects named by the SHA-256 of
their bytes. `uploadMedia({ name, data, contentType })` sends a whole file; `uploadMediaChunk(id,
{ name, size, start, data, contentType })` sends one range, or probes without `data`. It answers
`{ upload }` while ranges are missing and `{ media }` once complete. Name uploaded media in any
agent's `send` as `{ type: "file", attachment: media.id, name }`. `getMedia(id, options)` reads
original bytes or a variant, with optional `range` and `ifNoneMatch`; `mediaUrl(id, { variant })`
builds the URL for a token transport. `deleteMedia(id)` cancels an upload or discards uploaded
media nothing references.

Without `capabilities.media` (older daemons and Happy Cloud), attachments belong to one
conversation. Upload the file to each target agent: another conversation's attachment answers
`404` on `GET` and `DELETE` and cannot be sent there. Its `mimeType` comes from the upload's
`Content-Type`, then the file name. Older daemons offer the model `read_attachment` instead of
`view_image` and `copy_attachment`, and may put attached images and small text files directly
in its context.

Historical story quotes can carry a frame on older daemons, served through
`storyQuoteFrameUrl(agentId, messageId)`. Current daemons return `quote.frame: null` and that
deprecated route answers `404 not_found`.

`uploadMediaFile({ name, data, contentType }, options)` also accepts a `Blob` or `File` in
`data`, or `{ size, read(start, end) }` with an exclusive `end`. It reads at most 4 MiB at a
time to hash large files incrementally with the portable JavaScript SHA-256 implementation in
`@noble/hashes`, then sends chunk zero immediately. A completed response ends the upload; otherwise
the acknowledged ranges determine the first missing byte for each subsequent request. Requests
run one at a time. Resuming repeats at most one chunk already held by the daemon. No entire
large file is held in memory and no whole-buffer Web Crypto digest is used, on browsers, Bun,
or Node. Files at most 4 MiB go in one request. Default upload chunks are 4 MiB too; existing
`directLimit` and `chunkSize` overrides remain supported.

Pass `signal` to cancel reads, hashing, or HTTP requests, and
`onProgress(uploadedBytes, totalBytes)` for acknowledged bytes, including ranges already held
when resuming. `onHashProgress(hashedBytes, totalBytes)` reports the separate hashing phase,
starting at zero and advancing after every bounded read; direct uploads skip this phase.
Upload progress advances on responses: Fetch does not expose bytes sent within a chunk.
Desktop must supply an upload transport with sent-byte events to show that finer progress.
A custom read already in flight may
finish after cancellation, but no more reads or requests start. Repeat the helper to resume
after a network error or a `5xx` response: calling `uploadMediaFile(file, options)` or
`attachFile(agentId, file, options)` again hashes, sends chunk zero, and resumes missing ranges.
A `404 not_found` means the upload expired or was cancelled mid-request; calling again restarts it.
A `409 hash_mismatch` after all bytes were sent means the file changed while uploading;
it propagates as `HappyAgentApiError`, so reselect the file before trying again.
The helper never sends more than 4,096 byte-carrying requests per
invocation. A server may reach its persisted cap earlier and answer `400 invalid_request`;
the helper maps that specific cap response and its own cap to `HappyAgentUploadLimitError`,
preserving the server error as `cause`. Other `invalid_request` responses stay API errors.
Cancel the incomplete upload and start again with larger chunks
when the request cap is reached. Errors never automatically delete a shared upload or retry.

Request `preview` or `large` for every image or video whether or not `preview` metadata is
present; the field only gives preview pixel dimensions. Use `variant: "preview"` for tiles
and lists. Pictures with `animated: true` load the original
when on screen or opened in a viewer; both still variants contain only their first frame.
The flag identifies animated GIF, WebP, APNG, or detected AVIF sequences, never videos or
HEIC/HEIF bursts. If the client cannot decode the original animation, show `large`.
The daemon sets this flag only on image items; ignore it on other kinds.
A startup background pass checks older records for animation. Every surface read joins `kind`,
`width`, `height`, `thumbhash`, `scale`, `durationMs`, `preview`, and `animated` from the shared
record field by field: use each record field when present, otherwise the stored field. A read
never lowers the stored kind; a stored image or video stays one even if the record says file.
A record may upgrade from file to image or video, never downgrade or switch measured kinds.
No event announces late measurements; refetch locally held history to pick them up.
Per-use names and artifact paths
and MIME types stay per use. No separate per-item lookup is needed. Older tool
items without an ID use their tool-call original URL, which still plays picture animations.
Artifact files predating media metadata are measured by that pass or their first global
variant read.
Otherwise use `"large"` for a full-width picture or a viewer's first paint, and `"play"` for
video playback. Fetch the original to zoom only when the client can decode its media type;
otherwise keep `large`, including at zoom, for HEIC or unsupported AVIF. Downloads use the
original. On `503 variant_not_ready` for `preview` or `large`, keep the ThumbHash placeholder
and retry after `Retry-After`; do not fetch the original for that timeout. On
`404 variant_unavailable` or another non-`2xx` answer, display the original when the client can
decode it. Any non-`2xx` from `play` still falls back to the original video.
`getMedia` throws `HappyAgentApiError` for those failures, including
`503 variant_not_ready` and `404 variant_unavailable`; `null` means a conditional read matched
its ETag. Shared measurements describe the original as displayed: reserve layout space from
`width`, `height`, and `scale`, then show `thumbhash` until bytes load. `preview: { width, height }`
describes only preview bytes. Newly measured pictures get `kind: "image"` only with width,
height, and ThumbHash; an incomplete measurement is `"file"`. Older attachment and artifact
objects may omit all measurements. Video dimensions, `durationMs`, and poster `thumbhash` remain
optional. Older daemons may ignore `variant` and return the original.

Before storing a message, completed tool call, or artifact version, the daemon measures all
items before generating variants, with the response waiting at most ten seconds for the whole
operation. Variants are omitted first when time runs out. No measurement is guaranteed in the
first response; ordinary pictures and videos have them, and clients must lay out sensibly
without them. One bounded background queue finishes missing measurements, then variants, and
updates the shared record. Startup resumes work interrupted by a stop. Host processes are killed
at their own execution limits; in-process decodes may run on after the response stops waiting.
A genuine decode failure is remembered. Measurements and still variants never wait behind a
`play` encode.

Missing still variants are generated inline on read, one generation per media and variant,
with concurrent readers waiting on it and a host-wide cap. All waiting counts inside the read's
ten-second budget. A timeout answers `503 variant_not_ready` with `Retry-After` and `no-store`;
pending work is remembered while the background queue finishes it, so repeated reads do not
restart generation. `404 variant_unavailable` means the variant will not be made.
Artifact `mimeType` comes from the file extension; the media route uses the shared record's
content-derived MIME type, so their `Content-Type` may differ for the same bytes. Render by
kind and measurements; use MIME type only for downloads and open-with actions.

Existing `item.kind === "image"` and `case "image"` checks keep narrowing `MediaItem` to
required image `width`, `height`, and `thumbhash`. You can also use the exported
`isMediaImageItem(item)` guard. File items' static kinds stay `"video" | "document" | "file"`
to preserve that narrowing; runtime schemas accept newer kind strings, which clients render
as files. Always keep a `default` that renders an item as a file; never use `assertNever` on
`MediaFileItem.kind`. The kinds on attachment, global media, and artifact objects remain open
strings. The narrowing fixture is checked by `pnpm check`, not `pnpm test`.

Still variants are kept as long as their media, with no timer eviction. Original passthrough
requires EXIF orientation 1 or absent; generated WebP retains transparency and converts to sRGB.
They use `Cache-Control: private, max-age=2592000` (30 days) and a strong ETag of
the served bytes. They may change when remade; revalidate with `ifNoneMatch`. To resume, pass
the held ETag as `ifRange` alongside `range`: append a matching `206`, or replace the cached
bytes when the server answers `200` with the whole new body. Definitive generation failures are
`404 variant_unavailable` with `Cache-Control: no-store`. Original media and `play` keep their
immutable cache contracts.
Original, `play`, and still variant reads all evaluate `ifRange` the same way. A previously
received ETag keeps matching at an immutable address; a different ETag or a date receives
the whole body, since these routes send no `Last-Modified`.

Artifact preview URLs serve still WebP within 640×640, with no Range support and immutable
caching for numbered versions. They do not lazily generate a missing preview: on `404`, request
the global media preview using the file's SHA-256. Their opaque ETags identify that resource; cache
by full URL, never by ETag alone across artifact and global media preview routes.

Older daemons upload files through conversation routes when health reports
`capabilities.attachments`. An attachment's ID is the SHA-256 of its bytes. `attachFile(agentId,
{ name, data, contentType })` sends a file of up to 4 MiB in one request (`uploadAttachment()`)
and a larger one in chunks (`uploadAttachmentChunk()`), sending chunk zero first and resuming
from the acknowledged ranges; it answers the attachment. Name it in `send` as
`{ type: "file", attachment: attachment.id, name }`. The stored message's `file` block describes
the file without its bytes; show them through `attachmentUrl()` or `getAttachment()`.
`deleteAttachment()` cancels an upload or discards an attachment no message has sent.
These methods remain available, and `getAttachment` and `attachmentUrl` accept the same
optional `variant` on daemons that serve variants.
`attachFile` accepts the same byte sources, cancellation, progress callback, and resume
behavior as `uploadMediaFile`; both use one implementation.

`search({ q, types, limit })` searches everything in the node the caller can reach when health
reports `capabilities.search`: vault files and folders, documents, conversation messages, todos,
calendar events, artifacts, Surfaces, conversations, projects, workspaces, people, and skills,
each result a typed variant with a stable `key` (`<type>:<id>`) and its fused `rank`; results of
types this client does not know are dropped, and fields it does not know are kept. Agent and
message results name the `workspaceId` and `projectId` that open them.
Search what the app already holds first, then fuse the two lists with
`fuseSearchResults(remote, local)`, Reciprocal Rank Fusion with k = 60 where the remote
fields win on a shared key. `searchFusion.fixtures.json`, shipped with the package, holds the
literal cases every platform's fusion must reproduce.

The Feed is each person's list of what happened, served when health reports
`capabilities.feed`. `getFeed({ before, limit })` reads entries newest `cursor` first; pass the
last entry's `cursor` as `before` for the next page. Key rows by item `id` and keep the greater
`version`: an entry that takes in a change moves up under the same `id`. Entries and clusters
carry references only: the `subject`, actor IDs, cluster names, counts, and `latest`, which names
the newest change (a todo ID, a document `seq`, or an artifact version). Draw each row from the
tasks, bots, Surfaces, todos, artifacts, users, and agents the app syncs, so a rename or a new
picture shows at once; never from the Feed itself. `markFeedSeen()` closes
open entries when the person opens their subjects, with `through` set to the shown `cursor`, and
`markFeedReadAll()` closes them all. `listFeedClusters()`, `subscribeFeedCluster()`,
`muteFeedCluster()`, and `peekFeedCluster()` take cluster names such as `team`, `task:<id>`, or
`*` and encode them for the path. Follow owner-private `feed.item.created`, `feed.item.updated`,
`feed.item.removed`, and `feed.unread.updated` from the response's or bootstrap's `cursor`;
desktop bootstrap carries the badge as `feedUnread`.

`HappyAgentClient` is built from an endpoint and a bearer token. The token may be a function called
for every request, so refreshed credentials apply without a new client; it may be omitted only to
call `getAuthentication()` before signing in.

Authenticated configuration may advertise daemon-wide public reachability in optional `config.api`:
`publicUrl` is a canonical HTTPS origin or `null`, and `localPort` is the read-only loopback port
behind the operator's TLS proxy. A missing object or missing URL supplies no update; explicit
`null` removes the endpoint. `patchConfig({ api: { publicUrl } })` changes it. The already-published
`mobileConnector` fields remain compatible projections of the same daemon-owned setting, not a
second listener. When both patch objects supply URLs, the daemon compares normalized origins and
rejects a conflict before changing any field.

The client library does not automatically retarget its endpoint or forward credentials based on
configuration. A consuming application may adopt an origin only from authenticated configuration,
retain any original transport coordinates, and reconnect HTTP, event streams, WebSockets, and
tunnels consistently. A failed HTTPS connection is not permission to fall back. In public mode the
daemon owns one shared API/mobile listener and starts no separate mobile or mobile Tailcat
listener, so an offline client whose old route has closed cannot discover the change through that
route; it needs a new QR or another trusted provisioning path. No public endpoint is deployed by
these settings or schemas.

`getAuthentication()` reports whether the client is signed in and lists sign-in methods. An `oauth`
method uses the authorization code flow with PKCE, talking to the deployer's authorization server
directly; the daemon never sees the code, the PKCE verifier, or a refresh token.
`beginOAuthSignIn(method, { redirectUri, serverUrl })` refuses a method whose token or refresh URL
is on another origin than its authorization URL, and returns the URL to open in the system
browser, the authorization server's `host` to show the person, and the state and verifier to keep
in memory. `serverUrl` is the server being signed in to, such as a server connection's URL.
`completeOAuthSignIn(signIn, callbackUrl)` checks `state`, exchanges the code at that method's
token URL, and returns the token only when its `aud` names `serverUrl`, so a server that copied
another deployment's sign-in method never receives that deployment's token.
`refreshOAuthCredential(credential)` refreshes only at the refresh URL recorded at sign-in, never
at one a daemon advertises later, and checks the new token's `aud` the same way. Failures throw `HappyAgentOAuthError` with an OAuth
or client `code`. In JWT team mode, a `401` `HappyAgentApiError` carries the same methods in
`authentication`. Unknown method types are skipped. Older daemons return `404` for discovery.
Happy's applications use the redirect URI `happy://oauth/callback`. When a method names a
`resource`, the sign-in, code exchange, and refresh send it, and the credential records it in
`resource`; persist it with the refresh token.

Requests never follow redirects. A failed request's `HappyAgentApiError` says whether the daemon
wrote it (`happyError`) and whether it means signing in again (`signInRequired`: any redirect, any
`401`, or a `403` from something in front of the daemon). Before sending a person to sign in after
a `401` with `happyError`, check `getAuthentication()` with the same token: a signed-in member
without a profile must save one instead. `isHappyErrorBody`, `statusRequiresSignIn`, and
`responseRequiresSignIn` apply the same rule to responses the client did not make, such as a
WebSocket upgrade. The `updates()` feed reports such a refusal as `disconnected` with
`signInRequired: true` and keeps retrying with the token function's current token.
`streamEvents()` fails a stream that delivers nothing, heartbeats included, for 45 seconds.

When health reports `capabilities.webSocketTunnels`, every proxy tunnel has a WebSocket twin for
endpoints that do not carry `CONNECT`: `workspaceProxyWebSocketUrl`,
`workspaceAgentProxyWebSocketUrl`, `networkProxyWebSocketUrl`, and `artifactProxyWebSocketUrl`.
One WebSocket is one tunnel whose binary messages carry exactly the bytes that follow a `CONNECT`
answer; an empty message ends one direction.

Remote connection rosters are read with `listConnections()`. The typed `connections.updated`
event carries the complete `{ connections, version }` snapshot: keep the greater UUIDv7 version
across list responses and events, ignoring duplicate or older snapshots. An empty array clears
the roster. Capture a cursor before the initial roster read and follow updates after it to avoid
missing a concurrent change. Refetch on state loss or daemon replacement. The list's `version`
is optional for older daemons. `authentication: "workos"` identifies team remotes
and includes `organizationId`; `"bearer"` identifies standalone remotes; `"oauth"` identifies a
server connection by URL and includes its normalized `url`. Any entry may carry the remote's
`instanceId`, used to open instance links. Older daemons may support
roster reads without emitting this additive event. `connection(id)` creates a separate client
for the selected remote, without merging its events or state into the parent.

Ordering-capable daemons return a required fractional `orderKey` on every connection, backfill
existing connections in their previous order, and append new ones at the end. The roster is
already sorted by key. Use `reorderConnection(id, { afterId, mutationId }, { ifMatch: version })`
to move one after another, or pass `afterId: null` to move it first. The response and the existing
`connections.updated` event carry the complete ordered roster; neighbours retain their keys.
Older daemons may omit keys and return `404` for reordering; leave the feature unavailable there.

On a standalone daemon a person adds a team server by its HTTPS URL by asking an admin bot, such as
the Chief of Staff; it then appears in the roster as an `oauth` entry. No route adds or removes
one. The daemon holds no credential for it. The app
signs in to the server itself with `beginOAuthSignIn` and `completeOAuthSignIn`, using the server's
own `GET /v0/authentication`, keeps the tokens, and passes the access token as
`connection(id, { remoteToken })`. A string or a function called for every request, it is sent in
`Happy-Remote-Authorization` beside the daemon's own token, never in a URL. A request without it,
or one the server's edge refuses, answers `403` with code `remote_sign_in_required`: refresh or
sign in to that server and send the request again, instead of signing out of the daemon. The
roster learns the server's `instanceId` from the health responses the daemon relays, so read
`getHealth()` through the connection after signing in. Older daemons answer these routes with
`404`.

A desktop offers a phone a team server as a QR code: `formatHappyServerLink({ instanceId, url })`
writes `happy://<instanceId>/server?url=<encoded base URL>` for a server with an `https:` base URL
and an `instanceId`, and a phone's scanner reads it back with `parseHappyServerLink(link)`. It
carries no token, and `parseHappyUrl` does not treat it as a Happy link.

Runners are read with `listRunners()`. The typed `runners.updated` event carries the complete
`{ runners, version }` list, in ascending ID order, after any runner changes, connection status
included. Keep the greater UUIDv7 version across list responses and events, ignoring duplicate or
older lists. Capture a cursor before the initial read and follow updates after it to avoid missing
a concurrent change; refetch on state loss or daemon replacement. Each runner reports its
`status`, whether it is the `default`, the `machine` it last reported (or `null` before it has ever
connected), its runner `protocol`, `since`, and the last disconnection `reason`. Tokens and
transport addresses never appear. Runners require protocol 26: older daemons answer `404`, so
treat runners as unavailable there.

Provider-account usage is read with `getUsage()` and, from protocol 29, followed live: the typed
`provider.usage.updated` event carries one account's complete entry state — the reading,
`checkedAt`, `error`, `refreshedAt`, `refreshError`, `retryAt`, and `refreshing` — after every
change, so the latest event per `providerId` wins. `refreshProviderUsage({ providerIds,
olderThanMs })` asks for fresher readings and answers at once with `{ started }`; the readings
arrive as events. From protocol 36, `{ force: true }` is a person's re-check of every account,
and the answer adds `skipped`, each with a typed `reason` and, when known, `until`. Send `force`
only to protocol 36 or newer; older daemons answer it with `400`. An entry without `refreshedAt` comes from an older daemon that neither emits the
event nor serves the refresh, so keep polling `getUsage()` there. Readings live in daemon memory;
read `getUsage()` again after a resync or a daemon restart.

`getDailyUsage({ days, tz })` reads tokens per calendar day in an IANA time zone for an activity
grid: only days with usage, ascending, and `since`, the first day ever used. Fill the days between
`since` and today with zeros and show nothing before `since`. Daemons that serve it report
`capabilities.dailyUsage`; older ones answer `404`.

A folder on a runner has a `{ type: "runner", runnerId, path }` compute, with `path` in the
runner's filesystem and `null` for the home project before its runner first connects. Docker
workspace computes may carry the mounted `path` and the holding `runnerId`. `registerProject()` and
`cloneProject()` accept an optional `runnerId`; a runner project's `defaultWorkspaceCompute` is
`{ type: "runner", runnerId }` or `{ type: "docker", image, runnerId }`. Work on a folder whose
runner is not connected fails with `503 runner_unavailable`; registering or using a folder on the
daemon's own machine while runners are configured fails with `409 local_execution_disabled`. A
compute `type` this client does not recognize means the folder is on another machine with no
local-path actions.

Installation display information is `config.node`, read through `getConfig()` and already included
in desktop bootstrap's config. Its `avatar` is either `{ thumbhash }` or `null` when no image is set.
Use `patchConfig({ node: { name } })` to rename the installation independently of `p2p.name`;
avatar mutations belong to admin-bot tools. `getNodeAvatar()` fetches authenticated image bytes,
accepts `ifNoneMatch`, and returns `null` for `304`. An absent image rejects with `404`.
The existing `config.updated` invalidation covers name and avatar changes: refetch config and
conditionally refetch image bytes even if the ThumbHash is unchanged. Serialize config refreshes
and refresh again if an invalidation arrives during a read. Follow the bootstrap cursor and refetch
on state loss or daemon replacement. Older compatible daemons may omit `config.node` and return
`404` for the avatar route; absence means this feature is unavailable, not that the node has no image.

`HappyReducer` is the stateful layer over that feed. Construct it with a client, register update
listeners, and start it when the application wants live synchronization. `getState()` and
`subscribe()` expose a read-only Zustand-style external store suitable for `useSyncExternalStore`:
the snapshot reference changes only when state changes, and unchanged agent children retain their
references. Every listener registered with `subscribeUpdates()` receives every original ordered
SSE item—connection changes, state loss, and ordinary events—after reduction, together with the
current snapshot. Connection state includes `draining` while the daemon remains connected for
reads but no longer admits mutations.

State contains `connection` and an `agents` record keyed by Agent ID. Calling `agentVisible(id)`
registers visible interest and returns an idempotent cleanup that lowers the agent to background
priority. One agent bootstrap supplies its draft, last-used provider/model, context occupancy,
pending input, current activity phase, processes, and direct subagents. The reducer also reads the
focused question endpoint, and calls the separate activity endpoint only when an older compatible
daemon omits the additive activity fields. Pending messages leave state when a run accepts them;
the question becomes `null` when it is answered or canceled. At most three agents sync at once;
visible agents are selected before tracked background agents. The reducer opens SSE first, retains
a bounded 60-second event window, and reconciles each field against its private cursor before
reapplying events received during snapshot loading. A stream gap or broken resource-version chain
marks affected agents dirty and queues an authoritative refresh. Failed reads retry with
exponential backoff.

Stopping is synchronous: it immediately makes the reducer disconnected, aborts snapshot reads,
and ignores late results. A later start resumes the SSE cursor and refreshes every tracked agent.

Happy integration state is available in the desktop bootstrap and through focused read, start,
cancel, disconnect, and re-pair methods. Its `status` is a discriminated union: pairing always has
renderable opaque QR data, failure always has a display-safe error, and connected states always
carry configured credentials. A desktop client installs the bootstrap snapshot, follows complete
`happy.integration.updated` replacements from the bootstrap cursor, and keeps the greater version.
In team mode, these same methods, bootstrap, and events transparently address the authenticated
user's personal mobile connection. Ownership is resolved inside the daemon, not exposed as a new
snapshot field or request argument. Routes, wire shapes, and the protocol version remain unchanged;
no SDK update or capability negotiation is needed. Discard the old snapshot and restart bootstrap
and event subscriptions when switching authenticated users. The daemon filters private mobile
events in both pulls and SSE; a pull page may contain no visible events while advancing its cursor
past another user's events.
The integration remains separate from required onboarding, so a product may present pairing as an
optional onboarding screen or later in settings without changing onboarding completion.

`getUsers()` resolves the authors in message `metadata.userId`. Team mode resolves members and
guests; standalone mode, where `getProfile()` describes the one person, resolves only guests. A
guest is someone who reaches an exported bot from an outside chat service: `kind` is `"guest"` and
`canLogIn` is `false`, and a guest has no photo. Older daemons omit both fields, so treat a missing
`kind` as `"member"` and a missing `canLogIn` as `true`; older daemons also answer `404` in
standalone mode.
In team mode a user and the profile also carry the member's `role` and what they `follows`,
each a string or `null`; `updateProfile()` sets them. Agents mention a person as
`[Name](happy://users/<userId>)`, a `user` reference resolved through `getUsers()`.

User settings are the caller's own opaque key-value preferences, kept on the daemon so they follow
the person across devices: the authenticated member's in team mode, the installation's one person's
in standalone mode. The daemon checks only shape and size. Prefix keys with your application's name
and a dot, such as `happy-desktop.completionSound`. Read `userSettings` from desktop bootstrap, or
use `getUserSettings()`, and follow `user_settings.updated` from that response's `cursor`. A
snapshot replaces the whole local copy. For each event, keep the entry with the greater `version`
for its key. `saveUserSetting(key, { value, updatedAt, mutationId })` sets a value, and
`value: null` clears it. Each key is last-write-wins by `updatedAt`. Send an offline change with the
time the person made it, and adopt the returned entry: it is unchanged when the write was stale. A
clear keeps its version, so a stale device cannot bring the value back. `getUserSetting(key)`
returns an unset entry, never `404`. Invalid keys throw before any request, and the exported
`MAX_USER_SETTING_*` constants are the specified limits. Discard the copy when the authenticated user
changes. An absent bootstrap field, or `404` from `getUserSettings()`, means the daemon has no user
settings, so keep those preferences on the device. Through `connection(id)`, settings belong to the
remote daemon and the person it authenticates.

The mobile connector pairs a phone with this daemon over its own Tailcat socket. The client covers
only the desktop's side: `getMobileConnector()` reads the caller's snapshot, `startMobilePairing()`
returns it with a `happy://direct?…` QR code to show and never log, `confirmMobilePairing(id)` and
`cancelMobilePairing(id)` answer the emoji comparison, and `removeMobileDevice(id)` removes a paired
phone. Every call returns the complete snapshot, and `mobile_connector.updated` delivers it to its
owner only; keep the one with the greater `version`. Phones implement their side natively from the
specification. `404` from `getMobileConnector()` means a daemon older than protocol 27.

Push registrations tell a server which phones it may notify. A server that takes them reports
`capabilities.pushRegistrations` in `getHealth()`; register only then. `registerPush(id, { token,
platform, appId, locale })` registers the capability Happy's push relay gave the phone under a
lowercase UUID the phone keeps for that server, and calling it again renews the registration for
another 30 days under a new `version`. `unregisterPush(id, { ifMatch: version })` removes it and
also succeeds when it is already gone. `getPushSettings()` and `savePushSettings({ enabled })` read
and replace whether the server may notify the caller's phones. Registrations and settings belong
to the authenticated person. The token lets its holder send to the phone, so never log it; no
route returns it.

The global secrets surface exposes only safe metadata: descriptions, environment-variable names,
availability, attachments, versions, and timestamps. Raw values appear only in typed create and
update request bodies. Project, workspace, and exact-agent attachment targets are discriminated by
`type`; attach results preserve the meaningful `200` versus `201` status. The event union includes
versioned secret changes and immutable attachment creation/removal without introducing a value-
bearing response or event type.

Happy Cloud's typed secret catalog is a separate, cluster-only API under `/v0/cluster/secrets`; a
daemon answers it with `404`, and a cluster answers `/v0/secrets` with `404`. `listClusterSecrets`,
`getClusterSecret`, `createClusterSecret`, `updateClusterSecret`, and `deleteClusterSecret` manage
endpoint, SSH key, git credential, and environment secrets, whose `public` metadata and write-only
`material` are typed per `type`. `listClusterSecretGrants`, `grantClusterSecret`, and
`revokeClusterSecret` give a secret to an agent or workspace. No response type carries `material`.

```ts
const reducer = new HappyReducer(client);
const hideAgent = reducer.agentVisible(agentId);
const removeUpdateSubscription = reducer.subscribeUpdates((update, state) => {
    console.log(update.kind, state.connection);
});
const removeStateSubscription = reducer.subscribe((state, previousState) => {
    console.log(previousState.connection, "→", state.connection);
});

reducer.start();
console.log(reducer.getState());
reducer.stop();
hideAgent();
removeUpdateSubscription();
removeStateSubscription();
```

It is built on plain Web APIs — `fetch`, streams, `AbortController`, standard timers — so the
same build runs unchanged in Node and in a browser. The daemon listens on a Unix domain
socket; a caller reaching one supplies its own runtime's socket-capable `fetch`, and the
client never dials a socket itself or reads credentials from disk.

`applyMessageDelta` implements the protocol's offset-aware text reduction without adding client
state: exact and overlapping replays converge idempotently, while a gap or conflicting overlap
returns `reconcile` so the caller can replace the message from authoritative history.

`reduceMessageStream(stream, event, now)` follows one message through `message.created`,
`message.delta`, `message.partial`, `message.updated`, `message.deleted`, and `run.finished` as a
pure state machine. Each delta's `seq` (and `firstSeq` for a merged one) decides whether it is
applied, a duplicate, or a gap; a gap keeps the text, holds later deltas, and waits for a whole
copy, which then releases the held deltas after its own `seq`. Partials may arrive before,
between, or after the deltas they hold. `messageStreamRereadDue` says when a dirty message has
waited `MESSAGE_PARTIAL_GRACE_MS` (7 seconds) and must be read from history; against a daemon
without `capabilities.messagePartials`, pass a short grace instead, since no partial will come.
A message read from history is fed as a `message.updated` without `seq`.

Protocol shapes live in `sources/protocol/`, one file per API chapter, with shared wire
values declared as TypeBox schemas and their TypeScript types derived with `Static`.

## Live voice sessions

`createLiveSession({ id, windowId, sdp, credential, contextRevision, context })` binds GPT-Live
to the initiating desktop window and returns its resource and WebRTC SDP answer. Select the
server-held credential explicitly as `{ providerId, type: "codex_subscription" }` or
`{ providerId, type: "openai_api_key" }`. The former is experimental and does not promise
subscription entitlement; the latter opts into API billing. There is no automatic fallback.
The client never receives a provider token or API key.

```text
Client microphone/speaker <— WebRTC —> GPT-Live
Client — authenticated SDP —> Happy daemon — sideband —> GPT-Live
                                   └— typed UI actions/context <—> initiating window
```

Use a stable caller-chosen `id`: creation is never automatically retried, and a repeated ID
returns a conflict with the current session rather than starting another billable call. After
an uncertain outcome, use `getLiveSession(id)` and close before deliberately replacing it.
Follow owner-private `live.session.created` and version-chained `live.session.updated` events
through `updates()`. Refetch on gaps; `HappyReducer` does not maintain a second voice store.

`closeLiveSession(id)` may return `closing`. `closed` means a deliberate end completed, not
that usage was finalized; only `usage.final` confirms the final provider duration. A failed
connection may have `usage.seconds: null`, which is unknown, not zero. Voice closure never
aborts coding sessions or their tasks. The desktop explicitly selects at most five watched sessions.
These additions do not change existing protocol compatibility. Older daemons may return `404`
or `501`; leave voice unavailable rather than changing authentication or silently enabling billing.

Require `getHealth().capabilities?.desktopLiveControl === true` before offering voice startup.
`liveSessionControlUrl(id, windowId)` builds the authenticated WebSocket upgrade address; the
trusted desktop host supplies bearer headers, never URL credentials. The exported
`LiveControlClientMessage` and `LiveControlServerMessage` schemas define both directions.
After verifying `hello` identifies the expected call/window, wait for `status: active`.

The `LiveDesktopAction` union contains state/open, public session read/watch, exact-text message
staging, non-overwriting draft append to an explicitly named session, task creation with an
unsent opening draft, and next-message model selection. Workspace, conversation, and bot creation
remain in the union for older daemons, but current daemons never request them.

Additive capabilities are negotiated per call. When `getHealth().capabilities?.desktopLiveCapabilities`
lists names from `LIVE_DESKTOP_CAPABILITIES`, send the ones the desktop implements as
`desktopCapabilities` and read the accepted set from `hello.capabilities`. `appState` adds the
`LiveAppState` sidebar snapshot (creation `appState` and the `appState` control frame) and task
targets; `voiceFocus` adds the decorative `voiceFocus` highlight frame; `taskCreate` and
`sessionModelChange` add those actions. `agentTargets` (with `appState`, and only together with
creation's `localConnectionId`) lets actions and results name a conversation by the daemon's own
agent ID as `LiveAgentTarget`; action fields accept `LiveActionTarget` or `LiveActionSession`, while
context, `sessionUpdate`, and `voiceFocus` keep desktop targets. Never send a frame, field, or
target for a capability the daemon did not accept. Machine voice settings are `config.voice`, changed through
`patchConfig({ voice })`.
The desktop validates target namespaces, context revisions, permissions, and action identities.
It never exposes generic shell/API/JavaScript execution or permission answers. Transcripts are
provider-derived fragments, not authoritative user confirmations. Both interval fields are present
only when the provider supplies real timing; native untimed fragments omit both. A `sessionSend`
result with output `{ type: "staged" }` means the text awaits an independent human Send, never that
it was submitted. Context
contains only bounded visible names, IDs, public user/assistant text, structured status, and draft
presence. A control disconnect ends voice; already-running coding work continues. There is no
automatic controller reconnect or mutation replay, and no older Realtime fallback.

## Local bridges

A bridge brings a USB device, a USB Bluetooth adapter, or a local TCP service from the client's
machine to a workspace's machine. The client opens it with a WebSocket and holds it; closing that
WebSocket ends the bridge.

```text
Desktop USB/IP server ⇄ bridges/usb WebSocket ⇄ daemon USB/IP client ⇄ vhci_hcd on the workspace's machine
Program on the workspace's machine → 127.0.0.1:port → bridges/port control: { type: "connection" }
                                                    → bridges/:bridgeId/connections/:id ⇄ local target
```

Require `getHealth().capabilities?.workspaceBridges === true`, then read
`listWorkspaceBridges(workspaceId)` for the workspace's `capabilities` and open `bridges`. Each
capability names a `reason` when unavailable; show its message. Follow the list's `cursor` through
`updates()` for `bridge.created`, version-chained `bridge.updated`, and the
`bridges.capabilities.updated` invalidation. `404` means the daemon has no bridges.

`workspaceUsbBridgeUrl()`, `workspacePortBridgeUrl()`, and `workspaceBridgeConnectionUrl()` build
the WebSocket addresses; supply the bearer token on the upgrade. `WorkspacePortBridgeServerMessage`
and `WorkspacePortBridgeClientMessage` define the port bridge's JSON control messages, and
`WORKSPACE_BRIDGE_CLOSE_CODES` names the close codes. `closeWorkspaceBridge()` closes one bridge.
Forwarding a local port into a workspace uses `workspaceProxyUrl()` with a nested `CONNECT`. All of
these work through `client.connection(id)`.

`workspaceAgentProxyUrl(workspaceId, agentId)` opens the same tunnel in one agent's network. On
protocol 28 or newer, `getWorkspaceAgentNetwork(workspaceId, agentId)` answers `{ networkId }`, the
network that agent's connections leave from, and `networkProxyUrl(networkId)` opens a tunnel in it.
Agents on this computer share one `networkId`, agents on one runner share that runner's, and an
agent in a container has its own, so a browser keeps one profile per `networkId`. Treat the ID as
opaque; `networkProxyUrl` throws for one outside its specified form. A `404` from the network's
`CONNECT` means it is not served right now: read the agent's network again and use what it
returns. A different `networkId` gets a new profile; never move the old profile's cookies to it.

`HAPPY_AGENT_PROTOCOL_VERSION` is 28; `HAPPY_AGENT_MIN_PROTOCOL_VERSION` is 22. The range
is additive, so clients should not require exact protocol equality for existing features.
Creating a bot without `name` requires a daemon advertising protocol 24 or newer. With
an older compatible daemon, supply a deliberate name or leave unnamed creation unavailable.
An application that requires unnamed creation may require protocol 24 throughout its UI.

`createBot({ id, workspaceId, agentId })` supports optimistic creation on protocol 25+. The caller
checks the daemon's protocol and may open the conversation locally, queuing sends until creation
succeeds. Keep `id` for retries; conflicting child IDs return `409`. Omitted IDs are daemon-generated.

Tasks are additive without a protocol bump. Detect support through `listTasks()`: `404` means the
daemon has no tasks. `listTasks()` returns every task, oldest first, and `listTasks({ scope:
"joined" })` only the caller's joined tasks in the caller's order; both carry the caller's
`memberships` in that order. `joinTask()`, `leaveTask()`, and `reorderTask()` change only the
caller's own list. Leaving never archives. `archiveTask()` and `unarchiveTask()` take the task's
`version` as `ifMatch` and succeed only when the task reports `canArchive`; resolve the owner
through `getUsers()` and `getUserPhoto()`. `createTask()` creates a task the caller owns, named or
left to name itself from its first message, and `renameTask()` renames it. A task's
`workspaceId` works with every workspace route, files, terminals, and Git included. Follow `task.created` and `task.updated` for the tasks, and `task.joined`,
`task.reordered`, `task.left`, and `task.membership.updated` for the caller's memberships. A
membership's `unread` is set when a teammate's agent looped the caller into the task, a
teammate's message mentioned them as `happy://users/<userId>` (`"mentioned"`), or, in team mode,
the task's agent finished a run or another person wrote there (`"new_messages"`);
`markTaskRead()`, or `markAgentRead()` on the task's agent, clears it. Older daemons omit `unread`.
Its optional `count`, like an agent's `unread.count`, is derived by the daemon and capped at 100;
show `100` as "99+" and a missing or zero count as a plain mark. Desktop bootstrap's optional
`teammates` lists every member who signs in, so a composer offers `@` mentions without a request.

Artifacts are additive without a protocol bump. Detect support through `listArtifacts()`: `404`
means the daemon has no artifacts. The catalog is global and pages newest-created first; filter it by
`type`, `sourceKind`/`sourceId`, `agentId`, or `authorKind`/`authorId`, and follow
`nextPageCursor`. Every artifact names its extensible `source` and its `createdBy`, `updatedBy`, and
`deletedBy` authors. Each version is a small tree of files: `getArtifactVersion(artifactId, number
or "latest")` returns its manifest and its `entry`, the file to open. Read a file by its path with
`getArtifactFile(artifactId, version, path)`, ranges included, or hand
`artifactFileUrl(artifactId, version, path)` to a frame or media element; every file of a version
shares one URL prefix, so relative references in a Markdown or HTML entry resolve. People publish
binary files with `uploadArtifactFile()` and place them at paths in `createArtifact()` or
`updateArtifact()`, next to text files given inline as `{ path, text }`. `updateArtifact()` makes a
new version from the latest one's files, adding, replacing, or removing paths, and
`deleteArtifact()` leaves a tombstone; both take the artifact's `version` as `ifMatch`.
`listArtifactVersions()` reads the history. Follow `artifact.created`, `artifact.updated`, and
`artifact.deleted`.

Direct chat Gen UI uses a completed tool call's `presentation: { type: "gen_ui", document }`.
`document` is the existing compiled `genuiRender: 1` object, available as `GenUiRenderDocument`,
not authoring JSON or an artifact reference. Draw it with the existing native renderer without
artifact lookup. The exported TypeBox schemas check the envelope, not the primitive catalog:
bound compact JSON to 4 MiB and traversal to 4,000 elements, validate primitive props and actions
at the renderer boundary, and fall back safely when malformed or unsupported. Direct views never
load images. Only message (to the enclosing conversation), HTTPS open without credentials, and
copy actions are enabled; other actions remain disabled. A bad presentation must not discard the
rest of the transcript. Raw tool arguments/results remain the fallback for older clients.

A Gen UI artifact button whose action is `secret` opens a secret form prefilled from the action. Save it
with `saveArtifactSecretAction(artifactId, version, { id, element, secret })`: `element` is the
render element tapped, `secret` the form as the person left it, and `id` a CUID2 you choose once per
save so a retry answers the first one. To change an existing secret, send an environment patch and
its `version` as `ifMatch`. The daemon creates or updates the secret, attaches it to the agent that
made the version, and tells that agent; the response's `outcome` says which. Enable the button
only when `getHealth()` reports `capabilities.artifactSecretActions`; otherwise draw it disabled.

Show an artifact on a transparent slot unless its version names `background`, a lowercase hex
colour (`#rgb`, `#rgba`, `#rrggbb`, or `#rrggbbaa`) to paint behind the content; check
`artifactBackgroundSchema` again before using it, and only as a background colour. Older daemons
omit the field. `createArtifact()` takes an optional `background`, and in `updateArtifact()` a
colour sets it, `null` clears it, and omitting it keeps the latest version's.

HTML artifacts can carry `live: { url, networkId }` on the artifact, its versions, and
`artifact.updated` changes. `null` or absence means file content. When present, open `live.url`
through `artifactProxyUrl(artifactId)` on the same daemon or connection, not through the file
entry or `networkProxyUrl`. This helper only builds the address; the caller opens the raw
`CONNECT` tunnel with its transport and supplies the daemon bearer token. The network is frozen
at creation: if the artifact route or network is unavailable, show an unavailable page rather
than using an unrestricted proxy or another network. The required `entry` remains an inert HTML
notice for older clients. Versions pin the URL and metadata, not the external server's changing
contents.

The daemon checks every destination connection against the artifact's current URL, including
when showing a pinned version. Public destinations are allowed. The only non-public exception
is the exact host and effective port of a recorded `localhost` or literal loopback URL, with
every resolved address loopback. Private LAN and link-local destinations are always refused.
The daemon resolves on its own host and connects the recorded network's machine to the checked
IP literal without a second lookup. The exact recorded loopback exception needs no DNS.
URL updates govern subsequent connections; already-open connections remain.

`artifactAddressPublic`, `artifactAddressLoopback`, and `artifactNetworkHost` share the artifact
address policy between browsers and daemons without Node APIs or DNS. The first two accept IP
literals and return false for invalid addresses. `artifactNetworkHost` uses URL normalization
to classify numeric hostname spellings; it throws when URL parsing fails. Do not use that normalization
for the exact loopback-origin comparison: compare the requested and recorded spellings instead.
Public IPv6 is limited to `2000::/3` excluding `2001::/23`, `2001:db8::/32`, `2002::/16`, and
`3fff::/20`, plus mapped, translated, and well-known NAT64 addresses whose embedded IPv4 is public.
Only `127/8`, `::1`, and mapped/translated `127/8` count as loopback.

Use a browser profile scoped to the artifact ID on its daemon or connection, shared by that
artifact's versions and views but never by other artifacts or the workspace browser. Never send
daemon credentials to the live page, expose the artifact data bridge, or forward its `/api/*`
requests to the daemon. Only agent tools create or change live URLs; the REST request shapes are
unchanged. Metadata-only updates preserve `live`, while file mutations on live artifacts fail.
Use `create_artifact` with `type: "html"` and `url` for live pages. Keep reading legacy `page`
presentations in history.

The client sends `X-Happy-Image-Refs: 1` on history, bootstrap, send and event requests, including
live streams. Clusters can return a `blob` digest for PNG, JPEG, WebP and GIF images. Older servers
ignore the header and return inline base64 `data`, which is also the default for older clients.
When an image with a digest comes into view, call `getMessageImage(agentId, messageId, block.blob)`
for its bytes. Pass `{ ifNoneMatch: etag }` to reuse a cached copy when the result is `null`. Reading
history never fetches these images automatically. `sendMessage()` always takes inline image data.

`MessageMode.account` is optional server-resolved provenance only in configuration/error execution
snapshots, not an account selector. It is absent from user-message/composer modes and drafts.
`null` means unestablished; a known account has an opaque local ID and optional human-readable label.
`MessageMode.providerType` optionally records the canonical configured provider family for that
execution. The client omits both output-only fields from sends, slash-command request modes, and
saved drafts without mutating the caller's snapshot, preserving compatibility with older daemons.
Configuration service messages carry actual before/after execution modes, where `providerId`
is the concrete route rather than the requested routing alias. Their `beforeMessageId` anchor
is nullable: null retains chronological append placement. Desktop can honor an anchor; an
append-only terminal appends when inserting it would move already-stable history.
The initial `before: null` record is a hidden baseline. Render model names from the catalog and
account-only changes within the same known provider family, preserving unknown identities honestly.
Family comes from the persisted snapshot's `providerType`; Bedrock remains Bedrock regardless of
the model vendor. Never derive historical family from the current catalog or provider/model ID prefixes.
A same-family concrete provider change still shows a configured-connection change when vendor
account IDs are unknown. Use configured labels or exact route identifiers, without presenting
those connection names as verified vendor identity.

Error service messages retain full multiline text and may carry `error: MessageError` with the
actual failed mode, a safe credential-source descriptor, manual steps, recovery actions, and optional
copy-only recovery commands. Commands are typed `{ label, command }` values, never extracted from
error text or executed automatically. Manual recovery remains available without another AI credential.
Source kinds and action names are extensible strings. Use `knownCredentialSourceKindSchema`
and `knownErrorRecoveryActionSchema` for recognized semantics; ignore unknown actions and do not
guess a source-specific remedy for an unknown kind. The current action allowlist is `ask_chief`.
Details supplement text rather than replacing or clipping it. The Chief of Staff action uses the
existing bot catalog's `systemKey` to open a diagnostic draft for review, preserving existing draft
text and model selection. Sending requires an explicit user request and ordinary `sendMessage()`;
normal tool permissions and manual instructions remain intact. No credentials or credential-file
paths belong in those details. Older messages without this metadata remain valid.

Global skill management is additive without a protocol bump. Detect support through
`listGlobalSkills()`: `404` or `501` means unavailable; protocol 25 alone does not guarantee support.
`listGlobalSkills()` includes disabled and broken
skills; `getGlobalSkill(id)` returns parsed metadata, the original document, and its Markdown body.
`updateGlobalSkill(id, { enabled, mutationId }, { ifMatch: skill.version })` changes availability
without deleting files. `listGlobalSkillFiles()` pages through supporting files, and
`readGlobalSkillFile()` reads their original bytes, including while disabled.

Follow `skills.updated` from the first catalog page's event `cursor`. Its bounded `skillIds` and
root-relative `paths` invalidate affected catalog pages, details, and open files; `null` means
refresh broadly. An enablement-only change has `paths: []`. Page cursors are separate from journal
cursors, and a `409` during pagination requires restarting the list. Refresh again if an event
arrives during a read, keep the newer summary version, and resync on state loss or daemon replacement.
The client exposes the feed without automatically caching skills in `HappyReducer`. Older daemons'
missing endpoints mean this feature is unavailable, not that no skills are installed.

Payments are advertised the same way: `capabilities.payments` in `getHealth()` is `true` only on a
server that takes payments (Happy Cloud with Stripe configured); missing or `false` means offer no
payment. Happy Agent never reports it.

Plugins are additive without a protocol bump. Detect support through `capabilities.plugins` in
`getHealth()`: missing or `false` means unavailable, not that nothing is installed. Enable Gen UI
`plugin` actions only with it. Clients never read a catalog themselves:
`listAvailablePlugins()` returns the daemon's cached `public` and `cluster` lists, each entry
marked `installable` with a plain-English `reason` when it is not, plus each source's sync state.
A failed source keeps its last good entries; `unavailable` means it is not configured.
`installPlugin({ source, pluginId, version })` (`source` defaults to `"public"`) answers `202` with
an `installing` installation, or rejects with `409 not_installable` or `409 already_installed`
(carrying the existing `plugin`). `uninstallPlugin(id)` removes an installation and its skills.
Follow `plugins.updated` from the list's `cursor`; `catalog: true` means the available list or a
sync state changed. A global skill that came from a plugin carries an optional `plugin`
attribution; treat its absence as `null`.

Tool calls expose the complete `ToolPresentation` discriminated union — exploration, command,
background-terminal interaction, file diff, web/X search, sub-agent creation, media, and
artifact — together with an exported TypeBox schema for each variant and `toolPresentationSchema`
for the whole set.

`MediaPresentation` lists the images, videos, PDF documents, and other files a completed call
showed inline: generated images, images the agent read, and files presented with `present_files`.
Image items always carry displayed `width`, `height`, and a base64 `thumbhash` to show until the
bytes load, and an optional `scale` (2 or 3 for a Retina-density file) that divides them into the
natural CSS size; render an unknown item kind as a file. Its optional `layout` arranges the items:
`columns` with one or two columns, or a `tree` of typed `MediaLayoutNode` elements, item
placements, text, and breaks that an agent wrote and the daemon parsed. No HTML reaches the client.
Each `MediaLayoutStyle` field is a CSS property under its camelCase name with a normalized value
from a closed subset of CSS; check every value with `mediaLayoutStyleValue(key, value)` and drop
any it refuses. Use the automatic layout when `layout` is absent or unrecognized, ignore unknown
style fields, skip out-of-range or repeated item nodes, and show items a tree leaves out after it.
An image without explicit sizing shows at its natural size, shrunk to fit and never enlarged, in
every layout. An item's optional `source`, `{ path, absolutePath }`, names the file it came
from, so layout blocks in agent text can place it. Read an item's bytes with
`getToolCallMedia(agentId, toolCallId, index)`, ranges and `ifNoneMatch` included, or hand
`toolCallMediaUrl(agentId, toolCallId, index)` to an image, video, or document element through a
transport that adds the bearer token. The URL's content never changes. `ArtifactPresentation`
carries the `artifactId`, produced `version`, `artifactType`, and `title` a card needs to open an
artifact a call created or updated. Both are additive; older daemons omit them, and their blocks
keep raw tool data even with `omitToolData: true`.

`AgentSpawnPresentation` carries an optional complete `model: { modelId, providerId, name }`
identity resolved before child creation, and an optional `agentId` after creation and initial-task
delivery succeed. The enclosing tool status owns the spawning/completed/failed lifecycle, not the
child's later work. Use the catalog `model.name` for the inline label, or a generic sub-agent label
when absent; never infer model identity from task titles or raw tool data. The daemon retains the
resolved identity across history loads and restart. Older daemons may omit this additive
presentation; older clients can use raw tool data, which remains present for `agent_spawn` even
with `omitToolData: true`. No protocol-version bump is required.

Cloud exposes WorkOS authentication and organization management. Use `getCloud()` for local
status, `startCloudAuthorization()` and `completeCloudAuthorization()` for PKCE sign-in,
`mintCloudAccessToken()` for a verified access token, and `disconnectCloud()` for local sign-out.
`listCloudOrganizations()`, `createCloudOrganization()`, and `deleteCloudOrganization()` manage
the connected user's organizations. Desktop bootstrap includes the Cloud snapshot; follow
`cloud.updated` replacements and keep the greater version.

Focused agent responses and agent bootstrap include the current module-contributed slash-command
catalog. `invokeSlashCommand` executes one through its owning module, while
`agent.slash_commands.updated` carries complete catalog replacements discovered at turn time.

## Happy links

Agent text mentions Happy entities and files with ordinary Markdown links to `happy://` URLs, as
API.md specifies under "Happy links":

| Kind                         | URL                                                          |
| ---------------------------- | ------------------------------------------------------------ |
| Artifact, or one version     | `happy://artifacts/<id>`, `happy://artifacts/<id>?version=2` |
| Agent                        | `happy://agents/<id>`                                        |
| Project                      | `happy://projects/<id>`                                      |
| Workspace                    | `happy://workspaces/<id>`                                    |
| Service                      | `happy://workspaces/<workspaceId>/services/<id>`             |
| Surface                      | `happy://surfaces/<id>`                                      |
| User                         | `happy://users/<id>`                                         |
| File in an agent's workspace | `happy://agents/<id>/files/<path>#L42-L50`                   |
| File in a workspace          | `happy://workspaces/<id>/files/<path>#L42`                   |
| Settings page                | `happy://settings/<page>`, such as `providers`               |

A file link may equally use the API's `happy-file` form,
`happy-file://agents/<id>/<path>#L42-L50` or `happy-file://workspaces/<id>/<path>`, which puts the
path straight after the target. Both forms name the same file and parse to the same value.

This package holds the one implementation, so every client and the daemon agree on what a link
names:

- `parseHappyUrl(url)` returns a `HappyLink`, either `{ type: "reference", reference }` with a
  `HappyReference` `{ kind, id, version?, workspaceId? }`, or `{ type: "file", file }` with a
  `HappyFileLink` `{ target, path, lines? }`, or `{ type: "settings", page }` with a page from
  `HAPPY_SETTINGS_PAGES`. It returns `undefined` for anything malformed,
  including the Happy mobile app's own deep links. An instance link,
  `happy://<instanceId>/artifacts/<id>`, parses to the same value with `instanceId` set, and
  `formatHappyUrl` writes one when `link.instanceId` is set. Open an instance link only on the
  daemon or roster entry whose health `instanceId` matches, never on another, and open a
  `happy://` URL arriving from outside the app only when it carries an instance ID.
  `isHappyUrl(url)` tells whether a URL is one
  Happy owns, well-formed or not; never hand such a URL to the operating system or a browser.
- `formatHappyUrl(link)`, `formatHappyReferenceUrl(reference)`,
  `formatHappySettingsUrl(page)`, and `formatHappyFileUrl(file, scheme?)` write canonical URLs and throw a `TypeError` for anything the
  grammar cannot express. `formatHappyFileUrl` writes the `happy://` form by default, and the
  `happy-file://` form with `scheme` `"happy-file"`.
  `formatHappyMarkdownLink(link, label?)` writes a ready-to-paste `[label](happy://…)` with the
  label escaped.
- `parseHappyLinks(markdown, { streaming? })` splits text into `text` and `link` segments, and
  `replaceHappyLinks(markdown, replace, { streaming? })` substitutes each link in the Markdown
  source. Each match carries the parsed `link` (undefined when malformed), its `label`, whether it
  is an `image`, its `source`, its `syntax`, and its `display`: `"button"` when the link's title
  is exactly `button`, as in `[Add tokens](happy://settings/providers "button")`, otherwise
  `"link"`. Links in code spans, fenced code, or after a backslash stay text.
- With `streaming: true`, both drop a trailing unfinished Happy link, from `[label]` on, while its
  destination could still become `happy:` or `happy-file:`. `happyLinkPartialLength(markdown)` reports how many
  characters that is.
- `renderHappyLinksAsText(markdown, resolve?)` is the plain-Markdown fallback. An entity link
  becomes the name `resolve` returns, else its label, else `happyReferencePlaceholder(reference)`;
  a file link becomes its label or its decoded path; a settings link becomes its label, or
  "Settings" when it is blank. `escapeMarkdownText(text)` is the escaping it
  uses for names.

Show an entity link as a link whose text is the entity's live title, falling back to the label the
agent wrote, and indicate a busy entity on it. Show a file link with its label as written, and
open it read-only inside the reader's own conversation: resolve an agent target through
`GET /v0/agents/:agentId` to its `workspaceId`, then read the file from that workspace. Show a
settings link with its label, and open that settings page; it only navigates and never changes a
setting. Show it inert when the client has no such page. Show a link whose `display` is `"button"`
as a button that opens the same thing. Show malformed and unresolvable links as inert text, never
as buttons.

**Share links.** Agents and the daemon write every Happy link as a share link, an instance link
carried in the fragment of a `https://link.happy.page/#1/<instanceId>/<rest>` URL, always as a
Markdown link with an empty label: `[](https://link.happy.page/#1/<instanceId>/agents/<id>?as=task)`.
Clients show the item's current name and ignore any label.

- `parseHappyShareUrl(url)` returns `{ link, as? }`, where `link` is the instance link it carries
  (`instanceId` always set) and `as`, from `HAPPY_SHARE_LINK_ROLES`, says what an agent is for
  display only. Anything that is not exactly a share link returns `undefined` and is an ordinary
  web address.
- `formatHappyShareUrl(link, { as? })` writes the canonical share link for an instance link to an
  entity or a file, and `formatHappyShareMarkdownLink(link, { as? })` the empty-label Markdown
  link. Both throw a `TypeError` for a link without `instanceId`, a settings link, or `as` on
  anything but an agent.
- `parseHappyLinks` and everything built on it read a share link in Markdown as the instance link
  it carries, and while streaming hide a destination that could still become one.

**Legacy reference tags.** Older history holds `<happy-KIND id="…"/>` reference tags. Nothing
writes them any more, but the Markdown functions still read them onto the same model, reporting
`syntax: "legacyTag"` with an empty label. `rewriteLegacyHappyReferenceTags(markdown)` turns them
into empty-label `happy://` links, so a renderer that handles Happy links in its link component
shows old history too.

## Media layouts in text

Agent text may arrange media already shown in the conversation with plain HTML blocks such as
`<div style="display: grid; grid-template-columns: 1fr 1fr"><img src="a.png"><img src="b.png"></div>`,
as API.md specifies under "Media layouts in text". This package holds the one splitter and parser:

- `splitMediaLayoutBlocks(markdown)` splits text into `markdown` and `layout` segments that join
  back to the input. A block starts at a line beginning with `<div`, `<section`, `<figure`, `<p`,
  or `<img`, outside code, and runs until its root element closes, across blank lines. A block
  without an `<img` stays Markdown. A block that never closes is the last segment, with
  `complete: false`: hold it while the text streams, and show it as Markdown once it is final.
- `parseMediaLayoutHtml(html, resolve)` reads one block, or `present_files`' layout, into
  `MediaLayoutNode`s. `resolve(src)` returns an index into a list of items the caller builds, or
  `undefined`; the result reports the indexes `placed`, what was `ignored`, and whether content
  was `truncated` by a limit. Resolve each `src` to the most recent earlier media item for which
  `mediaSourceMatches(item.source, src)` holds, and show the tree with those items as a `tree`
  layout. Show the block as Markdown when nothing was placed or content was truncated.
- `stripMediaLayoutBlocks(markdown)` is the fallback for surfaces that cannot show blocks.

Never load a `src` yourself; show only the matched item's snapshot.

Historical tool calls retain their names, arguments, results, and opaque legacy presentations.
Retired message blocks and suggested-reply provenance remain passive data. The client sends
`Happy-Protocol: 35` so older compatible daemons preserve those calls in history. Structured
user-input questions and permission requests continue to use their own protocol.
