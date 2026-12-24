# 0101 — Installers and updates come from the instance, and an update installs itself on the way out

- **Status:** accepted
- **Date:** 2026-08-30
- **Revised:** 2026-10-15
- **Absorbs:** 0104, 0212
- **Related:** [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md), [0100](0100-a-token-is-not-a-session.md), [0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md), [0130](0130-one-point-zero-is-the-floor.md), [0211](0211-the-phone-runs-the-desktops-core-and-a-push-is-sealed.md), [0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md)

## Context

The desktop app takes its **shell** from the server it is pointed at ([0002](0002-the-desktop-app-is-electron-around-a-local-origin.md)), so upgrading a
server upgrades every desktop client's shell. The other half — the main process, the preload, Chromium —
cannot arrive that way, and the shell's contract check is what notices: a client too old for the
server's shell refuses it, falls back to its bundled copy, and says a new installer is available. There
was nowhere to get one; installers were files somebody built and emailed. The Android app ([0211](0211-the-phone-runs-the-desktops-core-and-a-push-is-sealed.md))
had the same problem: `note.apk` beside a checkout on the one machine with an Android SDK.

## Decision

**An instance serves the installers for its own apps, and the desktop app updates itself from the
instance it is pointed at, silently, on quit.**

### 1. Releases on the instance

- Stored under `releases/<version>/<platform>/<file>` with a `desktop_release` row per
  `(version, platform)`. **Name-addressed, not content-addressed** like blobs ([0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md)):
  electron-updater reads a `latest*.yml` that names a file and asks for that name. The digest is kept,
  because the updater checks the download against it; an upload whose artefact disagrees with its
  channel file is refused.
- `releasePlatforms` (`packages/protocol/src/releases.ts`) is a zod enum **and** the PostgreSQL enum
  `release_platform`, so a new platform is a migration: `win-x64`, `linux-x64`, `mac-x64`, `mac-arm64`,
  `android` (`0009_android_release_platform.sql`). Android is one entry because there is one APK
  (`abiFilters` holds `arm64-v8a` and `x86_64`). `latest-android.yml` is carried for the digest check
  although nothing updates from it.
- **Only the newest release per platform is kept.** `ReleaseService.publish` prunes the rest (failures
  logged, not fatal); `latestPerPlatform` never answered anything else. There is no rollback to the
  previous installer: build the old version again and publish it — `publishedAt desc` makes it latest.
- **Publishing is a token, downloading is a session.** `POST /api/desktop/releases` needs the
  `releases:write` scope ([0100](0100-a-token-is-not-a-session.md)) and an account that is still an administrator (re-read on
  every request). Two calls like the blob upload: describe and get a ticket, then stream the bytes;
  nothing durable is written until they land.
- **Nothing is public.** `GET /api/desktop/releases` and `/api/desktop/updates/:platform/:file` are
  `requireUser`: an instance that tells strangers which version it runs has told them half an exploit.
  Adding an unauthenticated download needs a decision recorded here first.
- A 200 MB installer is fetched as a navigation, which carries only cookies. A second narrow cookie
  beside `note_media`: `GET` only, `httpOnly`, `SameSite=Strict`, path `/api/desktop`.
- Settings → Downloads lists the newest artefact per platform; the APK shows under a `Smartphone` icon.

### 2. The desktop updater (`packages/desktop/src/updater.ts`)

- **electron-updater, not a download loop.** What follows a download is per-platform (NSIS flags, an
  AppImage replacing the running file, a macOS bundle swap) and is how hand-rolled updaters brick
  installations. `electron-builder.yml` carries a `publish` block only so it emits the channel files,
  which are uploaded and served back verbatim.
- **The feed is a runtime value:** `setFeedURL` to `/api/desktop/updates/<platform>/` on the configured
  server before every check.
- **Nothing is minted to authenticate it.** Refreshing from the held cookie would race the window's own
  rotation and trip reuse detection, signing the app out to check for an update. The updater uses the
  bearer `LocalOrigin` last saw on the window's `/api/*` traffic. No bearer, no server configured, or the
  proxy seeing no network is a reason to retry in 30 s, and says which.
