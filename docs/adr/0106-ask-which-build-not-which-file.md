# 0106 — A copy asks which build, not which file

- **Status:** superseded by [0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-31
- **Amends:** [ADR 0039](0039-the-desktop-app-is-a-local-origin.md) — the shell is fetched from the
  server and cached
- **Amends:** [ADR 0105](0105-a-bundle-is-a-list-its-build-writes.md) — the plugins' code is copied
  before anything needs it

## Context

Two caches in the desktop app had the same hole, from opposite directions.

**The shell.** Vite content-hashes everything under `/assets/`, so those may be answered from the
cache without asking anyone. Nothing else can: `index.html`, `theme.js`, `favicon.svg` and `sw.js`
keep their names while their bytes change, so the app re-fetched every one of them on **every
request**, for ever, to find out something that changes about once a week. Answering them from the
cache instead was worse and had already been tried — a file frozen at whatever it said the first time
it was fetched, which is how a desktop app spent a day serving a `main.ts` from a Vite session whose
dependency hashes were gone.

**The plugins.** ADR 0105's pass looks at every file of every bundle — about twelve hundred — on a
timer, to conclude, almost every time, that all twelve hundred are where it put them. Each check is
one indexed lookup and the whole sweep is milliseconds, so this is not a performance problem. It is a
_shape_ problem: the question being asked repeatedly ("is this file here?") is not the question whose
answer can change ("are these still the plugins?").

The reporter put it plainly: it should not need to check anything, and the regular check should only
be whether there is a new version.

## Decision

**Both caches are keyed by a name for the whole thing, and the only regular question is whether that
name has changed.**

### The shell: a build stamp

`packages/client/native-contract.ts` — the plugin that already writes the file the desktop app reads
before anything else — now writes `build`: a digest over every file in `dist`, path and contents.

- It is not the version in `package.json`, which is identical between two development builds of two
  different trees and would certify a stale copy as current.
- It is not a digest of `index.html`, which would miss `public/`: `theme.js` is loaded by an unhashed
  name, so a change to it moves nothing else at all.
- It is deterministic, so rebuilding the same sources invalidates nothing.

`ShellSource` compares it with the stamp the cache was filled from. **Equal means the whole cache is
this build's** — every file is answered from it, without asking, for the life of the launch. That is
one request per launch, total. A stamp that has moved drops the entries whose names are not their
identity and keeps `/assets/`, which cannot have changed; a server that declares no stamp — a
development server, or a deployment older than this — gets the old conversation, one question per
file, because with nothing to go on that is the only honest thing to do.

### The plugins: the registry version, which the server already announces

The platform has had this number all along: `registryVersion`, `max(updated_at)` over the plugin
rows, sent on the socket's welcome and again in every `pluginChanged`. The browser's service worker
has always used it exactly this way — when it moves, drop the plugin asset cache.

The desktop app ignored it, and its gateway told every window the registry was at `0` before the real
number arrived from upstream, which the service worker read as a change and answered by dropping its
cache — twice per launch, for nothing.

Now the gateway learns the number, keeps it across launches beside the copy, and hands it to the
window. `PluginAssets` records it with the result of each complete pass, and a pass whose watermark
matches the number the server is announcing **does nothing at all**: no request, no lookups, and the
panel's answer comes from what the last pass wrote down.

### A copy that was thrown away has no watermarks

`LocalStore.clear()` now empties `meta` as well as `response`. Both watermarks — how far the walk got,
which registry version's files are all here — are statements _about the contents_, and leaving them
behind after a wipe tells the next pass its work is already done.

## Consequences

**What this makes true.** A launch against an unchanged deployment costs one HTTP request and asks the
plugin copy nothing. A deploy is still picked up on the next launch, because the one question that is
always asked is the one that detects it.

**What it costs.**

- **The stamp is a promise the server has to keep.** A deployment that changes a file without changing
  `native-contract.json` will be served from the cache until something else moves. Every route that
  produces the file goes through the build that computes it, so this is a promise about the build
  pipeline rather than about anyone's discipline — but a hand-edited `dist` is now a way to be wrong.
- **The registry version moves for reasons other than code.** `max(updated_at)` also moves when a
  plugin's settings are written, so the odd unnecessary pass happens. A pass that finds everything
  present is a sweep of indexed lookups, which is the cost this ADR is not trying to optimise.
- Two more small pieces of state, and both die with the copy they describe.
