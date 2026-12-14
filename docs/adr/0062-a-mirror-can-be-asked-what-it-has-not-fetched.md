# 0062 — A mirror can be asked what it has not fetched: a bounded pull, off until an administrator turns it on

- **Status:** accepted
- **Date:** 2026-08-24
- **Revised:** 2026-08-25
- **Absorbs:** 0063, 0065
- **Related:** [0059](0059-ctrl-f-asks-the-open-container-a-list-of-questions.md), [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md), [0036](0036-a-containers-text-is-its-plugins-answer.md), [0010](0010-an-account-is-a-container-and-its-secrets-are-not.md), [0023](0023-a-plugin-offers-actions-and-bulk-work-is-a-paced-job.md)

## Context

The `Ctrl+F` panel ([0059](0059-ctrl-f-asks-the-open-container-a-list-of-questions.md)) answers from the platform's index. For a **mirror** that is a
strict subset, on purpose: `Note.md` §7.7 says there is never a sync-all path — a mail account keeps the
recent slice per folder, a chat server pages history in on demand, a wiki mirrors the pages somebody
opened. So "search my mail" silently answered with _some_ of the mail, while the mail from March sat on
the IMAP server, findable there in one `SEARCH`.

Every mirrored system already has a better search for its own data: IMAP `SEARCH`, RocketChat's
`chat.search`, MediaWiki's `list=search`. The browser cannot reach them — D4 puts `connect-src 'self'`
on plugin code — and the credentials are sealed and handed only to the plugin's service
([0010](0010-an-account-is-a-container-and-its-secrets-are-not.md)). So the platform checks the caller and forwards, as it does for `container.toText`
([0036](0036-a-containers-text-is-its-plugins-answer.md)).

Upstream search is also the one search whose terms leave the instance: what somebody types goes to a
third party's server on a debounce, authenticated with credentials held on their behalf.

## Options

- **Fold upstream results into the index.** Rejected: either the forbidden sync-all, or the index
  becomes a cache of somebody else's ranking with no way to invalidate it; and every search would wait
  for the slowest participant.
- **Mirror each hit as it is found.** Rejected: it makes typing into a box a write that files mail into
  the tree, and a query matching four hundred mails mirrors four hundred.
- **Upstream search as a 🟢 read for the assistant.** Rejected: "search the server" in a loop is
  `fetchAll` spelled slowly — the failure the pull budget exists for. **🟡 always** is rejected too: a
  dialog per search is one people learn to click through.