- **Nobody presses anything.** `autoDownload = true`, `autoInstallOnAppQuit = true`: the install runs
  silently during quit, after `before-quit` has flushed the outbox and closed the store, **without**
  relaunching — someone who closed Note wanted it closed. The one button, **Restart now**, is
  `quitAndInstall(true, true)`. An out-of-date native half is not merely stale; it refuses the server's
  shell, and a download costs nothing anyone is short of on an internal tool.
- **Silent `/S` against the assisted NSIS installer works**, and per-user (`perMachine: false`) keeps it
  out of UAC: the templates find the existing per-user `InstallLocation`, `_CHECK_APP_RUNNING` waits on
  `--updated`, and every `MessageBox` has an `/SD` default. The first install stays assisted, because
  choosing where software goes is a different act from the twentieth update.
- **First check after 45 s, then every six hours**, one rescheduling timeout. With install-on-quit the
  download must finish before the person closes the app; a daily check reaches an evening restarter two
  days late.

### 3. The Android build

The APK is built in a container, `infra/docker/Dockerfile.android` (a toolchain stage and a `scratch`
export into `dist/android/`), because the Windows workstation cannot run `npm` (CLAUDE.md §5).
`npm run android:build` builds in the container, `android:package` on a machine with the tools —
mirroring `desktop:build` / `desktop:package`. No NDK: nothing the app carries is compiled for bionic.
The Android app is versioned by `build.gradle.kts`, the desktop app by `package.json`,
independently.

## Consequences

- **An update is not refusable** short of pointing the app at nothing, and **a broken release is
  everybody's, quickly**: there is no staged rollout; unpublishing helps only clients that have not
  downloaded it. The settings panel is a report — no state in it asks for a click; `download` survives
  only for a download that failed part way.
- The Linux `tar.gz` target has no `APPIMAGE`, so its install throws on quit (caught, reported,
  non-fatal) after downloading something it cannot apply.
- **macOS is built on a Mac** (`npm run desktop:package -- --mac`), as one zip per architecture. Squirrel.Mac
  replaces an app only with one signed by the same certificate, so **updates need a Developer ID**. A
  build without one is signed ad hoc: it runs where it was built, Gatekeeper blocks it elsewhere, and
  the updater says it cannot update itself (`mac-signature.ts`) rather than downloading what would be
  refused. Going from an ad-hoc copy to a signed one is an install by hand.
- **Signing Android is a decision the build makes loudly.** Android upgrades in place only with the same
  key; without `packages/android/app/signing.properties` the build falls back to a fresh debug key per
  container build, so `scripts/build-android-docker.mjs` passes `--release` only when the file exists and
  otherwise says why. **Keep the keystore**: losing it means no installed copy can be upgraded again.
- `google-services.json` is a build input; without it the APK cannot receive pushes, and the wrapper only
  warns. The desktop and Android images are large and slow and are not in `npm run check`.
- Changes to the main process reach nobody until an installer is published; the shell's
  `nativeContract` ([0130](0130-one-point-zero-is-the-floor.md)) is how a too-old app says so. **The same goes for Chromium**: it is
  the app's own, not the operating system's, so its fixes arrive only with an installer, and this updater
  is what makes that prompt ([0002](0002-the-desktop-app-is-electron-around-a-local-origin.md) relies on it).
- **The Android app has no in-app updater.** An APK is installed by hand from Settings → Downloads;
  `latest-android.yml` is published and nothing reads it.

## History

- 2026-08-30 — Instance serves desktop installers; electron-updater with a runtime feed and the window's bearer; manual check/download/install (was ADR 0101).
- 2026-08-30 — Updates download and install silently on quit; six-hour checks (was ADR 0104).
- 2026-09-16 — Only the newest release per platform is kept (was ADR 0181, release part).
- 2026-09-22 — `android` is a release platform; the APK is built in a container (was ADR 0212).
- 2026-10-15 — The built-in VPN was removed ([0048](0048-the-vpn-is-a-tunnel-for-this-app-not-for-this-machine.md)): no Go stage in either container build, no tunnel in an
  installer or the APK, and no `--vpn` / `NOTE_VPN_REQUIRED` build flag.
- 2026-12-24 — macOS is built on a Mac, as a zip per architecture; an ad-hoc signed copy does not look for updates.
