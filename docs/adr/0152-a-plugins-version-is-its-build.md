# 0152 — A plugin's version is its build, and nobody asks for an upgrade

- **Status:** superseded by [0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-13
- **Amends:** [ADR 0102](0102-a-registration-follows-the-build.md) — "the refresh button stays"
- **Amends:** [ADR 0106](0106-ask-which-build-not-which-file.md), [ADR 0131](0131-a-cache-asks-what-changed.md) —
  what the desktop copy keys on

## Context

Every first-party manifest said `version: "1.0.0"`, and so did every `package.json`, for the whole
life of the project. The number was never bumped and never could have been: a plugin is rebuilt every
time a shared package changes, dozens of times a day, and nobody was going to edit fifteen files for
each one. So the one field named "version" told every reader nothing, and the places that needed to
know whether a build had changed had all quietly stopped reading it — the registry compares whole
manifests, the shell compares entry URLs, the desktop copy compares fingerprints of file lists.

ADR 0102 made the platform adopt rebuilds on its own, and then kept a **Refresh** button and a
`POST /api/plugins/:id/refresh` route "to say now". Beside a version badge reading `1.0.0`. Neither
was a decision anybody could make usefully: the answer to "the origin has a newer build" is always to
take it, and the clock already had.

Checking that the automatic path really reaches everybody turned up three places where it did not.

1. **The desktop copy re-asked about almost every file.** `LocalOrigin` answers a content-hashed
   plugin asset from the copy without asking the server — but it recognised a hash as `-[0-9a-f]{8,}`,
   and Vite's hashes are base64url (`index-of8ghswA.js`). **11 of the 1193** first-party files matched.
   The other 1182 went upstream on every load of an app whose copy held every one of them: exactly the
   per-file checking ADR 0106 and 0131 were written to remove, done by a different part of the app.
   The server had made the same mistake once and fixed it in its own copy of the rule.
2. **A rebuild during a copy never reached the copy.** `PluginAssets.run()` refused a call made while
   a pass was running, and the pass wrote down the registry version it saw _at the end_. A second
   plugin adopted mid-pass therefore announced a version that the pass then recorded beside file lists
   from before it — and every later pass saw a settled copy.
3. **Two adoptions in one second were one announcement.** The registry version was
   `max(updated_at)` in whole seconds. A shared package re-hashes every plugin, and the sweep adopts
   them as their builds land, so two in one second is ordinary — and the second one's number had not
   moved, which is the only thing the desktop gateway and the service worker look at.

## Decision

**The build writes the version, the platform adopts it without being asked, and nothing about it is
shown to anybody.**

- `scripts/vite-note-plugin.mjs` writes `version` into `plugin.json`: sha256 over the manifest and the
  bytes of every file it lists (source maps excluded), sixteen hex characters. Bytes and not names,
  because a file copied in `writeBundle` keeps its name, and the manifest carries data no name
  reflects. Deterministic — rebuilding the same sources moves nothing. A version in `manifest.ts` is
  ignored; none of them has one any more, and neither do the plugins' `package.json` files.
- The manifest schema's `version` is optional. `PluginRegistry` stores the build's version, or a
  digest of the manifest when a build wrote none — which moves whenever an entry's content hash does.
- `POST /api/plugins/:id/refresh`, `registry.refresh`, `api.refreshPlugin`, the Refresh button and the
  version badge are gone. `npm run plugins:sync` runs the same sweep as the clock and announces only
  when something moved.
- The shell no longer says "X was updated" — not on launch and not live. A plugin arriving or leaving
  is still said; a rebuild is background work.
- `isContentHashed` lives in `@note/protocol` and is the one rule the asset proxy and the desktop copy
  both use.
- `PluginAssets` records the version a pass _started_ at, and a run asked for during a pass is queued
  once rather than refused.
- The registry version is milliseconds.

## Consequences

The upgrade path is a chain with no human in it — build, clock, socket, every window, the desktop
copy — so it is tested as a chain: `plugin-live-update.integration.test.ts` (a real origin rebuilt
under a server with its clock on, two sockets told, nothing sent while nothing moved, two quick
rebuilds with two numbers) and `e2e-offline/plugin-update.spec.ts` (a rebuild written into the `disposable`
fixture's `dist` under the running stack: a browser tab and a desktop window both run the new code
without a reload, the desktop copy swaps the entry, and the new code is what it serves offline).

- **Fixes 1 and 2 are in the desktop main process**, so they reach nobody until an installer is
  published (ADR 0101). An installed app keeps asking about 1182 files per load until then; everything
  on the server and in the shell reaches it on its next launch.
- An administrator has no way to force a re-read. If an origin is up and the clock is off
  (`PLUGIN_AUTO_REFRESH_MS=0`), the proxy's stale-asset signal is what remains, as in ADR 0102.
- Every installed plugin is adopted once after this lands, because its stored manifest says `1.0.0`
  and the origin's now says a digest. That is one `pluginChanged` per plugin, once.
- `plugins:sync` no longer reports an unreadable origin as a failure; like the clock, it leaves that
  plugin's registration alone. Install failures still fail the Job.
