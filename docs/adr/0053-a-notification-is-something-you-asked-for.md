# 0053 — A notification is something you asked for, and it is one thing on every device

- **Status:** accepted
- **Date:** 2026-08-20
- **Revised:** 2026-12-18
- **Absorbs:** 0099, 0151, 0167, 0192
- **Related:** [0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md), [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md), [0211](0211-the-phone-runs-the-desktops-core-and-a-push-is-sealed.md), [0028](0028-opening-is-a-gesture-and-an-application-captures-its-subtree.md), [0153](0153-a-reminder-is-a-trigger-the-calendar-fires.md)

## Context

Note.md §9 once gave every installed plugin an emit API and left _when_ to use it to the plugin. The
permission model around it — a service may notify somebody about a container it owns the type of and
they can read — answers "may this plugin address this person". It does not answer the question that
matters to the person: **should anything have been said at all.** The centre's three emitters showed the
failure: a bulk wiki or RocketChat fetch announcing it had finished to somebody already watching the tree
fill in, and `workflow.approval` repeating an approval that was already durable, pushed, refetched on
reconnect and shown in a modal. None was asked for; a mute is what you reach for after being interrupted.

The one kind of notification left is, by construction, the kind the recipient asked to be interrupted
by — and it only reached them if they were already looking at the bell. The operating system has the
surface: a strip that survives the window being behind something else, a centre of its own, and a
per-application switch the person already knows.

## Decision

### 1. Only a workflow notifies

**Nothing in this platform creates a notification unless the user built the thing that creates it.** The
only caller of `NotificationService.emit` is the workflow runner's `notify` step ([0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md)),
placed on a canvas by the person who will receive it. A fresh instance notifies about nothing until
somebody draws a graph that says otherwise.

**There is no route to emit through.** `POST /api/notifications`, `notificationEmitRequestSchema`, the
`notificationCreate` catalogue entry and `client.notify` in `@note/plugin-sdk-server` do not exist. A
plugin with something worth telling someone fires a trigger ([0153](0153-a-reminder-is-a-trigger-the-calendar-fires.md) is the calendar's), and the
person decides with a workflow whether that becomes a notification. The rule is enforced by a missing
door, not by review.

The emit path checks the recipient's `view` permission on a wired-in container, because that id arrives
from a step upstream. The `dedupe_key`, `count` and `actions` columns stay; nothing writes them.

### 2. Muted per workflow

**A notification's source is `workflow:<workflow container id>`** (`workflowNotificationSource` in
`@note/protocol`). A mute with `kind: "*"` on that source silences that workflow and no other; the run
still happens and the step still reports `done`. This is the mute a person needs — "this workflow is too
noisy", often one shared with them that they cannot edit.

**Settings → Notifications lists workflows** from `GET /api/notifications/sources`: the live workflows
(through `filterReadable`) in the trees the person owns or was granted and the trees holding anything
else shared with them, plus any workflow that has notified them or is muted, so a mute on an unreachable
workflow stays removable. **Not a search**: a filter-only search walks every workflow on the instance
newest first and gave up before reaching the account's own on a busy instance.

### 3. A notification looks like what it is about

A notification carries an **`icon`** (a lucide name) and a **`color`** (one of the eight `labelColors`),
both nullable, both the emitter's to choose. Rows carry no `source · kind` line.

- **Names, never values.** The colour resolves through `--note-label-*`, redefined per theme; the icon
  through `sidebar/icons.ts`. Nothing an emitter sends reaches the DOM as anything but a class or a CSS
  variable name. A hex or an SVG was rejected: legible in daylight, illegible at night, and markup in
  the DOM.
- **The platform assigns no meaning.** Red is not "error"; the workflow's author states their own
  priority scheme. A severity enum would make the platform the authority on what only the graph knows.
- **The fallback is by `kind`**, in `components/notifications/appearance.ts`: `workflow.*` gets the
  `workflow` glyph, anything else `bell`. An unknown icon name falls back the same way. There is no way
  to ask for no glyph.
- **Both are input ports on the notify step**, so a branch or a transform can decide them; the
  properties panel draws them as a glyph button and eight swatches. A colour outside the palette is
  **dropped, not failed on** — losing a notification over `"grean"` hides what somebody asked to hear.
- `UiApi.pickIcon` is the shell's icon grid as a promise: a name, `null` for "no icon", `undefined` for a
  cancel — three outcomes, because a caller that cannot tell "clear it" from "leave it" wipes an icon on
  every Escape.

The unread mark is the row's **left edge** in the brand colour; the timestamp sits top right.

### 4. It reaches the operating system

**The window decides whether; the main process draws.** On a **pushed** `notify` frame the store calls
`announce` (`lib/desktop-notifications.ts`), which says nothing in a browser, nothing for a row that
arrives already read, and nothing when the window has focus **and** the centre is open. A refetch after
a reconnect never announces: an hour's missed notifications said at once is worse than silence. A
browser gets no permission prompt — that prompt is the interruption this record refuses to make.

- `note:notify` takes a title, body and id; `NativeNotifications` (`packages/desktop/src/notifications.ts`)
  keys toasts by id, so a re-raise **replaces** its own toast. A click raises the window and hands the id
  back to the shell, which owns whether a container can be opened.
- **Ten toasts a minute, then one collapsed "More notifications"** that opens the centre. A `notify` step
  in a loop is one line of a graph; the rows are not rate-limited, only the toasts.
