# 0214 — The phone's back undoes, and a notification is one thing on every device

- **Status:** superseded by [0210](0210-a-phone-reads-the-layout-and-its-back-undoes.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-23
- **Extends:** [0210](0210-a-phone-reads-the-layout-it-does-not-divide-it.md) (the phone's shell, whose
  "back gesture" was left unbuilt), [0211](0211-the-phone-runs-the-desktops-core.md) (the Android app),
  [0151](0151-a-notification-reaches-the-operating-system.md) (native notifications)
- **Leaves alone:** [0209](0209-a-click-inside-a-view-opens-a-temporary-tab.md) — the desktop still
  has no tab history

## Context

Three reports from using the apps, all of the same shape: something the operating system owns — its
back button, its notification list — did not agree with what the shell knew.

1. **Android's back did nothing useful.** `MainActivity` asked the WebView whether it could go back,
   and the shell only ever uses `router.replace`, so the answer was almost always no and the app went
   to the background — with the tabs screen open, a menu up, or a conversation open in the one-column
   mail view. ADR 0210 listed it as not built.
2. **Clicking a Windows toast did not open what it was about, or only slowly.** The click was heard
   on the `Notification` object in the main process, and only while that object was alive. A toast
   that timed out into Action Center is reported closed and was dropped; a click on it then reached
   nobody in this process, so Windows activated the app afresh — a second `Note.exe`, which found the
   single-instance lock, raised the first window and quit. The window came forward, slowly, and
   nothing opened. The COM activator's CLSID was also random per run, so a toast from before a
   restart could not be routed back at all.
3. **Reading or dismissing on one device did not reach the others.** The window's socket in the
   desktop and Android apps ends in the app on loopback (ADR 0042) and stays open while the app's own
   socket to the server is down — a laptop asleep, a phone's Node frozen in the background — so every
   `notificationsRead` frame in that time was lost and nothing asked again. A dismissal was sent as a
   read, so other windows kept the row. And no toast or shade entry was ever taken back when its row
   was read elsewhere, unless FCM happened to be configured on the phone.

## Decision

### Back, on the phone, undoes the newest thing

`MainActivity` asks the shell first (`window.__noteBack()`, which `bridge.js` routes to the one
listener registered with `note.onBack`), and goes to the background only on `false`. The shell's
answer (`state/back.ts`), in order:

1. a layer drawn over the page — a dialog, menu or sheet, found by reka's `data-dismissable-layer`
   in the page and in plugin shadow roots — is closed with Escape;
2. the notification centre, or any of the phone's screens, goes back to the page (from "All
   workspaces" to the workspace screen);
3. a step the view in front offered (`backStep`, the one-column mail and chat) is taken;
4. the newest **move** is undone (`lib/back-trail.ts`): a tab that was _opened_ is closed and the one
   before comes forward; a _switch_ to a tab or workspace that was already open switches back; a
   container _replaced_ in its tab is put back.

Moves are recorded by watching the front tab, and a tab that was closed is not a move — back does not
reopen what somebody just closed. Moves whose tabs have since gone are skipped. Fifty are kept, in
memory. Only the Android bridge has `onBack`, so the desktop and the browser record nothing and ADR
0209 stands: no tab history, no arrows.

### A toast click is one route that always works

- `app.setToastActivatorCLSID` with a fixed GUID (`toastActivatorClsid`), before ready — never to be
  changed, since a toast in Action Center names the one current when it was shown.
- On Windows the toast is built from `toastXml` whose `launch` is `note-notification:<id>`, and
  `Notification.handleActivation` turns every activation — live object or not, including one that
  started the app — into `NativeNotifications.activated(id)`. The object's own `click` goes to the
  same method; two reports of one click inside a second are one.
- A toast's tag is the notification id, and on Windows a toast reported closed is still held (it is
  in Action Center), bounded as before by the 32-entry map.
- A click is handed only to a shell that said it is listening (`note:notification-subscribe`, sent by
  the preload when the shell subscribes). One that arrives while the window loads, or before the app
  finished starting, is held and handed over on subscription — rather than sent to a page with nobody
  listening.

### Read and dismissed are the same everywhere

- A dismissal is sent as `notificationsRead` with `removed: true`. A shell that knows the field drops
  the rows; an older one marks them read, which is still true.
- The store refetches its first page whenever frames may have been missed without the window's socket
  closing: the app's own socket coming back from `false`, and a window returning from more than ten
  seconds in the background.
- Every read, removal and clear — pushed, or found by that refetch — is passed to
  `note.closeNotifications(ids | null)`, which closes the desktop toasts this process holds and, on
  Android, cancels the shade entries by tag through a `notify-close` command. Feature-detected, so an
  app without it behaves as before.

## Consequences

- The back button needs the new APK (`bridge.js`, `MainActivity`); a shell served to an older APK
  finds no `onBack` and changes nothing. The toast fixes need a new desktop installer; the shell's
  half is feature-detected against both.
- Closing the workspace's last tab by undoing its opening empties the workspace, which closes it, as
  closing that tab by hand does (§6.1).
- A toast from before this version, clicked in Action Center, still cannot be routed: its activator
  CLSID was that run's random one.
- Not verified on Windows or on a phone from this box (no Windows, no emulator). The back button was
  driven in a phone-width browser with a stand-in `note.onBack`; the toast code is covered by
  `packages/desktop/test/notifications.test.ts` and the store's by `packages/client/test/notifications.test.ts`.
