# ADR 0062 — A mirror can be asked what it has not fetched

- **Status:** accepted
- **Date:** 2026-08-24
- **Follows:** [ADR 0036](0036-a-containers-text-is-its-plugins-answer.md), [ADR 0059](0059-search-is-a-question-a-container-answers.md)
- **Constrained by:** [ADR 0035](0035-what-the-agent-may-do.md) — this is a pull, and stays one
- **Corrected by:** [ADR 0063](0063-an-outbound-read-is-a-pull.md) — one sentence below classifies the
  assistant's upstream search as 🟢 `read`; it is a bounded pull, 🔵, and spends from the turn's budget
- **Constrained by:** [ADR 0065](0065-reaching-out-is-off-until-somebody-says-so.md) — the second door
  below is shut on a fresh instance, and an administrator is the one who opens it

## Context

The container search panel ([ADR 0059](0059-search-is-a-question-a-container-answers.md)) answers
`Ctrl+F` from the platform's index by default, scoped to the container's subtree. For most types that
is the whole truth: a folder's contents are containers, and every container is indexed.

For a **mirror** it is a strict subset, and the gap is not small. `Note.md` §7.7 says there is never a
sync-all path — a mail account keeps the most recent 50 per folder by default, a chat server pages
history in on demand, a wiki mirrors the pages somebody has opened. All of that is deliberate: the
risk register's line about bulk loading melting somebody else's server is why the mirrors are bounded
in the first place, and nothing here proposes unbounding them.

But it means that "search my mail" answers with _some_ of the person's mail, silently. The mail from
March is on the IMAP server, findable there in milliseconds by a `SEARCH` command, and invisible here.
The user's own words for the requirement were "for the root mail/RC thing it needs to search in the
whole thing", and the index alone cannot be that.

Every one of the mirrored systems already has a search that is better at this than we could be:
IMAP `SEARCH`, RocketChat's `chat.search`, MediaWiki's `list=search`. They run where the data is,
they know their own relevance, and they cost one round trip.

## Options

### One search, or two

**Fold upstream results into the platform index.** Rejected. It would mean either indexing everything
— the sync-all path §7.7 forbids — or writing upstream answers into `search_document` as they arrive,
which makes the index a cache of somebody else's ranking with no way to invalidate it. It also makes
every search wait for the slowest participant, because one result set is one response.

**A second door, and a result list that holds both.** Chosen. The index is instant, ranked, ACL-checked
and works offline; upstream is a network call to somebody else's server with their idea of relevance
and their rate limits. Those are different things and the honest shape says so.

`ContainerTypeImpl.search` is already an `AsyncIterable` (ADR 0059) for exactly this: local hits are
yielded first and upstream ones land beside them when they land. A slow or unreachable upstream costs
the reader nothing they were not already going to see.

### What an upstream hit _is_

**A container, mirrored as it is found.** Rejected, and it is the tempting one because every hit would
then behave like every other hit. It makes searching a **write**: typing into a box would file mail
into the tree as a side effect of thinking, and a person exploring a query would leave a trail of
containers they never asked for. It is also unbounded — a query matching four hundred mails would
mirror four hundred mails.

**A description, mirrored on demand.** Chosen. A hit carries what a row needs to draw itself — title,
snippet, sender, date — plus an opaque `locator`, and stays a description until somebody clicks it.
Clicking asks a second door to make that one thing real, and then opens it.

So there are two operations and the split is the point:

```
container.search   read     asks the upstream, writes nothing
container.mirror   write    makes exactly one upstream thing a container
```

### Who asks the upstream

**The browser, through the plugin's service.** There is no other shape available and it is also the
right one: D4 puts `connect-src 'self'` on plugin code, so a plugin's frontend cannot reach an
external origin at all, and the credentials for somebody else's server are sealed and only ever handed
to that plugin's service (ADR 0010). The platform checks the caller's permission on the container and
forwards, exactly as it does for `container.toText` (ADR 0036).

## Decision

**Two platform doors, modelled on ADR 0036's projection door.**

- `POST /api/containers/:id/search` — requires `view`, dispatches the `container.search` action to the
  service of the plugin owning that container's type, and returns `UpstreamHit[]`. The platform holds
  the bounds: the query length, the hit count, the response size and the timeout are all its own, and
  a service that ignores them has its answer trimmed rather than trusted.
- `POST /api/containers/:id/mirror` — requires `edit`, dispatches `container.mirror` with the hit's
  `locator`, and answers with the container id to open. **`edit`, not `view`**: this writes to the
  tree, and a reader who may not change a mailbox may not cause a mail to be filed in it.

**A hit is not a container until somebody clicks it.** `UpstreamHit` carries no id in this instance
unless the mirror already has one, and the platform never looks inside `locator`.

**This is a pull and stays one** ([ADR 0035](0035-what-the-agent-may-do.md)). `container.search` is
`risk: "read"` — it reads a system the user has already connected, changes nothing there, and is
exactly the kind of fetch ADR 0035 permits. `container.mirror` writes **into this instance only**: it
files a copy locally and puts nothing upstream, marks nothing read, and touches no remote state. There
is no shape of either that puts anything on somebody else's server.

**Nothing is indexed as a side effect.** A mirrored container is indexed because it is a container,
through the ordinary settle hook. The upstream answer itself is never written to `search_document`,
because it is somebody else's ranking of somebody else's data and there is nothing here that could
tell when it stopped being true.

## Consequences

**What this makes easy.** "Search my mail" means the mail. A message from two years ago is one round
trip away and opens like anything else. The same door serves the agent, which is the case the mirrors
were always weakest at — `docs/agent/operations.md` gains a row per type.

**What it costs.**

- **A result list with two clocks in it.** Local hits are there before the reader has stopped typing;
  upstream hits arrive when somebody else's server answers, which may be a second later or never. The
  panel has to be legible in between, and a hit that arrives after the reader has moved the cursor
  must not move it.
- **Rate limits are somebody else's.** A search box that reaches upstream on every keystroke is a
  denial-of-service attempt against a mail server. The debounce that already exists in the panel is
  load-bearing now rather than a nicety, and a provider must pass the panel's `AbortSignal` on.
- **An upstream ranking we do not control**, interleaved with one we do. There is no meaningful
  combined ordering, so there is not one: the local answer is a list and the upstream answer is a list
  after it, said out loud.
- **Mirror-on-demand can fail after the click.** The message was deleted upstream, the account's
  password changed, the server is down. The panel has to say so where the click was, rather than
  opening a container that is not there.
- **A second write path into a mirror's subtree**, which until now only the mirror's own pass wrote.
  It must produce exactly what that pass produces, or a mail mirrored by search looks different from
  the same mail mirrored by the poll — so both go through the same writer.

**What would have to change to reverse it.** Both doors are additive: the panel's default is still the
index, and a type that does not implement `container.search` is exactly as it was. Reversing means
deleting the two routes and the providers that call them, and telling people that searching a mailbox
searches the part of it that has been copied.
