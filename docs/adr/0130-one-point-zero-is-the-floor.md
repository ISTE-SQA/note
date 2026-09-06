# 0130 — 1.0.0 is the floor

- **Status:** accepted
- **Date:** 2026-09-06

## Context

Everything in this repository was built as 0.x, and 0.x was doing real work: a development instance
that has run every schema this project has had, a deployed k3d instance, and desktop installers
published as far as 0.1.29 and installed on machines. That history left three kinds of residue.

**Code that carries data written under rules that no longer exist.** `reindex` re-derived search rows
for containers indexed before `textSummarisesChildren`; `reproject` re-derived documents written
before code blocks became containers (ADR 0084); `purge-trash --all` ignored the retention window for
an instance whose 18,500 trashed containers predated the idea of one (ADR 0123). Each was written for
one afternoon and kept afterwards.

**Code that carries an older desktop app.** The shell is fetched from the server and the main process
is not (ADR 0039), so a shell routinely runs against an app some releases behind it. Six places in
the shell read an IPC field as "this app cannot say": an absent `discovered` drew a count with no
bar, an absent `plugins` drew "not in this app", `Partial<OfflineState>` made every field of the
offline answer optional. That is the right shape for a product with installed apps in the field, and
it means every new field is optional for ever.

**Half-features held open by a name.** `permission_level` had four values and the product implements
three: `comment` sat between `view` and `edit`, was enforced wherever it appeared, and was never
written by anything, because nothing here has comments. The share dialog could not offer it and
labelled it `Can comment (legacy)`.

Also: a nullable `upload` on an upload ticket, for an answer the platform stopped giving when a blob
reference started being recorded on the strength of the bytes rather than the hash; a refused
`TRUST_PROXY_HOPS`; and eighteen OpenTofu variables that existed only to fail a plan by name.

## Options

**Ship 1.0.0 as the tree stands.** Every one of those is small, and together they are the shape of a
codebase that cannot say what it is. The `(legacy)` label in a dialog is the honest summary.

**Drop the residue but keep supporting 0.1.x apps.** The repair CLIs and the enum value go; the
shell keeps its six branches, because an installed 0.1.29 app is a real thing on a real machine.
Cheap, and it leaves the field-is-optional-for-ever rule anchored to apps nobody supports.

**Make 1.0.0 the floor.** Nothing older than 1.0.0 is carried: not data, not an installed app, not a
variable name. An app that predates the release is refused the 1.0.0 shell and keeps running the
build it shipped with until somebody installs a new one.

## Decision

The third.

**The native contract goes to 3, and that is what enforces it.** The mechanism is
`needs > have → refuse`: the client build declares the contract it needs, the app declares what it
offers, and a shell that needs more is not loaded — the app falls back to its bundled build and says
a new installer is available. Every 0.x app declares 2 or less, so a 1.0.0 shell asking for 3 is
refused by all of them. This is the one raise that added nothing to the preload: the number went up
to _use_ the mechanism, which is what makes it safe for the shell to have dropped the branches that
carried those apps' missing fields. Lowering it to 1 for a "fresh start" would have done the exact
opposite — an old app would have accepted the new shell and then failed on the first field it had
never heard of.

**`comment` is out of the ladder**, out of `permission_level`, out of the ACL's rank SQL and out of
the dialog. Note.md D5 and §3.5 say `view` < `edit` < `admin`. Commenting brings it back as one enum
value, one migration and one entry in `shareableLevels`.

**The pre-1.0 half of the repair CLIs is deleted**: `reindex` and `reproject` entirely, `--all` from
`purge-trash`, which keeps the command for the run somebody wants to watch.

**The compat shims go**: the nullable `upload` and the three dead branches that read it, the
`TRUST_PROXY_HOPS` refusal, and eighteen removed-name OpenTofu variables — a block whose own comment
said to delete it once no tfvars in use still mentioned them.

**The baseline is folded one last time** for the enum, and `drizzle/0000_init.sql` is the schema every
1.0.0 instance starts from. After a 1.0.0 instance exists anywhere, a schema change is `0001_*.sql`
and folding is silent data loss — the migrator compares the journal's `when` and never the hash.

**Every version is 1.0.0**: 28 package manifests, 15 plugin manifests, the health route's fallback,
and the desktop app, which goes from 0.1.29 to 1.0.0 in one step.

## Consequences

The shell reads the offline answer instead of guarding each field of it, and a panel that said "this
desktop app is older than the shell it is running" says nothing, because it cannot happen.

An installed 0.1.x app keeps working — against its own bundled shell, with a line in settings saying
a new installer is available. It does **not** silently keep working against a 1.0.0 server's shell,
which is the whole point. Anybody running one has to install 1.0.0 by hand, once; after that the
ordinary silent update (ADR 0104) applies again.

The optional-for-ever rule is unchanged and now has a floor under it: a field added _after_ 1.0.0 is
optional for ever, and 1.0.0's own fields are not optional at all.

Reversing any of this is a git revert away, with one exception: an instance that ran a 0.x schema
still has `comment` in its `permission_level` type, because dropping a value from a Postgres enum
means recreating the type. Nothing writes it, nothing offers it, and a fresh 1.0.0 database does not
have it — but the development instance on this box will carry it until it is dropped.