- **Feature-detect rather than raise the floor.** `shellNativeContract` stays 3 and the shell detects
  `note.notify`; an older app falls back to the page's own `Notification`. The rule at the top of
  `native-contract.ts`: **raise the floor when the shell cannot work without the new thing, and
  feature-detect when it can.**
- `app.setAppUserModelId("org.note.desktop")` must equal the installer's `appId`, or Windows files the
  toast under Electron's name or drops it. A unit test compares it with `electron-builder.yml`.
- **Windows activation is one route.** `app.setToastActivatorCLSID` with a fixed GUID
  (`toastActivatorClsid`) — **never to be changed**, since a toast in Action Center names the CLSID
  current when it was shown. The toast's `toastXml` launch is `note-notification:<id>`, and
  `Notification.handleActivation` turns every activation — live toast, Action Center, or one that
  started the app — into `NativeNotifications.activated(id)`; the object's own `click` goes to the same
  method, and two reports within a second are one. A toast reported closed on Windows is still held (it
  is in Action Center), within the 32-entry map. A click is handed only to a shell that has subscribed
  (`note:notification-subscribe`); one arriving earlier is held until it does.
- On Android a push draws the same notification under the same id tag ([0211](0211-the-phone-runs-the-desktops-core-and-a-push-is-sealed.md)).

**A notification opens where its subject is already shown** (`openWhereShown` in
`components/search/navigate.ts`): the tab of the container, or of a capturing ancestor
([0028](0028-opening-is-a-gesture-and-an-application-captures-its-subtree.md)), in the workspace in front and then the others, most recently used first; otherwise an
ordinary open.

### 5. Read by looking

- **`readWhenOpened`** on the notify step ("Mark read when opened"), stored as
  `notification.read_when_opened` only when the step was given a container. A missing field means no.
- **On screen** means the container **or its parent** is shown in a window in front: the front tab of
  every pane in the active workspace, plus what a view reports with `ctx.ui.showing(ids)`. A parent
  that is a folder (`directory`) does not count: it lists the container, it does not show it
  ([0235](0235-a-question-in-a-chat-waits-and-asking-it-is-a-trigger.md)). "In front" is
  `visibilityState === "visible"` and `document.hasFocus()`. `state/notification-attention.ts` marks
  flagged unread rows read whenever the list, the screen or the focus changes.
- **A toast waits `HOLD_MS` (one second) while the window is in front**, then is not shown if its
  subject is on screen — whether or not the step marks it read.

### 6. Read and dismissed are the same everywhere

- A dismissal is sent as `notificationsRead` with `removed: true`; an older shell marks those rows read,
  which is still true.
- The store refetches its first page whenever frames may have been missed without the window's socket
  closing — the desktop or Android app's own socket coming back (the window's socket ends at loopback,
  [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md)), or a window returning after more than ten seconds hidden.
- Every read, removal and clear, pushed or refetched, is passed to `note.closeNotifications(ids | null)`,
  which closes the desktop's held toasts and cancels Android shade entries by tag (`notify-close`).
  Feature-detected.

## Consequences

- A bulk fetch of a wiki or a room ends in a log line. Somebody who starts a two-hour fetch and walks
  away builds a workflow with a trigger and a `notify` step; only the people who want it have it.
- The e2e suite cannot `POST` a notification into existence: `e2e/fixtures.ts` `notifyingWorkflow`
  writes a trigger→notify graph as a Loro update on the sync socket and starts a run.
- Rows from before per-workflow sources say `shell`; `appearance.ts` still keys its fallback on `kind`.
- The centre is the one inbox; a toast is a delivery of the same row, so reading on either side reads
  both, and the §9 mutes are also the off switch for toasts.
- Only the RocketChat client calls `showing` (its selected room). The mail client does not, so a mail
  notification counts as on screen only when its thread or folder is a tab. An embed calling `showing`
  does nothing.
- A toast from an app build before the fixed CLSID cannot be routed from Action Center.
- Not verified on Windows or a phone from this box; the toast code is covered by
  `packages/desktop/test/notifications.test.ts`, the store by `packages/client/test/notifications.test.ts`.

## History

- 2026-08-20 — Only a user-built workflow's `notify` step notifies; plugins stop emitting on their own
  (was ADR 0053).
- 2026-08-29 — `icon` and `color` chosen by the emitter; the `source · kind` line leaves the row;
  `UiApi.pickIcon` (was ADR 0099).
- 2026-09-12 — The desktop app shows arriving notifications through the operating system, rate-limited,
  feature-detected (was ADR 0151).
- 2026-09-15 — `POST /api/notifications` and `client.notify` removed; source is `workflow:<id>` and mutes
  are per workflow; the list comes from `GET /api/notifications/sources` (was ADR 0167).
- 2026-09-17 — `readWhenOpened`, `ctx.ui.showing`, and a one-second hold before a toast in a window in
  front (was ADR 0192).
- 2026-09-23 — Fixed toast activator and `handleActivation` on Windows; dismissals as `removed: true`;
  refetch after missed frames; reads close OS toasts and Android shade entries. This is the notification
  half of ADR 0214, whose back-gesture half is in [0210](0210-a-phone-reads-the-layout-and-its-back-undoes.md).
- (undated in the records) — A notification's action opens where its subject is already shown, in any
  workspace (`openWhereShown`).
- 2026-12-18 — A folder in front no longer reads what is in it ([0235](0235-a-question-in-a-chat-waits-and-asking-it-is-a-trigger.md)).
