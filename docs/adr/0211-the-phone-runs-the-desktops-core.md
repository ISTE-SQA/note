# 0211 — The phone runs the desktop app's core, and a push is sealed before Google sees it

- **Status:** accepted
- **Date:** 2026-09-22
- **Follows:** [ADR 0002](0002-desktop-shell-electron.md) (Electron, and why the engine is the
  product), [ADR 0039](0039-the-desktop-app-is-a-local-origin.md) (a local origin),
  [ADR 0048](0048-a-tunnel-for-this-app-only.md) (the VPN), [ADR 0151](0151-a-notification-reaches-the-operating-system.md)
  (notifications reach the operating system), [ADR 0210](0210-a-phone-reads-the-layout-it-does-not-divide-it.md)
  (the phone's shell)

## Context

ADR 0210 gave the shell a phone layout. What was asked for next was the app around it: an Android
app that keeps the offline copy, reaches the server through the university VPN, delivers
notifications while it is not running, and — on every platform — does not do its background copying
over a metered connection unless somebody allows it. Notifications were to go through Google's
push service, with the payload encrypted under a key per user so the phone can decrypt and draw one
without a connection of its own.

The desktop app already does everything except the push, in about 21,000 lines of TypeScript in
Electron's main process: the loopback origin, the sealed store, PGlite, the Loro peer, the outbox,
the socket gateway, the backfill, the tunnel supervisor. Only six of its files import `electron`.

## Options

1. **Rewrite the core in Kotlin** behind a WebView. Every rule in those 21,000 lines, a second time,
   in a second language, with no test suite on the second side. Rejected for the same reason ADR 0002
   rejected Tauri: the sync engine written twice.
2. **Run the copy inside the WebView** — a service worker and PGlite in the page. A service worker
   cannot terminate a WebSocket, and the peer in the middle (ADR 0042) is a WebSocket terminator; it
   would be a different design of the offline half, not a port of it.
3. **Run the same core in a Node on the phone**, with the WebView pointed at its loopback origin
   exactly as Electron's window is. Taken.

## Decision

### The core is a module with two hosts

`packages/desktop/src/core.ts` is what used to be the middle of `main.ts` — the session, the VPN, the
shell source, the origin, the copy and the bridge's answers — moved unchanged behind a `Host`: where
data lives, what seals a secret, how the person is asked a question, how windows are told something.
`main.ts` is the Electron host; `android/main.ts` is the Android one. One core per process, so it is
module state rather than a class.

### The Node is Termux's, renamed into the APK

The only maintained Node for Android recent enough for `node:sqlite` is Termux's (24.18 today).
`packages/android/scripts/prepare.mjs` fetches it and its seven libraries by the pins in
`node-runtime.json`, checks the hashes, and renames them `libnode.so` and `libnote_*.so` with the
names inside the ELF files rewritten to match. Android only extracts `lib*.so` from an APK and only
lets an app execute what it extracted into its native library directory (W^X since Android 10), which
is also how Syncthing-Android ships its daemon. The rename also keeps our zlib from being taken for
the system's. It uses Node's bundled CA list, not Termux's store path, which does not exist here.

The Termux repository keeps only current versions, so a pin that stops downloading is bumped in that
file, deliberately. The cache under `packages/android/build/runtime/` means that only matters on a
fresh checkout.

### Kotlin stands where Electron stood

The Kotlin side (`packages/android/app`) starts the Node as a child process and talks JSON lines over
its stdin and stdout: the launch (paths, and the data key), then the network, the push token, a
background pass, the window coming and going, answers to questions. The Node answers with `ready`,
`load`, `notify`, `push-key`, `settings`, `pass-done`, and questions of its own. What `safeStorage`
seals on a desktop is sealed with a data key the **Android keystore** wraps, and that key reaches the
Node on stdin at every launch, never on a command line or in a file.

The WebView loads the loopback origin behind the same launch secret. There is no preload, so the
bridge is **HTTP to the origin**: `assets/bridge.js`, injected at document start for that origin
only, defines `window.note` over `POST /__native/invoke` and `/__native/events` (server-sent events
for what `ipcRenderer.on` was). It says `desktop: true` — this app keeps a copy, has a VPN and draws
notifications, which is what the shell gates on that flag — and `platform: "android"`, and leaves out
what a phone cannot do (`survival`, `downloads`, `update`, `quit`, `controlsRect`). The shell already
feature-detected all of those.

### No window, and still a socket

The peer signs in upstream with a window's access token. A desktop's last window hides rather than
closes; a phone's WebView stops soon after it leaves the screen. So while the activity is not in the
foreground the Node opens a **headless window** on its own origin: a refresh through the origin, a
hello with the token that came back, a `reauth` when asked. The gateway cannot tell it from a shell,
and nothing in the sync path changed.

Two refreshes at once carry one refresh cookie, and the server revokes the whole family for the
second (reuse detection). A desktop with two windows could already do that; a headless window beside
the WebView makes it likely. **The origin now serialises `POST /api/auth/refresh`.**

### Background sync is WorkManager's, and a pass is bounded

A periodic job (30 minutes, battery not low) starts the Node if it is not running, sends `pass`, and
lets the core's `backgroundPass` run: connect, drain the outbox, then the walk and the files until they
finish or eight minutes pass. The job then stops the Node unless a window exists. The pushed rows need
nothing extra: they arrive on the socket as soon as it is welcomed.

### Metered: off by default, on every native platform

The session gains `meteredSync` (absent means no). The core holds back its **background** work — the
"Everything" walk, the files behind it, the plugins' code — while the host says the connection is
metered and the person has not allowed it. What a window asks for is never held back, and neither are
the socket's pushed rows. The desktop asks the operating system every two minutes (Windows' connection
cost through PowerShell, NetworkManager's `Metered` on Linux; macOS cannot say, and "cannot say" is
treated as not metered). Android reports `NET_CAPABILITY_NOT_METERED` as it changes, and schedules the
job itself as `UNMETERED` unless allowed, so on mobile data it is not even started. The switch is
Settings → Storage → "Sync over metered connections", offered only by an app whose answer carries
`metered`.

