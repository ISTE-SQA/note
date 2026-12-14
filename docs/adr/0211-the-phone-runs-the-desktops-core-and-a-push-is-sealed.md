# 0211 — The phone runs the desktop app's core, a push is sealed before Google sees it, and a share never sends

- **Status:** accepted
- **Date:** 2026-09-22
- **Revised:** 2026-10-15
- **Absorbs:** 0218
- **Related:** [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md), [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md), [0048](0048-the-vpn-is-a-tunnel-for-this-app-not-for-this-machine.md), [0053](0053-a-notification-is-something-you-asked-for.md), [0101](0101-installers-and-updates-come-from-the-instance.md), [0210](0210-a-phone-reads-the-layout-and-its-back-undoes.md)

## Context

The phone shell ([0210](0210-a-phone-reads-the-layout-and-its-back-undoes.md)) needed an app around it: an Android app that keeps the offline copy,
delivers notifications while it is not running, and — on
every platform — does not do its background copying over a metered connection unless somebody allows
it. Notifications go through Google's push service, encrypted under a key per user, so the phone can
draw one without a connection of its own.

The desktop app already does everything except the push, in about 21,000 lines of TypeScript in
Electron's main process: the loopback origin, the sealed store, PGlite, the Loro peer, the outbox, the
socket gateway, the backfill. Only six of its files import `electron`.

Asked for next: Note as a target in Android's share sheet, with a dialog that chooses where the shared
thing goes and an API by which a container type says whether it can be one.

## Options

- **Rewrite the core in Kotlin** behind a WebView: every rule a second time, in a second language, with
  no test suite. Rejected for the reason [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md) rejected Tauri — the sync engine written twice.
- **Run the copy inside the WebView** (service worker and PGlite in the page). A service worker cannot
  terminate a WebSocket, and the peer in the middle ([0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md)) is one.
- **Run the same core in a Node on the phone**, the WebView pointed at its loopback origin as
  Electron's window is. Taken.

## Decision

### 1. One core, two hosts

`packages/desktop/src/core.ts` holds the session, the shell source, the origin, the copy and the
bridge's answers behind a `Host`: where data lives, what seals a secret, how the person is asked a
question, how windows are told something. `main.ts` is the Electron host; `android/main.ts` the Android
one. One core per process, so it is module state, not a class.

### 2. The Node is Termux's, renamed into the APK

The only maintained Node for Android recent enough for `node:sqlite` is Termux's.
`packages/android/scripts/prepare.mjs` fetches it and its libraries by the pins and hashes in
`scripts/node-runtime.json`, and renames them `libnode.so` and `libnote_*.so`, rewriting the names inside
the ELF files. **Android only extracts `lib*.so` from an APK and only executes what it extracted into the
native library directory** (W^X since Android 10) — Syncthing-Android ships its daemon the same way. The
rename also keeps our zlib from being taken for the system's. Node's bundled CA list is used; Termux's
store path does not exist here. Termux keeps only current versions, so a pin that stops downloading is
bumped in that file, deliberately.

### 3. Kotlin stands where Electron stood

`packages/android/app` starts the Node as a child process and talks JSON lines over stdin and stdout: the
launch (paths and the data key), the network, the push token, a background pass, the window coming and
going, answers to questions. What `safeStorage` seals on a desktop is sealed with a data key the
**Android keystore** wraps; it reaches the Node on stdin at every launch, never on a command line or in a
file.

The WebView loads the loopback origin behind the same launch secret. There is no preload, so **the
bridge is HTTP to the origin**: `assets/bridge.js`, injected at document start for that origin only,
defines `window.note` over `POST /__native/invoke` and `/__native/events` (server-sent events for what
`ipcRenderer.on` was). It says `desktop: true` — this app keeps a copy and draws notifications — and `platform: "android"`, and leaves out `survival`, `downloads`, `update`, `quit` and
`controlsRect`, all of which the shell feature-detects.

### 4. No window, and still a socket

The peer signs in upstream with a window's access token, and a phone's WebView stops soon after it
leaves the screen. So during a background pass the Node opens a **headless window** on its own origin:
a refresh through the origin, a hello with the token that came back, a `reauth` when asked. The gateway
cannot tell it from a shell.

**The origin serialises `POST /api/auth/refresh`.** Two refreshes at once carry one refresh cookie, and
the server revokes the whole family for the second (reuse detection); a headless window beside the
WebView makes that likely.

