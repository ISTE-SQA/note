# ADR 0167 — A notification comes from a workflow, and is muted per workflow

- Status: superseded by [0053](0053-a-notification-is-something-you-asked-for.md), which absorbed it on 2026-09-26
- Date: 2026-09-15
- Supersedes: the "Why the API stays" section of ADR 0053. The rest of 0053 stands.

## Context

ADR 0053 made a workflow's `notify` step the only thing in the product that notifies, and kept
`POST /api/notifications` open on the reasoning that it was "how a workflow reaches a person". It was
not: the runner has always called `NotificationService.emit` in-process. Nothing called the route.
`client.notify` in the plugin SDK carried a comment saying a plugin that calls it is a bug.

What the route still did was decide the **source** of every notification. The runner emitted through
the route's _user_ actor, and a user actor's source was hard-coded to `shell`. So:

- the settings dialog listed a mute switch per installed plugin, and **none of them could match
  anything** — no plugin had emitted since ADR 0053;
- the "Note itself" switch (`shell`) muted **every workflow at once**, under a label that described
  platform notices;
- the "muted kinds" list could only ever hold `workflow.notify`, which was the same switch again.

The one mute a person actually needs — "this workflow is too noisy", often a workflow shared with
them that they cannot edit — could not be expressed.

## Decision

1. **A notification's source is `workflow:<workflow container id>`.** The runner passes the run's
   workflow; the service builds the source (`workflowNotificationSource` in `@note/protocol`). A
   mute with `kind: "*"` on that source silences that workflow and no other. The run still happens
   and the step still reports `done`.
2. **`POST /api/notifications` is removed**, with `notificationEmitRequestSchema`, the
   `notificationCreate` catalogue entry, its desktop offline-routing entry, and `client.notify` in
   `@note/plugin-sdk-server`. A plugin with something worth telling someone fires a trigger. The
   person decides, with a workflow, whether that becomes a notification.
3. **The emit path loses what only the route used**: the actor split, the plugin-ownership check,
   `dedupeKey` coalescing and `actions`. The recipient's `view` permission on a wired-in container is
   still checked, because that id arrives from a step upstream. The `dedupe_key`, `count` and
   `actions` columns stay, because dropping them is a schema change with nothing to gain; nothing
   writes them.
4. **Settings → Notifications lists workflows**: those search finds by type, plus any that have sent
   something or are already muted. The last group keeps a mute on a workflow that is no longer
   reachable removable.
5. **Migration `0003`** deletes mute rows whose source is not a workflow's. They could never match
   again, and the dialog no longer shows them. Existing notifications keep their `shell` source.

## Consequences

- A notification a plugin wants to send is now a trigger plus a workflow, and there is no shortcut
  back. That is ADR 0053's rule, enforced by a missing door rather than by review.
- The e2e suite can no longer `POST` a notification into existence. `e2e/fixtures.ts`
  `notifyingWorkflow` writes a trigger→notify graph as a Loro update on the sync socket (the canvas's
  own path, since `workflow` is a platform type with no service write) and starts a run.
- `appearance.ts` still picks the default glyph by `kind`, because rows from before this ADR say
  `shell` while their kind already said `workflow.notify`.

## Amendment, same day: the list is not a search

Item 4 first listed workflows with `GET /api/search?type=workflow`. On the development instance that
showed one of the account's eight workflows. A filter-only search walks every workflow on the instance
newest first and applies the ACL per batch, for four batches, and the e2e accounts own 925 workflows
newer than the account's samples, so the scan gave up before reaching them.

`GET /api/notifications/sources` replaces it. It collects the trees the person owns or was granted,
plus the trees holding anything else shared with them, then the live workflows in those trees through
`filterReadable`. Its cost follows what one account can see. The fallback for workflows that have
notified or are muted stays.

Search has the same limit for any rare type on a busy instance. That is not fixed here.
