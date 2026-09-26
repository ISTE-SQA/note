# 0125 — A copy is not a census

**Status:** superseded by [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md), which absorbed it on 2026-09-26; before that accepted, 2026-09-06
**Supersedes part of:** [0124](0124-one-clock-and-what-it-cannot-tell-you.md)
**Context:** "there should never be a O(n) after the initial sync — in production there will be tens of
thousands of old containers that will never be touched again, and if I stay offline I do not want a
full sync just for that."

That is a requirement about complexity, and ADR 0124 did not meet it. It made the _common_ pass cheap
and left three routes back to walking the whole instance. This closes all three.

## What still forced a walk

|                          | how often                        | why it existed                                      |
| ------------------------ | -------------------------------- | --------------------------------------------------- |
| `fullPassEveryMs`        | every 24 h, unconditionally      | the feed could not report a removal                 |
| `complete: false` → walk | whenever >500 things had changed | "a copy that far behind is cheaper to rebuild"      |
| a share withdrawn        | whenever it happened             | no row changes, so nothing is on the feed to report |

The first is the one that mattered. ADR 0124 named the hole out loud — **a feed over a table cannot
report a row that is not in it** — and paid for it with a nightly census: list every container, diff
that against everything the copy holds, forget the difference. On an instance of 55,000 containers of
which 724 changed all day, that is 54,000 requests to discover two deletions.

The second is worse than it looks. It is not a rare fallback: it fires for a laptop that was closed
for a week. The cheap path was available exactly when the copy was already up to date, and the
expensive one whenever it was not — which is backwards.

## The decision

**The server writes down what it destroys.**

```sql
container_removal (
    rev         bigint primary key default nextval('note_change_seq'),
    container_id uuid   not null,
    created_at  timestamptz not null default now()
)
```

Three columns, and the reasoning for each is in `schema.ts`. Written in the one transaction that
destroys container rows — `ContainerService.purgeSubtree`, which is the only place on the instance
where a container ceases to exist — so a tombstone and the deletion it speaks for are atomic. The feed
returns them as `removed`, and the copy is _told_ about a deletion rather than deducing it from an
absence.

Three consequences follow immediately:

- **The nightly pass is gone.** Not made rarer — deleted, along with `fullPassKey` and the `seen` diff
  and `Projection.known()`.
- **The feed pages.** `complete: false` now means "ask again", which is what it always should have
  meant. A machine that was off for a month pays one request per five hundred changes.
- **The instance is walked exactly once per copy**, on the launch where there is no watermark. The
  method is called `initial()` now, because that is what it is.

### Kept for ever

Asked for explicitly, and it is the right call for this platform: most containers are written once and
kept, so deletions are the rare event, and a tombstone is ~64 bytes. A hundred thousand deletions is
6 MB. The alternative — a retention window — buys almost nothing and costs a rule that says "a copy
offline for longer than N must do a census", which is the thing being removed.

This is why the table carries nothing but an id and two numbers. A tombstone that carried a title or a
type would be a copy of the row it replaces, kept for ever, to tell a reader something the reader
already knows. All it needs is permission to forget.

### What this discloses

`removed` is **not** ACL-filtered, and cannot be: there is no row left to check a permission against.
Every authenticated account is therefore told the opaque ids of containers destroyed anywhere on the
instance — no title, type, parent, owner or content, and nothing fetchable. A reader acts on the ids
it holds and ignores the rest.

Scoping them was considered. Storing `owner_id` and filtering would leak less, but it reopens the hole
for anything that was ever shared — the case where being told matters most — and adds bytes to a table
kept for ever. And the leak it prevents is small against what the feed already discloses: the
watermark advances past everyone's changes, so instance-wide activity volume is visible either way.
Named here rather than discovered later.

## The hazard that had been hiding behind the census

