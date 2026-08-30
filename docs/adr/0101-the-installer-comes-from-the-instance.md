# ADR 0101 — The installer comes from the instance

- **Status:** accepted
- **Date:** 2026-08-30
- **Follows:** [ADR 0039](0039-the-desktop-app-is-a-local-origin.md) — the desktop app is a local
  origin, and the shell comes from the server
- **Needs:** [ADR 0100](0100-a-token-is-not-a-session.md) — a token is not a session

## Context

[ADR 0039](0039-the-desktop-app-is-a-local-origin.md) made the desktop app take its **shell** from
whichever server it is pointed at, and cache it. Upgrading a server therefore upgrades every desktop
client, the same way it already upgrades every browser, and that is why there has never been an
auto-updater for the native part.

It only carries half of the app. The other half — this process, the preload, Chromium — cannot arrive
that way, and the shell's own contract check is the thing that notices: a client too old for the
server's shell refuses it, falls back to its bundled copy, and says a new installer is available.

Which was true, and useless. There was nowhere to get one. The installer was a file somebody built on
their own machine and emailed, and the settings line saying "a new installer is available" pointed at
nothing.

## The decision

**An instance serves the installers for its own desktop app**, and the app updates from the instance
it is pointed at.

### Storage, and the one place content-addressing is wrong

Releases live in object storage under `releases/<version>/<platform>/<file>`, with a row in
`desktop_release` per `(version, platform)`.

Every other object in this system is content-addressed (`BlobStorage.key`), which is right when the
same bytes can arrive from two people and wrong here. electron-updater reads a `latest.yml` that names
a file and then asks for **that file by that name**; a content-addressed store would need a second
table mapping one to the other, which is the release table doing the same job twice. The digest is
still computed and kept, because it is what the updater checks the download against.

### electron-updater, not a download loop

The download is the easy half. What follows it is per-platform and unpleasant: NSIS wants the
installer spawned with particular flags and the app gone before it runs, an AppImage has to replace
the file it is currently executing, and macOS needs the bundle swapped and re-signed atomically.
Hand-rolling that is how an updater bricks an installation on the one platform nobody tested.

electron-updater is the library our own build already produces metadata for. `electron-builder.yml`
carries a `publish` block for a provider nobody publishes to — that is what makes it emit the
`latest*.yml` channel files at all — and those files are uploaded verbatim and served back unchanged.

### The feed is a runtime value

Every other Electron app knows at build time where its updates live. This one cannot: it is pointed at
an instance on its first run, and _that_ instance is the one whose releases it should take. So the URL
in the build config is a placeholder and `setFeedURL` is called with the configured server before
every check.

### Authenticating the updater without minting anything

The feed is behind `requireUser`. An instance that answers "which Note is this and what version does
it run" to anybody has told a stranger the first half of an exploit for a version they can look up.

That left the main process needing a credential it did not have. Minting one from the held refresh
cookie is the obvious idea and is **wrong**: refresh rotates, so a second consumer races the window,
and reuse detection would revoke the family — the app would sign itself out to check for an update.

So nothing is minted. Every `/api/*` request the window makes already passes through the app's own
loopback proxy carrying the bearer it has, and `LocalOrigin` remembers the last one. It is always
current, because the page refreshes it for its own reasons, and it adds no credential, no bridge
method and no second authentication path.

### Publishing is a token, downloading is a session

`POST /api/desktop/releases` needs the `releases:write` scope ([ADR 0100](0100-a-token-is-not-a-session.md))
and an administrator behind it, because it decides what every desktop client on this instance will be
upgraded to. Reading is a person wanting the app on a second machine, or their app asking whether it
is out of date, and needs a session and nothing more.

The upload is two calls, matching the blob upload ([ADR 0007](0007-every-byte-through-the-platform.md)):
describe the release and get a signed ticket, then stream the bytes against it. No multipart parser,
and nothing durable written until the bytes land — an upload that dies half way leaves no row claiming
a release that cannot be downloaded.

### A download is a navigation, so it needs a cookie

A 200 MB installer has to be fetched as a navigation: the browser streams it to disk with a progress
bar, where `fetch` would hold the whole thing in a Blob in the tab. A navigation carries cookies and
nothing else. So there is a second narrow cookie beside the media one from
[ADR 0007](0007-every-byte-through-the-platform.md), with every constraint repeated rather than
relaxed: `GET` only, `httpOnly`, `SameSite=Strict`, and a path of `/api/desktop` so it is attached to
nothing else.

## Consequences

- `nativeContract` goes to **2**: the shell now uses `window.note.update`, so an app built before this
  refuses the new shell and says so — which is exactly the mechanism ADR 0039 built, working.
- Two new tables' worth of state to back up, one of which is large. A release is the only thing in
  this system whose bytes are worth hundreds of megabytes and are entirely reproducible from a build.
- macOS still cannot be built here, and this does not change that. The platform is in the enum and the
  feed serves it the moment somebody uploads from a Mac.
- Nothing is public. An unauthenticated download endpoint would be the easy thing to want later; it
  should not be added without deciding, in an ADR, that the version of a private instance is fine to
  tell strangers.
