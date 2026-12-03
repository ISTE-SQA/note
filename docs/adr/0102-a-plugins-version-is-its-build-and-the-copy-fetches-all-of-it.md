# 0102 — A plugin's version is its build, the platform adopts it unasked, and the copy fetches all of it

- **Status:** accepted
- **Date:** 2026-08-30
- **Revised:** 2026-12-03
- **Absorbs:** 0105, 0106, 0131, 0152
- **Related:** [0004](0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md), [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md), [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md), [0101](0101-installers-and-updates-come-from-the-instance.md)

## Context

A plugin is installed by fetching `<url>/plugin.json`, validating it and storing it. The stored copy is
what the platform serves from then on: `/api/plugins/runtime` builds every client's mount list out of it,
and the asset proxy allowlists paths against it.

The manifest names content-hashed files (`frontend.entry` is `/assets/index-BQIjMPTe.js`), so the stored
copy is only true of the build it was read from. Every first-party plugin bundles `@note/editor-document`,
so editing that one package re-hashes all of them at once, and the development stack rebuilds on save —
a stale registration is produced by _typing_. The symptom points nowhere near the cause: documents that
will not open, or a change that "did not take". The manifest is also _data_ (container types and their
flags): rename a flag and every installed manifest still carries the old key, the schema defaults the new
one to `false`, and the feature stops working with no error anywhere.

A hand-maintained version number could not help. Every manifest said `1.0.0` for the whole life of the
project; a plugin is rebuilt dozens of times a day and nobody edits fifteen files for each one.

The desktop app has a second problem with plugin code. The local copy is a cache of requests that were
actually made, which is right for content and wrong for code: a bundle is loaded lazily in pieces — a
CodeMirror language mode when somebody writes a Rust code block, a dialog behind a menu, a font a diagram
uses. A dynamic `import()` that 404s with no server makes the container look broken, at exactly the
moment the offline copy exists for. And nothing can be enumerated after the fact: `frontend.assets` is a
prefix pattern and a plugin origin serves files, not listings.

## Decision

**The build writes the version and the file list, the platform adopts a new build without being asked,
and the desktop copy fetches every file of every bundle in advance, looking only at plugins whose build
moved.**

### 1. The build declares what it is

`scripts/vite-note-plugin.mjs` writes `plugin.json` in `generateBundle`, where every emitted file is in
front of it:

- **`frontend.files`** — every file under `assets/`, source maps excluded. No author maintains it.
  `frontend.assets` stays: **a prefix says what may be served, a list says what exists.** The proxy needs
  the first, a copy needs the second. Absence of `files` means "this plugin does not say", not "one file".
- **`version`** — sha256 over the manifest and the bytes of every listed file (source maps excluded),
  sixteen hex characters. Bytes, not names, because a file copied in `writeBundle` keeps its name and the
  manifest carries data no name reflects. Deterministic. A `version` in `manifest.ts` is ignored, and the
  plugins' `package.json` files carry none.

The manifest schema's `version` is optional; `PluginRegistry` stores the build's, or a digest of the
manifest when a build wrote none (which moves whenever an entry's hash does). `isContentHashed` lives in
`@note/protocol` and is the one rule the asset proxy and the desktop copy both use — Vite's hashes are
base64url, not hex.

### 2. The platform keeps every installation in step with its origin

Two triggers, because the two stale shapes show up in different places.

- **The clock.** `PLUGIN_AUTO_REFRESH_MS` (default 10 000; `0` turns it off) re-reads every enabled
  plugin's manifest and adopts the ones that changed. **It writes only when the manifest differs** — that
  is the design, not an optimisation: `updated_at` is what the registry version is derived from, so an
  unconditional write would be a `pluginChanged` every tick and every browser re-importing every plugin,
  forever.
- **The proxy** (`packages/server/src/plugins/assets.ts`). A 404 from the origin for a path the manifest
  **named** — the entry or a stylesheet — is a contradiction between registry and build, and triggers
  `syncFromOrigins`, single-flighted with a floor (`staleAssetCooldownMs`) because a rebuild 404s every
  plugin within milliseconds. A 404 under the `frontend.assets` prefix proves nothing and triggers
  nothing. The request that triggered it still fails; the announcement that follows makes the shell
  re-import the plugin.

**Adopting a manifest unreviewed grants nothing installing the plugin did not.** The origin is already
trusted to serve the JavaScript, which could change behaviour with no manifest change at all. The
_installation_ is the trust boundary and stays an administrator's act, as does `enabled`, which the sweep
never touches. Two refusals stay: a manifest that renamed its id is not adopted (it would strand every
container the old id created), and an unreadable or invalid manifest leaves the installation alone (a
restarting origin must not cost a working plugin its registration).

**Nobody is asked.** There is no refresh route, button or version badge. `npm run plugins:sync` runs the
same sweep as the clock, announces only when something moved, leaves an unreadable origin alone, and is
still the way to **install** a first-party plugin that is not installed yet. The shell does not announce
a plugin rebuild; a plugin arriving or leaving is still said.

The registry version (`PluginRegistry.registryVersion()`) is `max(updated_at)` **in milliseconds**,
announced on the socket's welcome and in every `pluginChanged`. In seconds, two adoptions in one second —
ordinary when a shared package re-hashes everything — announced one number, and everything keyed on it
read "nothing happened".

### 3. The desktop copy fetches every declared file, on every setting but "nothing"

`packages/desktop/src/store/plugin-assets.ts` copies every file each enabled plugin declares, not only
under "Everything". The walk ([0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)) copies _content_, a choice about disk; this copies _the
machinery that draws it_, and it is small and finite (about twelve hundred files, a few tens of
megabytes). **Plugin assets are exempt from the size limit's eviction** (`LocalStore.enforce` skips
them): evicting the document plugin's chunks to make room for a document means the document no longer
opens. Turning the copy off (`clear()`) takes them.

