# ADR 0102 — A registration follows the build

- **Status:** accepted
- **Date:** 2026-08-30
- **Follows:** [ADR 0004](0004-plugin-runtime-and-mounting.md) — a plugin is a URL

## Context

A plugin is installed by fetching `<url>/plugin.json`, validating it and storing it. The stored copy
is what the platform serves from then on: `/api/plugins/runtime` builds every client's mount list out
of it, and the asset proxy allowlists paths against it.

The manifest names content-hashed files — `frontend.entry` is `/assets/index-BQIjMPTe.js` — so the
stored copy is only true of the build it was read from. Rebuild the plugin and the registration
becomes a set of directions to files the origin has deleted. Nothing detects this. The shell goes on
asking for the old names, the proxy dutifully forwards each request to an origin that 404s it, and
every container that plugin draws fails to mount.

The repair was `npm run plugins:sync`, or its button in the settings dialog. Neither is a decision:
there is no version of "the origin has a newer build" where the answer is anything other than "take
it". What made it a manual step was only that nothing was looking.

It went wrong constantly, and the reason is that **nothing about the symptom points at the cause**.
Every first-party plugin bundles `@note/editor-document`, so editing that one package re-hashes all
fourteen at once, and the development stack rebuilds on save — meaning a stale registration is
produced by _typing_, with no build command anywhere in the session that caused it. What the user
sees is documents that will not open, or a change that "did not take" because their tab is still
running the previous bundle. What a test run sees is a spec about caching failing over a plugin
nobody touched.

And there is a second, quieter shape. The manifest is also _data_ — container types, their flags,
what a plugin may be asked to render. Rename a flag (`searchCapture` → `openCapture`, 2026-08-28) and
every installed manifest still carries the old key; the schema defaults the new one to `false`, and
the feature stops working with no error in the browser or the server log. No asset 404s, because the
bundle is fine. Only the registration is a month out of date.

## The decision

**The platform keeps every installation in step with the origin it was installed from, and does it
without being asked.**

Two triggers, because the two shapes above are visible in different places.

### The clock

`PLUGIN_AUTO_REFRESH_MS` (default ten seconds) re-reads every enabled plugin's manifest and adopts the
ones that changed. One comparison covers both shapes: because the content hash is _in_ the manifest, a
rebuild changes the manifest even when the manifest source did not change at all — and a renamed field
changes it when no asset moved.

**It writes only when the manifest actually differs**, and that is the whole design rather than an
optimisation. `refresh` writes unconditionally, which is correct for a button somebody pressed and
ruinous on a timer: `updated_at` is what `registryVersion` is derived from, so an unconditional write
every tick is a `pluginChanged` every tick, and every connected browser tearing its plugins down and
importing them again, forever.

### The proxy

The platform is already in the path of every asset request, which means it is the one component that
learns a registration has gone stale _at the moment it does_. A 404 from the origin for a file the
manifest itself named is not a missing asset — it is a contradiction between the registry and the
build, and it has exactly one resolution.

Only for a path the manifest **named** — the entry or a stylesheet. `frontend.assets` allowlists by
prefix, so a 404 under it proves nothing: it is equally a chunk that was never promised, or somebody
walking the namespace. The sweep it triggers is single-flighted and has a floor between runs, because
a rebuild invalidates all fourteen plugins at once and the browser asks for them within a few
milliseconds of each other.

The request that triggered it still fails — the name it asked for contains a hash that exists nowhere.
What the sweep buys is the announcement that follows: the shell reloads the plugin from the entry that
replaced it. The blip is one failed import, and it is not one the user sees.

## Why this is not a change in what the platform trusts

Adopting a manifest without a human looking at it sounds like a larger decision than it is.

The origin is **already** trusted to serve the bundle, and the platform already proxies that bundle
into the shell, where it runs. An origin that wanted to change what a plugin does would change the
JavaScript, which needs no manifest change and was never gated on anything. The manifest is not a
security boundary between the platform and a plugin it has installed; the _installation_ is the
boundary, and that is still an administrator's act — as is `enabled`, which the sweep does not touch.

So keeping the registration in step with the origin grants nothing that installing the plugin did not
already grant. What it removes is a state where the two disagree and nothing says so.

The two refusals that _are_ real are kept, on the automatic path exactly as on the manual one: a
manifest that has renamed itself is not adopted, because that would strand every container the old id
created; and an unreadable or invalid manifest leaves the installation alone rather than clearing it,
because an origin that is restarting must not cost a working plugin its registration.

## Consequences

- `npm run plugins:sync` is no longer part of anybody's edit loop. It remains the way to **install**
  a first-party plugin that is not installed yet, which is a different job and still needs its list.
- The refresh button stays. It is now the way to say "now" rather than the way to say "at all", and
  it is what an administrator uses when the clock is off.
- A plugin rebuild reaches an open browser on its own, which makes plugin development a live-reload
  loop it was not before. An open document survives it: the shell unloads and re-imports the plugin,
  and the editor is re-mounted with its content.
- An origin that is down costs one refused connection per plugin per tick, logged at debug. That is
  the normal state of a development checkout between the server starting and the first build
  finishing, and it must not be louder than that.
