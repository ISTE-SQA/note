# 0023 — A plugin offers actions on its containers, and bulk work against an upstream is a paced, stoppable job

- **Status:** accepted
- **Date:** 2026-08-15
- **Related:** [0014](0014-a-mirrored-wiki-page-is-a-document-fetched-when-read.md), [0069](0069-rocketchat-follows-the-socket-and-imports-rooms-in-order.md), [0027](0027-a-mail-is-a-conversation-owned-by-the-account.md), [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md), [0010](0010-an-account-is-a-container-and-its-secrets-are-not.md)

## Context

Three integrations mirror somebody else's system into the tree: mail, RocketChat and MediaWiki
(`Note.md` §7.6–7.8). A mirror's timer pass is bounded on purpose — the risk register's line about bulk
loading melting somebody else's server — so what it does by itself is proportional to a window, never
to the content behind it.

But the useful actions of a mirror are the expensive ones: _read this room to its beginning_, _fetch
every page of this wiki_, _import this mailbox's history_. The agent can only read what is here, so
they are a real requirement, not a nicety. Doing them on a timer puts the eager behaviour back behind a
flag and does the expensive thing forever rather than once. They have to be **asked for**, by the
person looking at the container — and the platform had no way for a plugin to put an item in the
shell's context menu.

## Decision

**A container type can declare context-menu actions.** `containerTypeManifestSchema.actions`
(`containerActionSchema` in `packages/protocol/src/plugins.ts`):

```
id           the RPC action name sent to the plugin's service (`fetchAll`, `folder.refresh`)
name, icon   the menu label, in the imperative, and a lucide icon
description  the tooltip — where an expensive action says what it will cost
confirm      the question asked first; present on anything that makes a long series of upstream requests
permission   what the caller must hold on the container; default `edit`
risk         what the agent may do without asking (ADR 0035); omitted means `confirm`
```

- **The shell draws them on the container's row** (`ContainerRow.vue`) and calls the plugin's existing
  RPC route with the action's id. The platform does not know what any of them mean — the same contract
  as every other plugin RPC.
- **The permission is the manifest's, never the caller's.** The RPC route checks the declared
  `permission`; a request may ask for a stricter level and never a looser one, and an action the
  manifest does not declare costs `edit` (`packages/server/src/plugins/routes.ts`).
- **`permission` and `risk` are separate questions.** `refresh` and `stopFetching` ask for `view` and
  still do something: a permission says who may ask, the risk says what happens. The assistant is
  offered every declared action whose risk is not `never` ([0035](0035-what-the-agent-may-do-and-where-it-is-asked.md)).

**Long work against an upstream runs as a `BulkJobs` job** (`packages/plugin-sdk-server/src/jobs.ts`):

- **A pace** — a floor on the gap between upstream requests, waited out _before_ each request (the
  first is free). Not a token bucket: each upstream call is a batch that already takes real time.
  Each service sets its own: a second for the wiki, a second and a half for a page of chat, two
  seconds for a page of mail.
- **One job per subject** (a room, a site, an account). A second start is refused with
  `JobAlreadyRunning` rather than queued: two jobs on one subject store the same pages twice.
- **Cancellation at the next pause**, never mid-write. Nothing here is a transaction, so the only
  harmless place to stop is between items.
- **No persistence, and resumable by construction.** A service restart cancels every job; the work
  list is always "what the containers say is missing", so running the action again carries on rather
  than starting over.
- **The action answers "it started" at once.** A job runs for minutes to hours; the person watches the
  tree fill in, because every container written is an update the browser already follows. **No
  notification at the end** ([0053](0053-a-notification-is-something-you-asked-for.md)): nothing puts a line in somebody's centre unless a
  workflow asked for it.

The actions in the product now: MediaWiki's "Fetch every page's text", "Fetch everything, with files"
and "Stop fetching" ([0014](0014-a-mirrored-wiki-page-is-a-document-fetched-when-read.md)); RocketChat's "Import the whole history" and "Stop fetching this
room" ([0069](0069-rocketchat-follows-the-socket-and-imports-rooms-in-order.md)); mail's "Import the whole history" and "Stop importing" ([0027](0027-a-mail-is-a-conversation-owned-by-the-account.md)). Each
bulk start carries `confirm`; each stop is `permission: "view"`, `risk: "write"`, because it only ever
does less than is already happening.

## Consequences

- Asking for everything is something a person does, with a confirmation, a pace, progress visible in
  the tree, and a way to stop — rather than something a mirror does to a server on connect.
- A type with no `actions` is drawn without menu items; a plugin that declares them against an older
  shell is drawn without them. Nothing outside the row's menu, the RPC route and the agent's operation
  list reads the field.
- The schema has no way to declare an action _without_ a menu item. An RPC action that must not be in
  the menu (mail's `trash`, `saveDraft`) stays undeclared and costs `edit` ([0164](0164-drafts-and-deletion-reach-the-server.md)).
- A service restart silently ends a running job. The subject is left partly fetched, correct as far as
  it goes, and the person runs the action again.

## History

- 2026-08-15 — Mirrors list by themselves and fetch when asked; manifest `actions` and `BulkJobs`
  introduced for the wiki's and chat's bulk fetches (was ADR 0023). The wiki half of that record now
  lives in [0014](0014-a-mirrored-wiki-page-is-a-document-fetched-when-read.md), and its chat half (fetch on open, scrolled backfill) was replaced by
  [0069](0069-rocketchat-follows-the-socket-and-imports-rooms-in-order.md).
- (undated in the records) — The notification at the end of a bulk job was removed, following
  [0053](0053-a-notification-is-something-you-asked-for.md).
- (undated in the records) — The RPC route stopped trusting a caller-supplied `permission`; the
  manifest's declaration, or `edit`, decides.