### 5. Background work is WorkManager's, and a pass is bounded

A periodic job (`Sync.kt`, 30 minutes, battery not low) starts the Node if needed, sends `pass`, and
lets `backgroundPass` connect, drain the outbox, then walk the copy and fetch files until done or about
eight minutes pass. The job then stops the Node unless a window exists.

**Off the screen, the core uses the network only during a pass.** Android cuts a cached app off the
network seconds after it leaves the screen and its freezer stops the process minutes later; only work
Android schedules survives. The host tells the core `setAway`; away, the gateway's socket is held down
(`SyncGateway.hold`) and the headless window exists only for the length of a pass. A second pass is
queued a minute after the app leaves the screen (`Sync.left`), and coming back to the app cancels it.
Inside a pass the job holds the process, which matters: the headless window's first act rotates the
session, and a rotation the app never heard about revoked the whole session at the next launch.

### 6. Metered: off by default, on every native platform

The session carries `meteredSync` (absent means no). While the host says the connection is metered and
the person has not allowed it, the core holds back its **background** work — the "Everything" walk, the
files behind it, the plugins' code. What a window asks for and the socket's pushed rows are never held
back. The desktop asks the operating system every two minutes (`network-cost.ts`: Windows' connection
cost through PowerShell, NetworkManager's `Metered` on Linux; macOS cannot say, which counts as not
metered). Android reports `NET_CAPABILITY_NOT_METERED` as it changes and schedules its jobs `UNMETERED`
unless allowed, so on mobile data they wait for Wi-Fi; away from the screen a disallowed metered
connection gets no network at all, not even for the outbox or a push registration. The switch
is Settings → Storage → "Sync over metered connections", offered only by an app whose answer carries
`metered`.

### 7. A push is ciphertext, sealed with the account's key

