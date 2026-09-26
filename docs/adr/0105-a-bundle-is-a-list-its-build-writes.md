# 0105 — A bundle is a list its build writes, and the copy fetches all of it

- **Status:** superseded by [0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-31
- **Implements:** [ADR 0041](0041-the-local-copy.md) — the local copy is a sealed cache of what the
  server answered
- **Follows:** [ADR 0103](0103-the-everything-walk-copies-and-does-not-pull.md) — the walk that copies
  the content
- **Touches:** [ADR 0004](0004-plugin-runtime-and-mounting.md) — how a plugin's bundle is loaded

## Context

The local copy is a cache of requests that were actually made. For content that is exactly right: a
container nobody has opened is a container nobody misses offline, and ADR 0103's walk closes the gap
for the people who asked for all of it.

**A plugin's code is not content, and the same model fails for it in a way that is invisible until
the network is.** A bundle is loaded by the browser in pieces, on demand: the entry chunk arrives when
a container of that type is first opened, and the rest arrives whenever some code path reaches it —
a CodeMirror language mode when somebody writes a code block in Rust, a dialog behind a menu, a font a
diagram happens to use. Every one of those is a request the copy has never seen. The first-party
plugins are about twelve hundred files and thirty-seven megabytes; a machine that had used Note for
months held a small fraction of them, and nothing anywhere said so.

The failure is not "one thing is missing". A dynamic `import()` that 404s rejects, the plugin's mount
throws, and the container shows as broken — at the exact moment there is no server to fetch the
missing file from, which is the moment the offline copy exists for. A person who chose "Everything",
watched it finish, and then lost their server would find containers that would not open and a settings
panel telling them the copy was complete.

**And it cannot be fixed by asking.** The platform proxies a plugin's origin one file at a time
(§2.3); the manifest's `frontend.assets` is a prefix pattern, which is all a proxy needs and is not
something anyone can enumerate; and a plugin origin serves files, not listings — `try_files $uri =404`.
Nothing in the running system knows what a bundle is made of.

## Decision

**The bundler declares what it emitted, and the copy fetches all of it in advance.**

### The list is a build output

`scripts/vite-note-plugin.mjs` already writes `plugin.json` in `generateBundle`, where every emitted
chunk and asset is in front of it. It now writes `frontend.files`: every file under `assets/`, source
maps excluded. No plugin author maintains it and no plugin can get it wrong — it is the same hook that
already fills in the content-hashed entry name, for the same reason.

`frontend.assets` stays what it is. The two are not duplicates: **a prefix says what may be served,
a list says what exists.** The proxy needs the first and cannot use the second; a copy needs the
second and cannot use the first.

The field is optional and its absence means "this plugin does not say" — not "this plugin is one
file". A manifest written before this, or by somebody else, is copied as far as its entry and
whatever has been used, and the settings panel says so rather than claiming completeness.

### The copy fetches it on every setting but "nothing"

Not only under "Everything". The walk copies _content_, which is a decision about disk space; this
copies _the machinery that draws it_, without which the content that was copied cannot be opened.
Somebody on the default setting who opens a document before a flight has already said they want that
document offline, and the document plugin's chunks are part of what that sentence means.

It is affordable precisely because it is small and finite — tens of megabytes against a limit measured
in gigabytes — where the walk is unbounded. That is what makes doing it unasked an honest trade rather
than a surprise on somebody's disk.

### And the size limit does not evict it

Every other row in the store is one thing a person can be without, and least-recently-used is the
right way to choose between them. A plugin's bundle is not one of those things: evicting the document
plugin's chunks to make room for a document means the document no longer opens. Plugin assets are
therefore skipped by the eviction sort, and taken only when the copy is turned off entirely.

### It says so, in the panel

A number and a sentence under the transfer bars: `all 1207 files`, and _"Every plugin's code is on
this machine, so what has been copied can be opened with no server."_ A copy in progress shows a bar
and how far it has got; a plugin that declared no files is named in the sentence rather than rounded
away, because it is the one case where completeness cannot be promised.

## Consequences

**What this makes true.** A container whose plugin has been copied opens with no server, whichever of
its chunks it needs — including the ones no one on this machine has ever triggered. The panel's claim
about being ready is a claim about being _able to work_, not only about having the bytes of the
content.

**What it costs.**

- About thirty-seven megabytes and twelve hundred requests on a fresh installation, once, and then
  nothing: a content-hashed name that is held is never asked for again.
- A plugin upgrade is a new set of hashed names, so the pass fetches the new bundle and the old files
  stay until the copy is turned off. That is the same trade the browser's HTTP cache makes and the
  amount is bounded by how often plugins are upgraded.
- Third-party plugins built without `scripts/vite-note-plugin.mjs` get the old behaviour until they
  declare a list. The mechanism is a manifest field, so nothing stops them.
