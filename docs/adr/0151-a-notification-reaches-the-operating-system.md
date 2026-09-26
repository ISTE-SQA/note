# 0151 — A notification reaches the operating system

- **Status:** superseded by [0053](0053-a-notification-is-something-you-asked-for.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-12
- **Follows:** [ADR 0053](0053-a-notification-is-something-you-asked-for.md) — a notification is
  something you asked for; [ADR 0039](0039-the-desktop-app-is-a-local-origin.md) — the desktop app is a
  local origin, and takes its shell from the server

## Context

The notification centre has two surfaces and both of them require the window to be in front of you: a
list you open from the rail, and a number on the rail itself. ADR 0053 settled that nothing in this
product notifies on its own initiative — a notification exists because somebody drew a `notify` node
into a workflow — and that decision is what makes the gap conspicuous rather than tolerable. The one
kind of notification this platform has is, by construction, the kind the recipient asked to be
interrupted by; and the only way to receive it was to already be looking at the thing that would have
interrupted you.

So the workflow whose whole purpose is "tell me when the overnight import fails" told somebody who was
in a browser, or in a meeting, or whose window was behind an editor, and told them at the moment they
next happened to look at a bell. The badge is, in that case, not a notification. It is a record of one.

Nothing needs inventing to fix it. The operating system has the surface — a strip that survives the
window being behind something else, a notification centre of its own that keeps what you missed, and a
per-application switch the person already knows how to turn off. The desktop app is an application
installed on purpose, and it is the half of this product that can reach it.

## Options

**A browser notification, everywhere.** The Web Notifications API is in every browser the shell runs
in, and reaching for it costs a permission prompt. That prompt is the exact interruption ADR 0053
refused to make on somebody's behalf — asked, moreover, at the worst possible moment, which is the
first time a notification arrives. Rejected for the browser; the API is used in the desktop app as the
fallback below, where permission is not a question the person has to answer.

**The main process decides, from the frames it already sees.** The desktop app terminates the socket
(ADR 0042), so every `notify` frame passes through it on the way to the window. It would need no
bridge method at all. Rejected: the main process does not know whether the centre is open in front of
somebody, does not hold the row, and cannot open a container — so it would have to reimplement a third
of the shell to decide anything, and the decisions it made would drift from the ones the window makes.

**The window decides, the main process draws.** Taken. The split is the one this bridge has had since
it was written: the page does everything it can express, and the bridge is what a page genuinely
cannot do.

## Decision

**An arriving notification is also said out loud by the operating system, in the desktop app.**

1. **The window decides whether.** The store already receives the `notify` frame; on arrival it calls
   an `announce` hook. The one implementation is `lib/desktop-notifications.ts`, and it says nothing at
   all in a browser, nothing for a row that arrives already read, and nothing when the window has
   focus **and** the centre is open — which is somebody watching the list the row is landing in.
   Everything else is announced, including a row the server re-raised onto an id already seen: a
   re-raise is the same thing said again (§9), which is what deserves saying again.

   The **pushed** path is the only one that announces. A refetch after a reconnect replaces the list
   without coming through the hook, because an hour's missed notifications said at once, all stamped
   with the moment the socket came back, is worse than the silence it replaces.

2. **The main process draws it, and owns what a click means.** `note:notify` takes a title, a body and
   the row's id; `NativeNotifications` keys live toasts by that id, so a re-raise **replaces** its own
   toast rather than stacking a second one. A click raises the window — the one thing the page cannot
   do, and the reason this is a bridge method rather than a page-only feature — and sends the id back
   for the shell to open, because every rule about _whether_ a container can be opened already lives
   there.

3. **There is a ceiling, and passing it says so.** Ten toasts a minute, then one collapsed "More
   notifications" that opens the centre. A `notify` node inside a loop is one line of a graph, and this
   product has already produced a mirror that re-triggered itself 2,292 times a minute; the same shape
   reaching the operating system is a desktop nobody can use. The rows are not rate-limited — they are
   in the centre, complete — only the toasts are. The empty id is the collapsed toast's, and an id the
   shell cannot place (a reload, a trimmed list) opens the centre for the same reason.

4. **The native contract goes to 4, and the shell still asks for 3.** This is the first raise that is
   deliberately not matched by `shellNativeContract`. Asking for 4 would refuse _this whole shell_ to
   every 1.0.x app installed today — they would keep their bundled build and stop receiving every other
   change from the server (ADR 0039) — in exchange for a toast. So the shell feature-detects
   `note.notify` instead, and an app older than it falls back to the page's own `Notification`, which
   Electron draws with the same platform notification service. What the fallback loses is the window
   being raised on click and the answer saying whether anything was drawn.

   The rule at the top of `native-contract.ts` therefore gains a companion: **raise the floor when the
   shell cannot work without the new thing, and feature-detect when it can.**

5. **The application identity is declared.** `app.setAppUserModelId("org.note.desktop")`, which has to
   be the `appId` the installer writes onto the Start Menu shortcut or Windows files the toast under
   Electron's own name — or does not show it. A unit test compares the constant against
   `electron-builder.yml`, because nothing on any other operating system can observe the mismatch.

## Consequences

- No schema change, no protocol change, no server change. A notification's shape already carried
  everything a toast needs, and the mute rules of §9 still decide whether one exists at all — which
  means the existing settings are also the off switch for this, one source and kind at a time, beside
  the operating system's own per-application one.
- `packages/desktop` changed, so this reaches nobody until an installer is published (1.0.6) —
  except through the page fallback in point 4, which reaches every installed app on its next launch.
- The centre is unchanged. This adds a delivery, not a second inbox: reading a row on either side
  marks it read on both, because there is only one row.
- **Verified in the shell rather than in Electron**, by stubbing `window.note` in a plain browser
  against the running stack: a real emitted notification reaches the bridge with the server's own id,
  a re-raise reaches it again under that id, the centre-open case stays silent, and a click on the
  toast opens the container in a tab. What that does not cover is the platform drawing one, which no
  test on this box can: it has no notification service and cannot start a window at all.
- To reverse it: drop the `announce` option from the store. The bridge method becomes unused rather
  than wrong, and the contract number stays spent — never reused, per the rule it is governed by.