The server keeps per account a 32-byte key (`push_key`, sealed by the platform's `SecretBox`) and a list
of devices (`push_device`, the FCM token unique across accounts, so a phone signed in as somebody else
moves). `POST /api/push/devices` registers a device and returns the key over the authenticated API.
Every notification, read and clear is sent to each device as an FCM data message `{ v, k, n, c }`:
AES-256-GCM over the JSON, tag appended, `note-push:v1:<key id>` as additional data
(`packages/server/src/push/envelope.ts`) — the layout Java's `AES/GCM/NoPadding` reads in one call.
Google sees four opaque strings; the phone decrypts with the key from its keystore and draws with no
connection, which is all a phone woken from Doze has time for.

FCM's v1 API is spoken directly (a signed JWT exchanged for a token, one POST per message), not through
`firebase-admin`. A device Google says is gone is forgotten. A server with no service account still
takes registrations and says `delivering: false`, and Settings → Notifications says so.

A push-drawn notification and the same one announced by the shell are **one** system notification: both
use the notification's id as the tag, as the desktop's toasts do ([0053](0053-a-notification-is-something-you-asked-for.md)). While the window is
in front, a push is left to the shell, which knows whether the centre is open.

### 8. A share lands where its type says, and never sends

**Three hops.** `MainActivity.receiveShare` copies the `content://` streams nothing else can read into
the app's cache, one directory per share, and tells the Node (`share` on stdin). The Node
(`packages/desktop/src/android/share.ts`) holds the share until the shell places or drops it, serves
exactly its files at `/__native/share/<id>/<n>` behind the launch secret, and deletes the directory
after. The shell asks what is waiting at boot (`note.shares`) — a share often starts the app — and is
told of one arriving while open (`note:share`).

**The type declares; its plugin places.** The manifest's `share: { accepts: ["text" | "files"], label }`
is read by the dialog without loading anything, and `ContainerTypeImpl.acceptShare(content, ctx)` does
the work headless and answers what to open. A type offered must have both. The picker is the shell's
`ContainerQuickPick`, narrowed to those types.

| Type                 | What a share becomes                                                    | Opens        |
| -------------------- | ----------------------------------------------------------------------- | ------------ |
| `document`           | the text at the end, each file a file container embedded below it       | the page     |
| `directory`          | each file a file container; the text a new page titled by the subject   | the new page |
| `mail-account`       | a new draft in its Drafts, subject from the sharing app, files embedded | the draft    |
| `rocketchat-channel` | a draft in the room (its empty one if it has one), files embedded       | the room     |

`writeShared` in `@note/editor-document` is the one implementation of "a share lands in a text".

**Nothing is sent.** A room or a mail account gets a draft, which the person reads over and sends — the
line the agent is held to (CLAUDE.md §4.5), for the same reason: a share sheet is two taps from anywhere,
and a message is not undone.

### The phone holds its secret to its own origin

The window loads only `http://127.0.0.1:<the running origin's port>` with no user name, and nothing before
the Node is ready; the launch cookie is a host cookie and ports do not scope it, so the port check in code
is what protects it — the network security config cannot name a port. Downloads send `x-note-desktop`
only to exactly that origin, take the secret from the running Node, and follow no redirect (security review 2026-12-14,
H2). A link leaves the app only from the main frame, on a gesture, by `http`, `https`, `mailto` or `tel`
(L42). `NoteAndroid` answers only calls carrying a per-window token held in the document-start script
injected for the origin alone (L41). A share reads only other apps' `content:` streams: 32 files, 256 MiB
each, 1 GiB in all (L40).

A `push_device` row carries the session family it was registered on, and revoking a family deletes its
rows — logout, a revoked session, revoke-others and password change, disable and role change, reuse
detection. Only an enabled account's devices on a live family are pushed to. On sign-out the phone deletes
its device, forgets the key, cancels its notifications and deletes its FCM token; with no key it draws
nothing (M8). Removing a device still does not rotate the account's key: every other phone gets the key
only by registering, which it does when its Node starts.

## Consequences

- **A phone and a desktop run one sync engine.** A fix to the copy reaches both; a change to `core.ts` is
  a change to both hosts, and `test/android-host.test.ts` drives the Android one as the app does. The
  local database's worker thread ([0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)) was chosen over a `utilityProcess` partly so this Node
  runs it too.
- **The APK is about 125 MB** with both ABIs (two Nodes, two ICU data files); arm64-only is
  roughly half.
- **Releasing the APK** — `android` as a release platform, the instance serving it under Settings →
  Downloads, the container build and the signing keystore — is in the release record ([0101](0101-installers-and-updates-come-from-the-instance.md)).
- **Firebase is per deployment.** The build reads `packages/android/app/google-services.json` when
  present, and the server needs `FCM_SERVICE_ACCOUNT_FILE` or `FCM_SERVICE_ACCOUNT`. Neither is in the
  repository; without them the app works and receives no pushes.
- **The key is per account, not per device**, as asked. Removing a device stops pushes to it but does not
  rotate the key. Rotation is possible later, because every push names its key.
- Not built: snapshots (the document picker returns no path, so the bridge has no `survival` and
  Settings shows no snapshot buttons); the desktop's download list; an in-app
  updater — the APK is updated by installing a new one; a web `share_target` (there is no web app
  manifest); sharing into the agent's chat or to a person (`rocketchat-user` would need a direct room
  first). The desktop app has no share sheet; drag and drop and paste cover it.
- Not verified on a device from this machine: the host, `bridge.js` and the shell were driven together
  in a phone-sized Chromium, but the Termux binary, the keystore, WorkManager and FCM have only been
  built. The emulator is not an option here (it took the VM down).
- To reverse it: delete `packages/android`, `packages/desktop/src/android`, the push routes and tables.
  `core.ts` stays; it is a better shape for the desktop app on its own.

## History

- 2026-09-22 — The Android app: the desktop core on Termux's Node, a Kotlin host, an HTTP bridge,
  WorkManager passes, metered sync off by default, sealed FCM pushes (was ADR 0211).
- 2026-09-23 — Android's back button asks the shell ([0210](0210-a-phone-reads-the-layout-and-its-back-undoes.md)); reads and dismissals cancel shade
  entries by tag ([0053](0053-a-notification-is-something-you-asked-for.md)).
- 2026-09-25 — Android share sheet: types declare `share` and implement `acceptShare`; nothing is sent
  (was ADR 0218).
- 2026-10-15 — The built-in VPN was removed ([0048](0048-the-vpn-is-a-tunnel-for-this-app-not-for-this-machine.md)): no tunnel in the APK, no `VpnIdleWorker`, and the
  Node is no longer told about downloads, which only kept the tunnel up.
- 2026-12-15 — Window and downloads held to the origin's port, bridge token, link and share limits; push rows end with their session (security review 2026-12-14).
