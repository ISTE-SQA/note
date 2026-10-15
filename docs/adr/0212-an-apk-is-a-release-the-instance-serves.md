# 0212 — An APK is a release the instance serves, and it is built in a container

- **Status:** superseded by [0101](0101-installers-and-updates-come-from-the-instance.md), which absorbed it on 2026-09-26
- **Note (2026-10-15):** the built-in VPN this record mentions was removed; see [0048](0048-the-vpn-is-a-tunnel-for-this-app-not-for-this-machine.md).
- **Date:** 2026-09-22
- **Extends:** [0101](0101-the-installer-comes-from-the-instance.md) (an instance serves its own
  installers), [0211](0211-the-phone-runs-the-desktops-core.md) (the Android app)

## Context

ADR 0211 built the Android app, and left it where a build lands: `note.apk` beside the checkout, on
the one machine that has an Android SDK. Getting it onto a phone meant somebody copying a file —
which is exactly the arrangement ADR 0101 removed for the desktop installer, in its own words
"somebody emails you one".

The product already has the answer for that. An instance holds the artefacts it was given, Settings
→ Downloads lists them, and the app checks its own platform for something newer. The APK was not in
it for one reason: `releasePlatforms` had four entries and none of them was Android, and the list is
a **PostgreSQL enum** as well as a zod one, so the gap was a migration rather than a flag.

The second half is where an APK comes from. `npm run android:build` needed an Android SDK, a JDK,
Gradle and `patchelf` on the machine — which the devbox has and the Windows workstation this
repository is mostly worked on does not, and cannot get: that box must not run `npm` at all
(CLAUDE.md §5, npm 11.7.0 rewrites the lockfile). The Windows installer had the same problem in 2026
and `infra/docker/Dockerfile.desktop` is what answered it.

## Decision

**`android` is a release platform**, and an APK is published, listed and downloaded exactly as an
installer is.

- One entry, named for the platform rather than an architecture, because there is one file:
  `abiFilters` puts `arm64-v8a` and `x86_64` in the same APK, so a phone and an emulator install the
  same artefact and `android-arm64` would be a distinction with no file behind it.
- `0009_android_release_platform.sql` adds the value to `release_platform`. A new migration and not
  a fold: 1.0.0 is deployed, and the baseline is the schema every 1.0.0 instance starts from.
- `latest-android.yml` is carried like the other channel files although **nothing updates from it**.
  It is not speculation about a future updater: the upload is refused when the artefact's digest
  disagrees with the channel file's, and dropping the file for one platform would make the single
  artefact nobody can install by accident also the one nobody checked.
- The publish script grew a second _family_. The desktop app is versioned by `package.json` and the
  Android app by `build.gradle.kts`; the two are released independently and the row is keyed by
  (version, platform), so nothing needs them to agree.

**And the APK is built in a container**, `infra/docker/Dockerfile.android`, with the same shape as
the Windows one: a Go stage for the tunnel, a builder stage holding the toolchain, and a `scratch`
stage the wrapper exports straight into `dist/android/`. The two commands mirror the desktop's, which
is why `android:build` changed meaning:

|         | in a container          | on a machine with the tools |
| ------- | ----------------------- | --------------------------- |
| Windows | `npm run desktop:build` | `npm run desktop:package`   |
| Android | `npm run android:build` | `npm run android:package`   |

There is no NDK in that image. The VPN helper the app carries is the **plain Linux** build of
`note-tunnel` — a static Go binary needs nothing from bionic and Android's kernel is Linux — which
`scripts/tunnel.mjs` already says by mapping both Android targets onto `GOOS=linux`.

## Consequences

- **A phone gets the app from the instance it will talk to**, which is where it was going to be
  pointed anyway. Settings → Downloads shows it beside the installers, under a `Smartphone` icon.
- **Signing is now a decision somebody has to make, and the build makes it loudly.** Android upgrades
  a package in place only when the new APK carries the same key. A release build is signed by
  `packages/android/app/signing.properties`; without that file the release variant silently falls
  back to the _debug_ keystore — and a container generates one fresh on every build, so each
  artefact would refuse to install over the last and the person on the phone would have to
  uninstall, losing the offline copy on that device. So `scripts/build-android-docker.mjs` passes
  `--release` only when the signing file is there, and otherwise builds debug and says why in four
  lines. **Keep the keystore**: losing it means no installed copy can ever be upgraded again.
- **The image is large and slow**, like the Wine one: an Android SDK, a JDK and a Gradle
  distribution, fetched once and then cached in layers. Neither is in `npm run check`, for the
  reason the Windows one gives — it takes minutes and says nothing about whether the tree is
  correct.
- **`google-services.json` is a build input now.** The APK is built from the repository context, so
  an image built where that file is absent produces an app that cannot receive pushes, on an
  instance that is perfectly able to send them. The wrapper warns; nothing fails.
- **The desktop updater is untouched.** It asks for its own platform (`/api/desktop/updates/<platform>/latest.yml`),
  so a new row it will never request cannot confuse it.