- **The switch as an env var or per account.** Rejected: an env var lets two processes of one
  deployment disagree; per account answers the wrong question (whether this _deployment_ talks to other
  people's servers) and must be switched off on every future mirror too.

## Decision

**Two platform doors, and a hit is a description until somebody clicks it**
(`packages/server/src/containers/upstream.ts`, `UpstreamSearchService`):

```
POST /api/containers/:id/search   view   container.search   asks the upstream, writes nothing
POST /api/containers/:id/mirror   edit   container.mirror   makes exactly one hit a container
```

- **`search`** dispatches `container.search` to the service of the plugin owning the container's type
  and returns `UpstreamHit[]`. **The bounds are the platform's**: at most 50 hits whatever the service
  answers, each hit parsed and a malformed one dropped rather than failing the answer, the call bounded
  by the plugin registry's RPC timeout; `truncated` is true if the service said so or sent more than the
  platform carries. The platform never reads `locator`.
- **`mirror` requires `edit`, not `view`**: it files a copy into the tree, and a reader who may not
  change a mailbox may not cause a mail to be filed in it. It writes into this instance only — nothing
  upstream, nothing marked read — and **goes through the mirror's normal writer**, so a mail mirrored by
  search is identical to one mirrored by the poll.
- **Nothing is indexed as a side effect.** A mirrored container is indexed because it is a container.
  An upstream answer is never written to `search_document`: it is somebody else's ranking of somebody
  else's data, with nothing here to tell when it stopped being true.

**Two lists, not one.** The local answer is instant, ranked, ACL-checked and offline; the upstream is
somebody else's relevance and rate limits. There is no meaningful combined ordering, so the upstream
hits are a list after the local one, under a heading naming the system (`source` — "Only on
Rocket.Chat", never a hostname). `searchUpstream` is handed the local hits (`already`) and drops what
is already mirrored, since only the plugin knows what makes two the same. It runs on the first page
only, per scope ([0059](0059-ctrl-f-asks-the-open-container-a-list-of-questions.md)), and a failure is logged while the local list stands.

**An outbound read is a pull.** `search_upstream` and `mirror_upstream` are 🔵 (`risk: "write"`) and each
spends one of the turn's eight pulls; past eight they escalate to 🟡 with the reason in the approval
(`packages/server/src/agent/operations/upstream.ts`). The general rule, stated once: **🟢 is only for
reads that cannot reach outside the deployment.** The cost of an outbound read is somebody else's API
budget, logs and rate limits, not what it changes. Platform permissions (`view`/`edit`) are unaffected,
and so is the browser panel — a person typing is not an assistant in a loop.

**Reaching out is off until an administrator says so.** One instance-wide boolean, `upstreamSearch` in
`instance_settings` (one row, enforced by a check constraint; a missing row reads as the defaults),
**default `false`**.

- `GET /api/instance/settings` — any signed-in user; the shell needs it to draw the panel honestly.
- `PATCH /api/instance/settings` — administrators only.
- **Enforced in `UpstreamSearchService.search` and nowhere else** — the one method both the route and
  the agent's `search_upstream` go through; a gate in the HTTP layer is one the agent walks past. It is
  checked **before** the container is resolved and before the ACL, because it is a fact about the
  deployment, not a container or caller. `allowed()` is asked on every call, so switching it off takes
  effect without a restart.
- **`container.mirror` is not gated.** With search off there are no upstream hits to click; a reason to
  stop mirror-on-demand would be a second setting.
- **The panel does not call when it is off**, and shows a note naming the instance instead. Not
  silence — a reader takes the mirror's short list for the whole list — and not "could not reach the
  mail server", which is what a 403 looks like by accident and sends people to check a server that is
  fine.

### Where an upstream may be searched from

Search and mirror-on-demand are answered only where their reach is the caller's (security review 2026-12-14, H3).
RocketChat answers them on a server, a section or a room, never on a message, draft or person; a mirror is
filed only inside the scope it was asked from, and a fetched message must belong to that room. A wiki
answers them on the site, or for the site's owner; a page shared alone checks only itself for changes.
Mail answered only on an account or folder already.

## Consequences

- "Search my mail" means the mail, once an administrator allows it, and the assistant gets the same door.
- **The panel's debounce is load-bearing**: a box that reaches upstream on every keystroke is a
  denial-of-service attempt against a mail server. A provider must pass the panel's `AbortSignal` on.
- A list with two clocks: upstream hits arrive a second later or never, and must not move the cursor.
- Mirror-on-demand can fail after the click (deleted upstream, password changed); the panel says so
  where the click was.
- An upstream search costs the assistant a pull, from the same budget as `refresh` and `history` — they
  are the same resource, somebody else's server.
- **A feature nobody switched on does nothing**, and the first report will be "upstream search is
  broken". The panel's note, naming the instance, is the whole mitigation.
- **Test suites have to know.** `instance_settings` is one row per deployment, which a suite's prefix
  cannot hide. Exactly one server suite and one e2e file turn it on, and both put it back; the gate is
  proved in a unit test with no database, asserting the ACL was never consulted.
- The client caches the policy per tab, so turning it on reaches an open tab on its next reload. The
  server is the gate and is always current.

## History

- 2026-08-24 — Two doors, `container.search` (view) and `container.mirror` (edit); a hit is a
  description until clicked (was ADR 0062).
- 2026-08-25 — An outbound read is a bounded pull: 🔵, spends the turn's budget, not 🟢 (was ADR 0063).
- 2026-08-25 — Upstream search off by default, one admin-set instance switch, enforced in the service
  (was ADR 0065).
- 2026-09-03 — The upstream is asked per search scope rather than once per panel (see [0059](0059-ctrl-f-asks-the-open-container-a-list-of-questions.md)).
- 2026-12-15 — Upstream search and mirror held to their scope: RocketChat server/section/room, the wiki's site (security review 2026-12-14, H3).
