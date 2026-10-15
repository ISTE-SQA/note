# ADR 0104 — An update installs itself, on the way out

- **Status:** superseded by [0101](0101-installers-and-updates-come-from-the-instance.md), which absorbed it on 2026-09-26
- **Note (2026-10-15):** the built-in VPN this record mentions was removed; see [0048](0048-the-vpn-is-a-tunnel-for-this-app-not-for-this-machine.md).
- **Date:** 2026-08-30
- **Amends:** [ADR 0101](0101-the-installer-comes-from-the-instance.md) — the installer comes from the
  instance, and the app updates from it

## Context

[ADR 0101](0101-the-installer-comes-from-the-instance.md) built the feed and wired up
electron-updater, and then made every step of using it a decision:

```ts
autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = false;
```

with the comment _"so that a download is a choice somebody made and an install happens when they are
ready rather than under their hands"_. The settings panel grew a **Check for updates** button, then a
**Download** button, then a **Restart and install** button, in that order, one at a time.

That last button called `quitAndInstall()` with no arguments, and electron-updater's default for
`isSilent` is `false`. On Windows that spawns the NSIS installer **with its window up**. So the whole
path, for somebody who already had Note installed and running, was: open Settings, find the section,
press Check, press Download, wait, press Restart and install — and then click through a setup wizard,
with a Next button and a directory page, for software that was already installed and was at that
moment closing itself in order to be replaced.

Reported on 2026-08-30, in as many words: _"I do not like update functionality. On Windows this
downloads an installer which is quite weird user experience. I would like to have a completely silent
background update."_

The reasoning behind the flags was not wrong in general. It is wrong **here**, and the difference is
worth writing down rather than re-deriving.

## The decision

**Nobody presses anything.** The app checks on a timer, downloads what it finds, and installs it as it
exits — silently. Somebody closes Note; the next time they open it, it is the new version.

```ts
autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = true;
```

### Why the bandwidth argument does not survive here

"A download is somebody's bandwidth" is the right instinct for software that is downloaded over the
public internet by strangers on metered connections. This is an internal tool. The instance it updates
from is the same instance it is talking to all day, usually on the same network — often reachable
_only_ on that network, which is why there is a VPN in this app at all
([ADR 0048](0048-a-tunnel-for-this-app-only.md)). Nobody who can reach the feed is paying by the
megabyte to reach it, and an installer is smaller than an afternoon of the syncing this app already
does without asking.

Against that: an app whose native half is out of date is not merely stale, it is **broken in a
specific way this system builds on purpose**. The shell comes from the server
([ADR 0039](0039-the-desktop-app-is-a-local-origin.md)), so an app older than the server's shell
refuses that shell and falls back to its bundled copy. Every day somebody spends between a deploy and
a click on Download is a day of running an older product than the browser next to it is running. The
button was protecting a resource nobody was short of, at the cost of the thing the whole update
mechanism exists for.

### On the way out, not under their hands

`autoInstallOnAppQuit` is the half of this that makes silence honest rather than sneaky. The installer
runs during quit — after `before-quit` has flushed the outbox, checkpointed the CRDT documents and
closed the store — so nothing is replaced while it is being used, there is no "the application will
now restart" that interrupts anybody, and a person who never quits is never interrupted. It is
`install(true, false)`: silent, and **without** relaunching. Somebody who closes Note wanted Note
closed.

The one button left is **Restart now**, and it is the only thing in the panel that is not automatic.
It calls `quitAndInstall(true, true)` — silent, and force-run-after — so pressing it swaps the app and
brings it back. That is the only reason to press it: not to install, which will happen anyway, but to
have it happen now.

### `/S` against an assisted installer, which does work

The NSIS target here is `oneClick: false` with `allowToChangeInstallationDirectory` — an assisted
installer, because the **first** install is a person choosing where their software goes, and that is a
different act from the twentieth update. It is a fair question whether a silent `/S` update works
against one, and the answer is in electron-builder's own NSIS templates:

- `installSection.nsh` takes the assisted path and honours `${isForceRun}` only when `${Silent}`;
- `assistedInstaller.nsh`'s `initMultiUser` finds the existing per-user installation in
  `HKCU\Software\<guid>\InstallLocation` and selects per-user mode from it with no page shown;
- `multiUser.nsh`'s `setInstallModePerUser` reads `$INSTDIR` from that same key, so a silent update
  lands exactly where the person originally put it;
- `_CHECK_APP_RUNNING` sees `--updated` and waits for the app to exit rather than showing the "Note is
  running" dialog — and every `MessageBox` on that path carries an `/SD` default, so silent mode
  cannot block on one.

`perMachine: false` is what keeps this out of UAC: there is no elevation on the path, so nothing can
prompt. A per-machine installation would elevate and therefore _would_ show something, which is one
more reason this app installs per-user (ADR 0101).

### Six hours, not a day

The check moved from daily to every six hours, and the first one from three minutes after launch to
forty-five seconds — because with an install-on-quit policy, **the download has to finish before the
person closes the app, or the update waits for the one after that.** A daily check reaches somebody who
restarts each evening two days after a release; six hours reaches a copy left open through a working
day before they close it.

There is one rescheduling timeout rather than an interval, so the gap can be short while the check is
still refusing for a reason that ends by itself — no server configured on a first run, or no window
signed in yet, which is the credential the whole design turns on (ADR 0101) — and long once it has
one.

## Consequences

- **`nativeContract` does not move.** Nothing about the bridge changed: the same `note:update` actions,
  the same `UpdateState`. `download` is now vestigial and is kept only for a download that failed
  half way, which otherwise has nothing to press but "wait six hours".
- **An update is no longer refusable.** Somebody who wants to stay on an old version cannot, short of
  pointing the app at nothing. That is the correct default for an internal tool whose server decides
  what shell it must run, and it is a real loss of control; a per-machine "don't update" setting is a
  change to this file, not an oversight in it.
- **The settings panel is a report.** No state in it asks for a click. `available` is momentary,
  because the download starts itself; `ready` says when the install will happen rather than offering
  to do it.
- **A broken release is now everybody's, quickly.** Nothing here stages a rollout or lets an
  administrator pull one back — unpublishing the release from the instance is the whole of the
  remedy, and only for clients that have not downloaded it yet. That was already true and is more
  consequential now that the click is gone.
- **Linux is along for the ride, and one target of it is a lie.** `autoInstallOnAppQuit` on an
  AppImage replaces the file in place, which works. A `tar.gz` installation has no `APPIMAGE` in its
  environment and the install throws on quit — caught, reported, and non-fatal, but it will download
  something it cannot apply. The tarball exists for people who want the files rather than an
  installer, and it should probably not check for updates at all.
