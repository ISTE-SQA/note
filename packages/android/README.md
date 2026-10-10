# Note for Android

The desktop app's core (`packages/desktop/src/core.ts`) in a Node the APK carries, with a WebView on
its loopback origin. [ADR 0211](../../docs/adr/0211-the-phone-runs-the-desktops-core-and-a-push-is-sealed.md) is the design.

```
app/src/main/java/org/note/android/
  NodeHost.kt        starts the Node, speaks JSON lines with it, unpacks the payload
  MainActivity.kt    the WebView, the bridge injection, insets, files, back
  Keys.kt            the Android keystore: the data key, the push key, opening a push
  Push.kt            Firebase set up by hand; a push opened and drawn with no connection
  Sync.kt            the WorkManager job; unmetered unless allowed
  Notifier.kt        system notifications, tagged by the notification's id
  NetworkWatcher.kt  metered or not, and the DNS servers for the VPN helper
  LocalDownload.kt   a file from the app's own origin, copied into Downloads, never half-written
  DownloadService.kt the foreground service a download runs in, with its progress notification
app/src/main/assets/bridge.js   window.note, over /__native/* on the origin
scripts/prepare.mjs             the Node, the tunnel and the payload, beside the project
scripts/node-runtime.json       which Termux build, by hash
```

## Building

```
npm run android:build              # in a container: needs nothing but Docker
npm run android:package            # on this machine: needs the SDK and the rest, below
npm run android:package -- --release   # signed with app/signing.properties
```

The two mirror the desktop app's `desktop:build` and `desktop:package`, and mean the same thing:
`:build` is `infra/docker/Dockerfile.android` (ADR 0101) and `:package` is the local toolchain. Both
leave the APK in `dist/android/`; the local one also copies it to **`note.apk` beside the checkout**
(`~/workspace/note.apk` on the devbox; `NOTE_APK_OUT` to change it).

The local build needs a JDK 17+, the Android SDK (`ANDROID_HOME`, default `~/android-sdk`, with
platform 36 and build-tools 35), `patchelf` (`pip install --user patchelf`), `zip`, and `dpkg-deb`
or `ar`. It builds the desktop package and the client, builds the tunnel for Android if it is
missing, runs `scripts/prepare.mjs`, then Gradle.

**Publishing it.** `npm run desktop:publish -- --endpoint <url> --platform android` uploads what is
in `dist/android/` to an instance, which then lists it in Settings → Downloads like an installer;
the token needs `releases:write`. Publish a **signed** APK and not a debug one: Android upgrades a
package in place only if the new file carries the same signing key, and the container generates a
debug key per build, so a debug APK cannot be upgraded — the person has to uninstall first and the
offline copy on that phone goes with it. `packages/android/app/signing.properties` (gitignored) is
what makes it a release build, in both paths:

```
keytool -genkeypair -v -keystore packages/android/app/note.jks -alias note -keyalg RSA -keysize 4096 -validity 10000
```

```
storeFile=note.jks
storePassword=…
keyAlias=note
keyPassword=…
```

**Keep that keystore.** Losing it means no installed copy of the app can ever be upgraded again.

**Do not start the Android emulator on the devbox.** It took the whole VM down on 2026-09-22. Test on
a device, or an emulator on another machine.

## Testing it on a device

```
adb install -r ~/workspace/note.apk
adb logcat -s NoteNode NoteSync NotePush AndroidRuntime
```

1. **First run.** It shows the logo while it unpacks the payload (a few seconds, once per build),
   then the first-run page. Enter the server — `http://localhost:4242` where the device's loopback is
   forwarded to the dev stack (plain `http` is refused anywhere but loopback) — and sign in.
2. **The shell.** The phone layout (ADR 0210). Settings → Storage has the offline copy and "Sync over
   metered connections"; Settings → Notifications says whether this phone is registered for pushes;
   Settings → VPN is the university tunnel.
3. **Offline.** Open a few things, turn on airplane mode, force-stop the app, open it again: what was
   opened is still there and edits queue in the outbox.
4. **Metered.** Mark the Wi-Fi as metered (or use mobile data): the Storage panel says copying waits;
   turning the switch on lets it continue.
5. **Background sync.** WorkManager runs it through the job scheduler. Find its id and force it:
   `adb shell dumpsys jobscheduler | grep -A2 org.note.android` (the `JOB #u0a…/<id>` line), then
   `adb shell cmd jobscheduler run -f org.note.android <id>` — but WorkManager then refuses a
   periodic run that is not due yet. In a debug build run one pass now instead:
   `adb shell am broadcast -n org.note.android/.SyncNowReceiver`. Logcat says
   `NoteSync background pass: done` (or `no-copy` before anyone signed in).
6. **Notifications.** Need Firebase (below). With it, a workflow's notify step reaches the phone with
   the app closed; reading it on the desktop takes it off the phone.

7. **Sharing into Note.** Share a link, a picture or a few files from another app and pick Note:
   the "Save to Note" panel asks where it goes (ADR 0211). A share can also be sent from adb:
   `adb shell am start -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT "hello" org.note.android/.MainActivity`.

8. **Downloads.** Save a large file and go to the home screen: the notification shows its progress
   and Cancel, the file finishes, and the notification becomes "Download complete", which opens it.
   Cancelled or failed, nothing is left in Downloads. `adb logcat -s NoteDownload` says what happened.

The Node's own log is inside the app's data:

```
adb shell run-as org.note.android cat files/note/logs/android.log     # debug builds only
```

## Push notifications (Firebase)

1. Create a Firebase project and add an Android app with package name `org.note.android`.
2. Download `google-services.json` into `packages/android/app/` (git-ignored) and rebuild. Without
   it the app builds and runs, and Settings → Notifications says pushes are not available.
3. On the server, Project settings → Service accounts → _Generate new private key_, and point
   `FCM_SERVICE_ACCOUNT_FILE` at it (or put the JSON, or its base64, in `FCM_SERVICE_ACCOUNT`).
   Restart the server. `GET /api/push/devices` then answers `delivering: true`.

What Google carries is AES-256-GCM ciphertext under a key per account that Google never sees; see
`packages/server/src/push/envelope.ts` and `Keys.openPush`.
