# 0131 — A cache asks what changed, not what it has

- **Status:** superseded by [0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-06

## Context

The desktop app copies every file of every plugin's bundle before anything needs it (ADR 0105),
because a bundle is loaded lazily in pieces and a piece nobody has fetched is a container that cannot
be opened with no server. A pass ran every five minutes and went like this:

1. `GET /api/plugins` — the whole registry, every manifest, every file list.
2. For each of about **twelve hundred** paths, ask the store whether it holds that path.
3. Fetch what was missing, which was almost always nothing.

Three things were wrong with it.

**It asked the wrong question.** The pass wanted to know whether anything had changed, and what it
asked was "do I have this file", a thousand times, about files nothing had touched. The store lookup
is cheap on its own — an indexed `select 1`, no decryption — but a thousand of anything on a timer is
a thing to justify, and the answer carried no information: content-hashed paths cannot change under
their names, so a path the copy holds is a path that is still correct.

**The route it asked was administrative.** `GET /api/plugins` is `requireAdmin`, and the copy asked it
with the signed-in person's own bearer. For an administrator it worked. For **everybody else it
answered 403**, the pass fell back to a stored copy of a response that had never been fetched, and the
settings panel said it was "waiting until the app has a signed-in window to copy through" — which was
true of nothing, on a machine where no plugin code would ever be copied.

**One plugin moving cost every plugin.** The only cheap check was a registry-wide version
(`max(updated_at)`, announced on the socket). It moves when a plugin is installed, upgraded, enabled,
disabled — or when an administrator changes one plugin's settings. Any of those and the whole sweep
ran again, for all fifteen bundles, including the fourteen that were byte-identical.

The same shape appears in a checkout, where the plugin origins rebuild all day: a rebuild is a new
manifest, so the version moves, so everything is swept.

## Options

**Leave it.** It is not slow in wall-clock terms on a warm copy. It is, however, the wrong question
asked on a timer, and the 403 is a real bug behind it.

**Make the store cheaper to ask.** A `has_many(paths)` in one statement. It removes a thousand round
trips into SQLite and none of the reasons they were made, and it does nothing about the 403 or about
one plugin's rebuild sweeping fifteen.

**Ask the platform what each bundle is, and compare that.** A fingerprint per plugin, computed from
the paths its bundle is made of. The copy keeps the fingerprint it last saw beside a count of the
files it holds, and looks at files only for a plugin whose fingerprint moved.

## Decision

The third, as `GET /api/plugins/bundles` — `requireUser`, because this is a route the copy asks and
the copy belongs to whoever is signed in.

It answers `{id, version, fingerprint, declared}` for every enabled plugin with a frontend, and adds
`files` **only for the plugins named in `?files=`**. The ordinary answer is fifteen short rows; the
paths come back only for what moved. The fingerprint is a truncated sha256 of the proxied paths,
joined — so "the fingerprint matches" means "the list I would be given is the list I have", with
nothing to interpret. A bundler content-hashes what it emits and the hashes are in those paths, so a
rebuilt plugin fingerprints differently even when its declared version did not move, which is the
case a version string cannot see and the one a development box produces every few minutes.

The pass now has three layers, cheapest first:

1. **The registry version has not moved** and the last pass had everything: nothing is asked at all,
   not even this route. Unchanged, and still the common case.
2. **It moved**: one small request, and the plugins whose fingerprint still matches are finished with.
   No file list is sent for them, no path of theirs is looked up, nothing of theirs is fetched.
3. **A fingerprint moved**: that plugin's paths come back, its files are checked and fetched, and its
   superseded generation is pruned — per plugin now, rather than all-or-nothing over the whole sweep.

**`verify` checks every file anyway**, and a development build turns it on (`app.isPackaged === false`,
or `NOTE_PLUGIN_VERIFY=1` in an installed one). It is the answer to the one thing a fingerprint cannot
see: a file that left the copy some way this code does not know about. In a shipped app that is
belt-and-braces — nothing evicts plugin assets, and `LocalStore.clear()` takes the watermarks with the
files — but "the server says the bundle is this" and "this machine holds all of it" are different
claims, and a mode that checks the second one is worth having when a copy is under suspicion.

The watermark grew to match: it was `{version, total, undeclared}` and is now a record per plugin —
fingerprint, how many files that is, and how many are held. That is also what answers the panel with
no server, which replaced a second path that re-read a stored copy of the registry.

One correction fell out of writing it down: `declared` — the flag that says a manifest named its
files, and the only footing from which a path can be called superseded — was true for a plugin that
named a stylesheet and nothing else. Such a bundle has lazy chunks nobody declared, and pruning
against that list would have deleted them. It is `frontend.files` alone now.

## Consequences

A pass over a registry that moved for an unrelated reason costs one request and no file work. A
plugin's upgrade costs that plugin's files. A member's machine copies plugin code at all, which it did
not before.

The platform now has a route whose whole purpose is to let a cache decide not to look. It says no more
than the asset proxy already serves unauthenticated by design (§2.3): which files a bundle is made of.

The copy's watermark is a richer thing than it was, and a stale or corrupt one is handled the way the
old one was — unparseable means "nobody has looked", which costs one full pass and no correctness.

What this does not do is make the _first_ copy cheaper: a machine that has never fetched a bundle
still fetches every file of it. That work is the point, and it is bounded — every first-party plugin
together is a few tens of megabytes.
