# ADR 0065 — Reaching out is off until somebody says so

- **Status:** superseded by [0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-25
- **Constrains:** [ADR 0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md) — the second door
  it opened is shut on a fresh instance, and an administrator is the one who opens it

## Context

[ADR 0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md) gave a mirror a second door:
`POST /api/containers/:id/search` asks the system a mirror stands for — IMAP `SEARCH`, RocketChat's
`chat.search`, MediaWiki's `list=search` — for the things this instance has never copied. It is the
right feature and nothing here changes what it does. What it changed, quietly, is where a person's
search terms go.

Every other search on this instance is answered **by this instance**. The index is ours, it is in our
Postgres, the ranking is ours, the ACL is ours, and it works with the network unplugged (ADR 0044).
Upstream search is the one that is not: it puts what somebody is typing onto a third party's server,
on a 180ms debounce, authenticated with credentials the instance holds on that person's behalf. Their
employer's mail server learns what they were looking for and when. So does a chat server they were
invited to once. Both of those are reasonable prices for finding a mail from March, and neither is a
reasonable thing to have happen _because a feature shipped_.

The bounds ADR 0062 put in place are all about not melting somebody else's server — eight mailboxes, a
debounce, ten hits a folder. None of them is about whether to be talking to it at all, and that turns
out to be a different question with a different owner.

## Options

### Where the switch lives

**An environment variable.** Rejected. It is a decision somebody makes while looking at the product,
not while holding a shell prompt, and two processes of one deployment can disagree about it — a
setting that is on in the API and off in the worker is not a policy, it is a bug waiting for a load
balancer.

**Per mail account, on the container's config.** Rejected, and it is the tempting one because the
credentials are already there. It answers the wrong question: whether _this account_ may be searched
is a preference of whoever owns it, and what was actually being asked is whether this deployment talks
to other people's servers at all. It also scales badly in the direction that matters — a person who
wants none of it would have to find and switch off every mirror they have, for ever, including the
ones they make next week.

**One row in the database, set by an administrator.** Chosen. `instance_settings` — typed columns, a
check constraint that there is one row, and a missing row read as the defaults so that an instance
nobody has configured behaves exactly like one that was configured and set back.

### Which way it points when nobody has said

**On, with a way to turn it off.** Rejected. The failure mode is silent and unrecoverable: by the time
anybody thinks to look, the queries have been sent. A default that has to be discovered before it can
be corrected is not a default, it is a trap.

**Off, with a way to turn it on.** Chosen. The cost is a feature that does nothing until somebody
finds it, which the panel fixes by saying so where the results are (below). The benefit is that the
only way a search leaves this machine is that a person decided it should.

### What the panel says when it is off

**Nothing.** Rejected. A mirror keeps a bounded slice on purpose (§7.7), so a mirror whose upstream is
never asked answers a _strict subset_ of what it holds — and a reader who has not been told reads the
short list as the whole list. That is the same argument that put `upstreamTruncated` on the panel in
ADR 0062, one level up.

**"Could not reach the mail server."** Rejected, and this is what happens by accident: the platform
answers 403, the client has no way to tell that from a timeout, and the panel says the server is down.
It is a false sentence that a reader would act on — they would go and check a server that is fine.

**A note of its own.** Chosen. The shell reads the policy (`GET /api/instance/settings`, readable by
anyone signed in) and does not make the call at all, so the sentence is about the instance rather than
about the server, and no request is sent to be refused.

## Decision

**One instance-wide boolean, `upstreamSearch`, defaulting to `false`.**

- `GET /api/instance/settings` — any signed-in user. The shell has to know what the deployment permits
  in order to draw a search panel honestly, and there is nothing secret in a list of what is allowed.
- `PATCH /api/instance/settings` — administrators only. It governs everybody's outbound traffic.

**Enforced in `UpstreamSearchService.search`, and nowhere else.** That is the one method both doors go
through — the route and the agent's `search_upstream` — so a gate in the HTTP layer would be a gate
the agent walks past. It is checked **before** the container is resolved and before the ACL is asked,
because whether this deployment talks to other people's servers is not a fact about a container or a
caller, and there is no point resolving a permission for a call that will not be made.

**`container.mirror` is untouched.** Mirroring is a person clicking one result to fetch one thing, it
writes only into this instance, and with search off there are no upstream results to click — so
gating it would forbid something already unreachable while making the switch mean two things instead
of one. If a reason appears to stop mirror-on-demand as well, that is a second setting.

**The agent is bound by it like everybody else** ([ADR 0035](0035-what-the-agent-may-do.md),
[ADR 0063](0063-an-outbound-read-is-a-pull.md)). `search_upstream` is 🔵 and spends from the turn's
pull budget; this is a layer above that — the budget says how much reaching out a turn may do, and
this says whether reaching out happens on this instance at all.

## Consequences

**What this makes easy.** A deployment can be told, in one place, that nothing it is asked to search
leaves the machine — and be believed, because the enforcement is one method and the test that proves
it asserts the ACL was never even consulted. It is also the first row of instance-wide settings, which
`AdminSection.vue` has had a placeholder for since Milestone 5.

**What it costs.**

- **A feature nobody switched on does nothing**, and the first report will be "upstream search is
  broken". The panel's note is the whole mitigation, and it is why the note names the instance rather
  than the server.
- **Test suites have to know.** `instance_settings` is one row for a whole deployment and therefore
  the one thing an integration suite cannot hide behind its per-suite prefix (`vitest.config.ts`).
  Exactly one server suite and one e2e file turn it on, and both put it back — a run against a
  development database must not leave that instance permitting something its administrator had
  switched off. The gate itself is proved in a unit test that touches no database at all.
- **The client caches the policy for the life of the tab.** Turning it on reaches an open tab on its
  next reload, not immediately. The server is the gate and is always current; the cache only decides
  whether the shell bothers to ask.