A sequence has gaps, and gaps can commit out of order: a transaction can take `rev = 100` and commit
_after_ one that took 101, so a reader that stores 101 never sees 100. ADR 0124 wrote this down as an
accepted imprecision, on the grounds that the nightly pass repaired it.

Removing that pass would have made it permanent — and for a removal, permanent is literal: a copy
would keep a container that no longer exists, with nothing that would ever mention it again.

So the feed will not let a watermark past anything younger than `CHANGE_SETTLE_SECONDS` (60 by
default, 2 in development, 0 in tests). The answer stops at the first row on any side whose own
timestamp is inside the window, and the rest is reported next time. A transaction now has to outlive
the margin _and_ interleave with another to slip through. What it costs is that a background copy is
at most a minute behind, which nobody can perceive.

Two things follow from that. `container_removal` carries a `created_at` for no other reason. And the
`container_rev` trigger now sets `updated_at` as well as `rev` — a writer that bumped one and left the
other stale would look settled the instant it was written, which is the one shape that reopens the gap
the margin exists to close.

This is not "incomplete": an answer that stops a minute short of the present is as up to date as
anyone can be sure of, and a reader that treated it as truncated would spin until the window passed.

## The one disappearance that is still not a removal

A share withdrawn destroys nothing. Every row is still there, in the sharer's tree, exactly as it was;
all that changed is that this account may no longer read it. There is no tombstone and no `rev` that
moved, and the only party in a position to notice is the reader.

So each pass asks `/api/containers/shares` — one request — and compares it against the list the last
pass wrote down. A share that has gone takes its subtree out of the copy, found through the copy's own
parent links (`Projection.descendants`). A share that has _appeared_ is walked, because no feed page
could have carried it: those rows changed while this account could not read them, so the feed filtered
them out at the time and will never mention them again.

Bounded by what was shared, which is the point. This is the second caller of `walkFrom`, and the only
other one is the first copy.

## What is left open, deliberately

**A container moved out of a shared subtree by its owner.** It leaves this account's view without
being destroyed and without the share changing. Its `rev` moves, the feed's ACL filter drops it, and
this copy is never told. The row goes stale here: visible offline, 404 online.

Closing it would mean the feed reporting the ids it filtered _out_, which discloses far more than
`removed` does and for far more rows. The manual "check this copy" in the offline settings is the
repair, and it is the honest place for it: a rare correctness edge with a button, rather than a
nightly census for everyone.

## The complexity, which is the whole point

|                             | before                                | after                                |
| --------------------------- | ------------------------------------- | ------------------------------------ |
| quiet launch                | 2 requests, but a walk every 24 h     | **3 requests**                       |
| Δ changes since last launch | O(Δ), or O(n) past 500                | **O(Δ)**, paged at 500               |
| a month offline             | O(n)                                  | **O(Δ)**                             |
| a deletion                  | discovered by O(n) census, ≤24 h late | **reported**, ≥ the settle window    |
| a first copy                | O(n)                                  | O(n) — and this is the only one left |

The three requests on a quiet day are the plugin registry, the feed, and the share list. There is no
longer any pass whose cost is a function of how much this instance holds, other than the one that
copies it.

## Consequences

- `walkVersion` goes to 4, and a watermark written by an earlier walk is read as absent. Those copies
  were maintained by a sweep that deleted one row in five (fixed in 0.1.28) and by a full pass that no
  longer exists to repair it, so they are made again from the top. A one-off cost on upgrade against
  junk that would otherwise be permanent, because nothing enumerates anything any more.
- `Projection.known()` is replaced by `descendants(id)`. Returning every id in the copy existed only
  to feed the census.
- `container_removal` is never pruned. If that ever needs revisiting, the constraint to preserve is
  that no reader may be pushed back to a census — which means a retention window has to come with a
  way for the feed to say "your watermark predates what I can tell you", and that is a new decision.
- The desktop half needs a release to reach anyone (ADR 0101). The server half reaches every client at
  once, and a client too old to send `since` simply walks, which is what it did before.