### Off the screen: nothing on a metered connection, and the VPN for five minutes

The Android host tells the core whether the app is on the screen (`setAway`). With it off the
screen on a metered connection, and syncing on one not allowed, the core uses the network for
**nothing**: the gateway's socket is held down (`SyncGateway.hold`), so no live updates, and neither
the headless window, the outbox, a push registration nor the VPN runs. A pass reports `metered`.
Pushed notifications still arrive, because Google's connection is the phone's rather than the app's,
which is what sealing the push was for.

The VPN is put down five minutes after the app leaves the screen (`VpnRoute.hold`): a university's
gateway counts sessions, and one kept by a phone in a pocket is one somebody else cannot have. A
background pass lifts that hold while it runs, and coming back to the app lifts it at once.

The headless window waits 30 s after the activity stops before its first refresh. A refresh is a
rotation, and leaving the screen is when Android kills the process: a rotation the server made and
the app never heard revoked the whole session at the next launch (reuse detection).

### A push is ciphertext, sealed with the account's key

The server keeps, per account, a 32-byte key (`push_key`, itself sealed by the platform's `SecretBox`)
and a list of devices (`push_device`, FCM token unique across accounts, so a phone that signs in as
somebody else moves). `POST /api/push/devices` registers a device and hands back the key over the
ordinary authenticated API. Every notification, read and clear is then sent to each of the account's
devices as an FCM data message `{ v, k, n, c }`: AES-256-GCM over the JSON, with the tag appended and
`note-push:v1:<key id>` as additional data — the layout Java's `AES/GCM/NoPadding` reads in one call.
Google sees four opaque strings. The phone opens it with the key from its keystore and draws it with
no connection, which is what a phone woken from Doze has time for.

FCM's v1 API is spoken directly (a signed JWT exchanged for a token, then one POST per message), not
through `firebase-admin`. A device Google says is gone is forgotten. A server with no service account
still takes registrations and says `delivering: false`, and Settings → Notifications says so.

A notification drawn by a push and the same notification announced by the shell once it wakes are one
system notification, not two: both use the notification's id as the tag, as the desktop's toasts
do (ADR 0151). While the window is in front, a push is left to the shell, which knows whether the
centre is open.

## Consequences

- **The APK is about 125 MB** with both ABIs: two Nodes (59 MB), two ICU data files (33 MB) and two
  tunnels. An arm64-only build for phones is roughly half. The payload (the core's JavaScript, its
  packages and the shell) is 17 MB and is unpacked once per build of it.
- **A phone and a desktop run one sync engine.** A fix to the copy reaches both. A change to
  `core.ts` is a change to both hosts, and `test/android-host.test.ts` drives the Android one the way
  the app does.
- **Firebase is per deployment.** The build reads `packages/android/app/google-services.json` when
  present (no google-services plugin, so the app builds and works without one), and the server needs
  `FCM_SERVICE_ACCOUNT_FILE` or `FCM_SERVICE_ACCOUNT`. Neither is in the repository.
- **The key is per account, not per device**, as asked. Removing a device stops pushes to it but does
  not rotate the key; a lost phone that still holds the key could read pushes only if it were also sent
  them, which it no longer is. Rotation is possible later, because every push names its key.
- **Not done:** snapshots (the document picker returns no path), the desktop's download list, and an
  APK updater — the Android app is updated by installing a new one. **Not verified on a device from
  this machine**: the Node host, the bridge and the shell were driven together on this box (the real
  host, the real `bridge.js`, a phone-sized Chromium), but the Termux binary, the keystore, WorkManager
  and FCM have only been built, not run. The emulator is not an option here (it took the VM down).
- To reverse it: delete `packages/android`, `packages/desktop/src/android`, the push routes and tables.
  `core.ts` stays; it is a better shape for the desktop app on its own.
