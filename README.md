# Jellyfin for Spool

The Jellyfin provider for [Spool](https://github.com/spool-player/spool): sign in to a Jellyfin server,
browse and search its libraries, play with the server's own transcoding when needed, keep watched
state and resume points in sync, watch together with SyncPlay, and let other Jellyfin clients control
Spool. Spool bundles it and keeps it up to date from this repository's releases.

| | |
| --- | --- |
| `manifest.json` | Identity, capabilities, screens and item actions (package format 3) |
| `logic/provider.mjs` | Sign-in, catalogue, playback, bandwidth endpoint, item actions, SyncPlay |
| `logic/items.mjs` | Jellyfin JSON to Spool's item shape |
| `logic/profile.mjs` | The DeviceProfile sent with every playback request |
| `logic/events.mjs` | The server's websocket, as group, remote-control and change events |
| `logic/discovery.mjs` | Validated manual candidates and UDP sender correction |
| `logic/wire.mjs` | Exact signed-64-bit tick request encoding |
| `logic/settings.mjs` | Optional native preferences and application-owned DisplayPreferences documents |
| `logic/remote.mjs` | Negotiated outbound session control and occurrence-aware remote queues |
| `logic/downloads.mjs` | Exact-edition original files, HTTP progressive encoding and session cleanup |
| `logic/livetv.mjs` | Live TV: lineup, guide windows, On Now, and closing opened live streams |
| `ui/Login.qml` | Service labels and Quick Connect operations for Spool's compiled `ServerLogin` |
| `ui/Picker.qml` | Download edition selection plus compiled item pickers and device controls |
| `ui/Settings.qml` | Signed-in server-user language and audio/subtitle defaults with policy-aware editing |

Several users and several servers can be signed in at once. Each account's group is its server ID,
so users of the same server form one Spool profile set: one of them watches at a time, the set has its
own startup choice (always this user, or ask at startup), and different servers are shown together.
Jellyfin has no Home/PIN activation, so switching users of a server reuses each user's saved session.
Add profile and Sign in again on an existing server open its account chooser
directly, preserving reverse-proxy base paths. The saved session is never reused
to authenticate another viewer: each account retains its own token and user policy.
Authentication completes with public account metadata; session credentials reach
the host only through the private draft configuration event.

Generic login, server identity, item-action and device-control layouts are precompiled
into Spool, not shipped as duplicate provider screens. Use this provider with the
matching Spool build exposing `ServerLogin`, `ProviderActionPicker` and
`ProviderRemoteControls`. Local playback/appearance settings remain in Spool;
this provider's settings edit the signed-in user's Jellyfin server preferences,
which also affect other Jellyfin clients. Unsupported fields and policy-denied
preferences are read-only. Reload and failed saves retain unsaved edits; only
Save changes writes the changed fields, and closing cancels pending requests.
Changes already accepted by the server are not rolled back by closing.

Playback and protected trickplay sheets use the owning account's full
`Authorization: MediaBrowser …` header, including the saved device identity.
Negotiated playback URLs stay on the account origin and omit query credentials.
Sidecar subtitles and tracks negotiated for external delivery carry their own
selected-edition URL and reuse those playback headers. Relative URLs preserve
the configured server base path; foreign or malformed subtitle URLs are omitted
without failing playback, and query credentials are removed from subtitle metadata.
Each playback result carries its own sheet `urlTemplate`, tile geometry and
interval, bound to the exact selected media source; a missing or invalid map
does not borrow another edition's images or fail playback. Preview URLs contain
no account token. The host fetches and caches sheets through its native,
account-scoped preview loader, including remote-control previews; it does not
decode every sheet at playback start.

The sheet URL and media-source selector follow Jellyfin's
[TrickplayController](https://github.com/jellyfin/jellyfin/blob/master/Jellyfin.Api/Controllers/TrickplayController.cs).

Details request catalogue data; the `Trickplay` map is loaded when resolving
playback or inspecting a remote player. When `videoPreviews` is false, playback
does not make its preview-only item request, and remote snapshots omit both the
field and descriptor. Chapters, media sources, tracks, artwork and skip markers
remain available. Remote metadata caches distinguish the preference, so turning
previews back on can load the selected edition's sheets.
Spool reads chapters from the media stream. Jellyfin's preview endpoint provides
sprite sheets.

## Live TV

The `liveTv` capability is offered only while the signed-in user may watch Live
TV and the server has at least one channel; it is re-checked when the user's
policy changes. `channels` pages the lineup in the server's channel order, with
what is airing on each channel. `guide` returns the programmes overlapping a
window of at most 24 hours on at most 100 channels of one lineup, in start
order. `onNow` lists airing programmes with their channel; `guideRange` is the
span the server holds guide data for.

A channel plays at its live edge: the server opens the live stream, playback
reports carry its `LiveStreamId`, and stopping closes it (and the transcode, if
any) even when the stop report fails, so the tuner is released. A source is
live when it is a TvChannel (named in `resolve`'s `itemType`) or the server
calls it infinite; another source the server opens on request stays an ordinary
video. Live sessions offer no seeking past the buffer, no trickplay and no skip
markers. Remote
`ChannelUp`, `ChannelDown` and `Guide` commands arrive as Spool commands.

## Local downloads

`download({itemId, mode, variantId?, maxBitrate?, maxHeight?}, host)` returns a
finite authenticated media resource. Multiple editions open this provider's
edition picker; its only answer is `variantId`. An unavailable selected edition
never falls back to another file. Downloads require the current account's
`EnableContentDownloading` permission (`download_forbidden`) and the item's own
`CanDownload` (`download_unavailable`). Only finite local files are accepted:
live sources, remote media, discs, virtual items and multipart movies are rejected
rather than silently saving an incomplete part.

Original mode uses `/Videos/{itemId}/stream?static=true&MediaSourceId=...`, retaining
the selected container and a known safe byte size (`/Audio/` for a song). Transcoded mode separately
negotiates `/Items/{itemId}/PlaybackInfo` with an HTTP MP4/H.264/AAC device profile,
direct play/stream and video/audio stream copying disabled. Bitrate defaults to
8 Mbit/s unless explicitly selected; explicit height and bitrate ceilings are
sent to the server, which can also impose its own account/network limits.
The height constraint is paired with a source-aspect width constraint because
Jellyfin's bitrate resolution normalizer discards a height-only limit. If source
dimensions are unknown, an explicit height request fails rather than being ignored.
A song is converted to AAC in MP4 from `/Audio/{itemId}/stream.mp4`, which Jellyfin
sends once the whole song is converted.
Both video and audio encoding permissions are required, for a song only the latter. A server that cannot
negotiate genuine progressive output reports `download_transcode_unavailable`;
an HLS/DASH playlist or copy-only result is never returned as a download.

The negotiated `/Videos/{itemId}/stream.mp4` HTTP response is the complete growing
progressive file, with unknown encoded size. Authentication stays in the account's
authorization header; generated query credentials are removed and foreign-origin
URLs rejected. Each download has its own server-issued `PlaySessionId`, unrelated
to active playback or watched-state reports. The opaque cleanup record contains
only account/device/session identities. `downloadRelease` calls
`DELETE /Videos/ActiveEncodings` with both device and session on completion,
failure or cancellation; it never stops another download or the player's session.

These choices follow Jellyfin's
[progressive VideosController](https://github.com/jellyfin/jellyfin/blob/master/Jellyfin.Api/Controllers/VideosController.cs),
[device negotiation](https://github.com/jellyfin/jellyfin/blob/master/Jellyfin.Api/Helpers/MediaInfoHelper.cs)
and [session-scoped encoding cleanup](https://github.com/jellyfin/jellyfin/blob/master/Jellyfin.Api/Controllers/HlsSegmentController.cs).

## Diagnostics

The final current format-3 host provides `log` and `isLogEnabled` directly. Trace logging
reports local/remote preview availability and download negotiation choices;
debug records download protocol outcomes and encoding release; warnings identify
HTTP status failures without including account names, tokens, URLs or raw server
payloads. Trace is opt-in through `spool.provider.trace`; expensive diagnostic
fields are constructed only when enabled.


Optional features use exact boolean declarations, not the application version:
`artworkOwners` preserves inherited thumbnail/backdrop owners and
`speedTest` enables native throughput probes. Feature availability comes
from exact host/account negotiation, not application version strings. Inherited
thumbnail/backdrop tags require owner support; own artwork and ordinary
series/album fallbacks remain available without it. Current provider builds require
the current Spool host contract, including native logging; older hosts are not supported.

The boolean `suggestions`, `itemActions`,
`collectionEditing` and `playbackQueueReporting` capabilities add
bounded server suggestions, permission-aware menus, occurrence-aware playlist
editing and native NowPlayingQueue reporting. Search runs dedicated Series and
mixed-type queries concurrently, prioritizes Series, deduplicates and returns a
bounded complete top-N set rather than an index continuation. Suggestions use
Jellyfin's favorite/liked-plus-random video query, never Continue Watching.

Item menus offer **Like**, **Dislike** and **Clear personal rating** for movies,
shows, episodes, music and books. The menu reflects the signed-in user's current
rating and rechecks the item before applying an action. Personal ratings use
Jellyfin's rating endpoint and leave favorites, watched status and resume position
unchanged. They are available to ordinary viewers without server editing rights.

Permissions are loaded only when opening an action/editor and cached per source;
authorization failures, user-change notifications and reconnects invalidate the
account policy. Cold menus fetch item metadata and account policy concurrently;
collection pages load their type without re-reading unused edit permissions.
Server-editing actions also check policy before mutation. On Jellyfin 10.9 and
later only a playlist's owner and the users it is shared with to edit may change
it through `/Playlists/{id}`, administrators included, so playlist editing asks
for the current user's share (`/Playlists/{id}/Users/{userId}`). A playlist the
user can see but is not shared with, such as another user's public playlist or a
library `.m3u`, is read-only to them. Servers before 10.9 have no shares and
check nothing, so there explicit item edit rights, ownership or administrator
policy decide. Playlist edits use opaque occurrence IDs; collections permit
membership removal but not reordering. Those who may edit a playlist rename it
through `POST /Playlists/{id}`. Everything else Jellyfin renames only through
the administrator-only metadata endpoint: collections, playlists before 10.9,
and playlists not shared with an administrator, so those renames are offered to
administrators alone. Start/progress reports
reuse a source-owned encoded queue snapshot, preserving duplicates without
re-serializing every entry on unchanged progress. Each revision is validated
before replacing the cached queue; stop reports are
unchanged. Backend permission failures are not host-upgrade notices.

`remoteTargets` adds outbound control independently of inbound remote
commands and SyncPlay. Discovery asks `/Sessions?controllableByUserId=...`, checks
the session's nested media-control capabilities and excludes this installation.
Selecting a device only reads state. Unknown duration/volume and nonexistent
command acknowledgements stay absent; stream controls use native stream indices.
Each poll reads fresh session state and reuses successfully normalized current-item
metadata. Preview-enriched metadata also serves non-preview polls and track commands.
Concurrent cold operations own separate metadata requests, so cancelling one does
not cancel another; failed metadata reads can retry on a later poll.
Queue rows preserve every occurrence, with missing metadata fetched in batches
of at most 50 unique IDs. Only the requested page is hydrated; a bounded identity
snapshot supplies subsequent pages and reuses metadata for repeated items.
Queue edits and replacement confirmation read occurrence identities without
fetching item metadata for the whole queue.

Remote queue edits **restart playback**, rather than pretending to mutate a
client's queue in place. A surviving current occurrence keeps its position;
removing it starts the nearest surviving successor at zero, and removing the
last entry sends Stop. Paused playback is restored only after the replacement
queue/current occurrence and position are confirmed. Uncertain mutations are
not retried blindly. General navigation, text and device-specific controls stay
in the provider picker and are offered only when the peer advertises them.
Available Jellyfin trickplay binds the playing item and media source; its tile
URL stays on the configured server origin and carries authentication only for
that origin. No local player state is changed to display remote previews.

The adapter follows Jellyfin's
[session controller](https://github.com/jellyfin/jellyfin/blob/master/Jellyfin.Api/Controllers/SessionController.cs).
Protocol fixtures and loopback exercises are not a claim of live-client support
for every command: the peer's advertised capabilities and server authorization
remain authoritative.

`playbackPreferences` exposes the signed-in user's audio/subtitle languages,
Default/Smart audio mode and Default/Smart/OnlyForced/Always/None subtitle mode.
Every write fetches current `Configuration` and `Policy`, respects
`EnableUserPreferenceAccess`, and posts only the four mapped changes merged into
the full configuration. It never writes administrator policy. Unknown or missing
enum values remain read-only; two-letter language normalization belongs to Spool.

`settingsStorage` uses one canonical lowercase UUID DisplayPreferences
record per document and signed-in user, partitioned by client `Spool`. Only
`CustomPrefs["spool.data.v1"]` contains application JSON; unrelated DTO fields and
CustomPrefs survive writes/deletes. Jellyfin GET and POST both send `userId` and
`client` through the configured server base path. Values, including JSON null,
are bounded to 64 KiB UTF-8 and 16 container levels; absence is distinct from null.
Malformed, too-deep or oversized existing data is never automatically overwritten
or deleted. This replacement-only store advertises `conditionalWrites:false` and
rejects any supplied revision condition before HTTP. It provides no atomic CAS
guarantee. Missing endpoints and permission failures are reported separately from
authentication failures or a missing-host update notice.

These adapters follow Jellyfin's
[DisplayPreferences controller](https://github.com/jellyfin/jellyfin/blob/master/Jellyfin.Api/Controllers/DisplayPreferencesController.cs).
Their stateful protocol fixtures cover preservation, per-account/document
isolation, complete enum round-trips, policy denial, null/absence, conditional
rejection and document size/depth/corruption boundaries.

The `speedTest` capability lets Spool measure each account's route using Jellyfin's authenticated
`/Playback/BitrateTest?size={bytes}&_={nonce}` endpoint. The provider preserves the server's reverse-proxy
base path and sends the account token in the authorization header, not the URL. Spool's native host
performs the streaming benchmark and chooses the bitrate and number of parallel requests.

Playback uses the session's quality override first. Otherwise, “No limit on the local network” takes
precedence when Jellyfin's `/System/Endpoint` reports `IsLocal` or `IsInNetwork`; its ceiling is 1 Gbit/s.
Next come the manual settings preference, Spool's measured bitrate, and the existing 120 Mbit/s fallback.
Local classification is requested only when the unlimited preference can apply; if it fails, playback
keeps the manual, measured, or fallback ceiling rather than assuming the route is local.

Height limits remain in force on local routes. A remux uses the server's
negotiated URL, never an unbounded static-file fallback; forced transcoding
disables video stream copy and fails if no transcoded stream is available.
Codec restrictions never advertise an unsupported fallback output codec.

SyncPlay members can set the group's repeat and shuffle modes, which every member
receives with the group's queue, and can stop the group waiting for them while
they buffer (`SetIgnoreWait`, for this member only).

The user's own routes take the form that names the user with `userId` on
Jellyfin 10.9 and later, never the hidden `/Users/{id}/…` aliases the server
keeps for old clients; servers before 10.9 have only that older form, so they
get it (10.8.13's OpenAPI: latest items, trailers and special features are
among them). The source reads the server's version once a session from
`/System/Info/Public`. Servers before 10.9 cannot set a resume position, so
`progress` fails there with `progress_unavailable` without a request, and they
start Quick Connect with a `GET` where later ones take a `POST`. `/Items/Filters`
stays: Jellyfin 12.4's `Filters2` lacks years and ratings.

Playback, resume updates, and SyncPlay send decimal tick integers without rounding
through JavaScript numbers; invalid or overflowing values fail before HTTP.
Subtitle Off remains `-1`, and playlist rows preserve their occurrence identity as
`entryId` separately from the media ID.

Manual DNS addresses without a scheme try HTTPS first, then HTTP on the supplied
port (or 8096), then the default HTTP port. Private addresses and localhost try
HTTP on the supplied port (or 8096) first. Explicit schemes, ports, and base paths
are preserved; explicit HTTPS never falls back to HTTP. Each candidate goes through
Spool's origin approval before probing. UDP discovery corrects advertised literal
IP addresses to the packet sender while preserving DNS names, schemes, ports, and
base paths.

Login asks the network for servers with Jellyfin's UDP discovery (port 7359) as soon as it
opens and repeats every few seconds while a server is being chosen, so servers on the local
network appear without a button. Discovery itself never grants a server origin: selecting a
result still uses normal origin approval before sign-in.

Quick Connect is offered only when `/QuickConnect/Enabled` returns true.
Unavailable discovery leaves password login usable and offers an availability retry.

## Development

The SDK under `sdk/` is pinned from Spool (`sdk.lock.json`; `tools/check-sdk.py` verifies it).

```
cmake -S sdk -B build/sdk && cmake --build build/sdk
build/sdk/provider-contract-runner tests/contract.mjs
QV4_FORCE_INTERPRETER=1 build/sdk/provider-contract-runner tests/contract.mjs
VERSION=$(python3 -c 'import json; print(json.load(open("manifest.json"))["version"])')
python3 sdk/spool-provider.py build . --output "dist/spool.jellyfin-$VERSION.szo"
python3 sdk/spool-provider.py validate "dist/spool.jellyfin-$VERSION.szo"
```

`tests/contract.mjs` runs the provider against a scripted server in Qt's JS engine, the one Spool uses.
Catalogue pagination terminates on empty backend pages even with a stale positive total;
nonempty pages advance by the raw row count before invalid IDs are filtered. Contradictory
totals and missing row positions disable seeking for that page. Playback contracts exercise partial source and track
metadata, same-edition delivery fallback, protected subtitle URLs, and exact intro, credits,
resume, and progress ticks. Transport fixtures check stable error codes and credential-free
diagnostics for HTTP failures, malformed responses, and timeouts.
Download contracts cover ambiguous/selected editions, HTTP encoding quality,
separate cleanup sessions, HLS/copy/foreign-origin rejection, permissions and
non-finite/multipart rejection. Preview contracts cover disabled metadata and
remote cache transitions. Fixture hosts use the same logging contract as production.

For an actual transport/codec smoke against a disposable Jellyfin server with one
generated movie, use `node tools/download-smoke.mjs /private/path/account.json`
with `ffprobe` on PATH. The private JSON contains `server`, `userId` and `token`;
the tool never prints credentials or URLs. It transfers both modes, checks complete
media and original byte size, verifies H.264/AAC at the requested height, and releases
the generated encoding even when a transfer/probe fails.
Run `python3 tests/download-smoke.py` with Node.js and FFmpeg to exercise the same
tool against generated media on loopback.
To try a checkout in Spool without releasing it, configure Spool with
`-DSPOOL_PROVIDER_OVERRIDES=spool.jellyfin=/path/to/spool-jellyfin`.

## Releasing

Release **0.2.27** needs Spool 0.12.0 or later. It adds:

- Save songs for offline use, as the original file or a smaller copy.
- **Download in browser** on supported desktops. The link includes your reusable sign-in
  key. Spool asks before opening it.
- Songs above your quality limit play, and Spool says why something is converted.
- A play counts once, also after a lost connection or offline, and carries its real date.
- Search finds more series.
- Sign in with an address copied from the browser; the usual ports are tried by themselves.
- Live TV returns after a failed check and frees tuners it no longer uses.

With Spool after 0.13.0, playlists, collections and artists show everything in the right
order, random lists show each title once, skip buttons fit the version that plays, and
audiobooks (`m4b`) can be saved.

Release **0.2.18** needs a Spool build that knows the `liveTv` capability; older
builds refuse the package and keep the provider they have. Publish it in the
store under the 0.2.17 entry's `releases`, with `requires: ["liveTv"]`, so older
builds, which read only the entry's own version, are never offered it. It adds:

- Live TV: channels, the programme guide, On Now, live playback with stream
  closing, and remote channel up/down and guide commands.
- Multi-episode files carry their ending episode (`episodeEnd`).
- Protocol hardening from #1: stricter URL, ID and response-shape validation;
  remux then transcode fallback that refuses targets the device cannot decode;
  skip markers with missing or backwards times are dropped; scrub previews only
  when their tiles fit the player's texture limits; subtitle links to other
  origins or carrying credentials are dropped; malformed replies read as a
  connection error; direct-play URLs carry the opened `LiveStreamId`; and the
  download edition picker is keyboard-navigable.

Release **0.2.15** makes browse listings seekable: Spool can ask for any row with
`offset` and load only what is on screen of a large library.

Future packages use `.szo` (Spool Zstandard Object): unchanged format-3 zstd
USTAR bytes, selected with the pinned SDK's explicit `--output` option. Existing
published archive names, URLs and digest pins remain immutable.

Bump `version` in `manifest.json`, then push a `v<version>` tag. The workflow runs the contract,
builds the package, attaches it with `spool-provider.json` to a GitHub release and asks the Spool
provider store to pick it up. Spool installs updates from there according to each viewer's update
setting.

MPL-2.0; see LICENSE and NOTICE.

## Service icon

The unmodified Jellyfin icon is by the Jellyfin Project, licensed CC BY-SA 4.0. See assets/JELLYFIN-LICENSE.txt and https://jellyfin.org/docs/general/contributing/branding/. The icon identifies the connected service; this is an independent Spool integration, not an official Jellyfin client. See [asset attribution](assets/BRANDING.md).
