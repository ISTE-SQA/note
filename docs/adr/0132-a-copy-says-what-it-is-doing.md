# 0132 — A copy says what it is doing, not that it is doing something

- **Status:** accepted
- **Date:** 2026-09-06

## Context

The desktop app does four long-running things on somebody's behalf, and every one of them reported a
number and nothing else.

- **The shell's code** (ADR 0039). A launch asks the server what it is serving, compares the build
  with the one the cache was filled from, and either serves every file off the disk without asking or
  fetches them. Nothing in the product said which happened, or which build, or how much is here — the
  panel had no line about the shell at all. A window that opens is the only evidence there was.
- **The plugins' code** (ADR 0105, ADR 0131). The panel said `903 of 1187 files` and "Fetching the
  parts of each plugin that are loaded on demand". Which plugin, out of fifteen? Whether the cheap
  fingerprint check had found anything to do at all? Neither was answerable, though both were in the
  pass's own hands.
- **The walk down** (ADR 0124, ADR 0125). `1204 of 9677` with a bar. A first pass on a machine walks
  the whole instance and takes as long as that takes; every pass after it reads a change feed and is
  over in a second. Both reported `running` with the same counters moving, so "it has been going for
  ten minutes" had no answer.
- **The queue up** (ADR 0043). Each row read `· written 9/6/2026, 11:30 PM`, because the panel
  rendered a field named `action` that the main process has never sent. The **label** — "New
  document", "Rename", "Delete Q3 summary", "Message" — has been a column in the outbox table since
  it was written and never left that process.

The common shape: the facts existed, in the process that had them, and were dropped on the way out.
What reached a person was that something was happening.

## Decision

**Every long-running thing reports what it is doing, and the panel draws it.** Concretely:

`ShellSource` gains `report()`: where the shell came from (`server`, `cache`, `bundled`,
`development`), the build the server declared, whether the stamp matched, how many files and bytes
are on this disk for this server, whether a shell was refused for needing a newer app — and three
counters of what has actually been served this launch, by source. The counters are the load-bearing
part: "cached" is a claim about traffic, and a copy that is quietly re-fetching everything looks
exactly like one that is not.

`PluginAssets` reports a `phase` (asking, comparing, fetching, pruning), the pass's own arithmetic
(`checked: {plugins, moved}`), the plugin whose files are going out right now, and **a row per
plugin** — name, files, held, whether it declared its files. The rows are what answer "which one",
which a total never can. `GET /api/plugins/bundles` gained `name` so a row can be read by a person.

`Backfill` reports a `phase` (registry, changes, walking, shares) and the container it is on.
`restore` reports the container it is pushing and whether it is on its files. Both clear those fields
when the work ends: a line still naming the last container reads as one still being worked on.

`Outbox.visible()` is the shape the window gets — label, method, path, state, attempts — and
deliberately not the payload, which is somebody's message and which nothing in the window reads.

## Consequences

**The panel polls while it is open**, rather than only while the state it last fetched said something
was moving. The old condition could not see a pass _start_: the plugin timer fires every five minutes
and a server change can begin a walk at any moment, and both are exactly what somebody watching this
panel is waiting for. It is one IPC call every two seconds while something moves and every six
otherwise.

**These are optional fields for ever** (CLAUDE.md, "Releasing the desktop app"). The shell reaches
every installed app on its next launch and the main process does not, so an app older than a field
sends nothing and the panel says _this app cannot say_ — which is a different sentence from any of
the states, and is written as one.

**A field added to the IPC answer has to be copied in three places**, and the third is easy to miss:
the main process, the shell's type, and the literal in `lib/offline.ts` that builds the state. Adding
it to the first two and not the third is invisible to the compiler and renders as the older-app
sentence on an app that had just answered. It happened while this was being written and was caught by
driving the panel in a browser with a stubbed bridge, not by any test.