A pass asks what changed, not what it has, in three layers, cheapest first:

1. **The registry version has not moved** and the last pass was complete: nothing is asked at all.
2. **It moved**: `GET /api/plugins/bundles` answers `{id, version, name, fingerprint, declared}` per
   enabled frontend plugin. Plugins whose fingerprint matches are finished with.
3. **A fingerprint moved**: that plugin's paths come back (`?files=<ids>` only for those), its missing
   files are fetched, and — once all of them arrived and the manifest named them — its superseded
   generation is **pruned**. A disabled or removed plugin keeps its files.

The fingerprint is a truncated sha256 of the proxied paths in order, so "it matches" means "the list I
would be given is the list I hold". The route is **`requireUser`**, not `requireAdmin`: the copy asks it
with the signed-in person's bearer, and it says no more than the proxy already serves unauthenticated
(§2.3). `declared` means `frontend.files` alone — a manifest naming only a stylesheet has lazy chunks
nobody declared, and pruning against it would delete them.

The watermark is per plugin (fingerprint, file count, files held), recorded against the registry version
the pass **started** at; a run requested mid-pass is queued once, not refused. The desktop gateway learns
the registry version, persists it beside the copy and hands it to the window. **Verify mode** checks every
file anyway: on in development builds (`!app.isPackaged`) or with `NOTE_PLUGIN_VERIFY=1`. `LocalStore.clear()`
empties `meta` as well as `response`, because watermarks left behind a wipe tell the next pass its work is
done.

The settings panel (`OfflineSection.vue`) reports each plugin's files held against files declared, and
names any plugin that declared no files rather than rounding it away.

The shell cache uses the same idea — a build stamp in `native-contract.json`, see [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md) §3.

## Consequences

- A plugin rebuild reaches every open browser and desktop window on its own; plugin development is a
  live-reload loop. The chain has no human in it, so it is tested as one:
  `packages/server/test/plugin-live-update.integration.test.ts` and `e2e-offline/plugin-update.spec.ts`.
- An administrator cannot force a re-read. With the clock off, the proxy's stale-asset signal is what
  remains.
- An origin that is down costs one refused connection per plugin per tick, logged at debug. That is the
  normal state of a checkout before the first build finishes and must not be louder.
- The registry version also moves when a plugin's settings are written; that costs one small request
  and no file work.
- A container whose plugin has been copied opens with no server, whichever chunks it needs. The first
  copy still fetches everything, once; content-hashed names that are held are never asked for again.
- Third-party plugins built without `scripts/vite-note-plugin.mjs` are copied only as far as what has
  been used, until they declare `frontend.files`.
- Changes to the desktop main process reach an installed app only with a new installer ([0101](0101-installers-and-updates-come-from-the-instance.md)).

## History

- 2026-08-30 — The platform adopts rebuilt manifests on a clock and on a stale-asset 404; a refresh button stays (was ADR 0102).
- 2026-08-31 — The bundler writes `frontend.files`; the desktop copies every plugin file in advance and never evicts it (was ADR 0105).
- 2026-08-31 — The plugin copy keys on the registry version; `LocalStore.clear()` empties `meta` (was ADR 0106, plugin half; the shell half is in 0002).
- 2026-09-06 — `GET /api/plugins/bundles` with per-plugin fingerprints replaces the admin route and per-file checks; per-plugin prune (was ADR 0131).
- 2026-09-13 — The build writes the version; refresh route, button and badge removed; shared `isContentHashed`; registry version in milliseconds; passes record their start version (was ADR 0152).
- 2026-12-03 — The platform keeps its own copy of every bundle and the proxy serves from it; a stale-asset 404 now happens only for a build the copy does not hold (ADR 0233).
