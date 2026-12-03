import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

/**
 * Builds the APK in a container, so a machine with only Docker can produce one (ADR 0101).
 *
 * The same arrangement `scripts/build-desktop.mjs` has for the Windows installer, and for the same
 * reason: the toolchain — an Android SDK, a JDK, Gradle, `patchelf` — is several gigabytes of things
 * a workstation should not have to hold, and the machine this repository is worked on may not even
 * run `npm` (CLAUDE.md §5). `npm run android:package` is the other path, on a devbox that has the
 * tools; both end in the same `dist/android/`.
 *
 * It is **not** part of `npm run check`. It takes a long time and says nothing about whether the
 * tree is correct, which is what the gate is for.
 *
 * ### Signing, which is the one decision this makes for you
 *
 * Android upgrades a package in place only when the new APK carries the **same signing key**. A
 * release build is signed by `packages/android/app/signing.properties`; with no such file the
 * release variant falls back to the debug keystore, and in a container that keystore is generated
 * fresh on every build — so every artefact would refuse to install over the one before it, and the
 * person on the phone would have to uninstall and lose the offline copy to take an update.
 *
 * So: the signing file present means a signed release build, and its absence means a debug build
 * that says what it is. It does not quietly produce a release-looking APK nobody can upgrade.
 *
 *     keytool -genkeypair -v -keystore packages/android/app/note.jks -alias note \
 *         -keyalg RSA -keysize 4096 -validity 10000
 *
 * and beside it, `packages/android/app/signing.properties` (both gitignored):
 *
 *     storeFile=note.jks
 *     storePassword=…
 *     keyAlias=note
 *     keyPassword=…
 *
 * **Keep that keystore.** Losing it means no installed copy of the app can ever be upgraded again.
 *
 * Check the key the artefact actually carries before uploading it, which `keytool` cannot do for a
 * v2-only signature:
 *
 *     node scripts/apk-signing-cert.mjs dist/android/note-<version>-release.apk --expect <sha256>
 */
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const out = resolve(root, "dist", "android");

const args = process.argv.slice(2);
const app = join(root, "packages", "android", "app");
const signing = join(app, "signing.properties");

/**
 * **Where the key lives: `infra/signing/`**, as `android-signing.jks` and `android-signing.properties`,
 * gitignored and kept out of every build context. Lose it and no installed copy of the app can ever
 * be upgraded again, so back that directory up. A copy is staged into `packages/android/app/` for this
 * one build, where Gradle looks for it, and removed afterwards. A `signing.properties` already in
 * `app/` (the devbox's arrangement) is used as it is.
 *
 * Until 2026-12-02 the key lived in `infra/tofu/`, beside the OpenTofu state, and that directory left
 * the repository. A key still there is not used: this refuses to build rather than quietly building
 * the debug variant.
 */
const kept = join(root, "infra", "signing");
const old = join(root, "infra", "tofu", "android-signing.properties");
if (!existsSync(signing) && !existsSync(join(kept, "android-signing.properties")) && existsSync(old)) {
    console.error(
        "The signing key is in infra/tofu/; move android-signing.jks and android-signing.properties to infra/signing/."
    );
    process.exit(1);
}
const staged = !existsSync(signing) && existsSync(join(kept, "android-signing.properties"));
if (staged) {
    copyFileSync(join(kept, "android-signing.properties"), signing);
    copyFileSync(join(kept, "android-signing.jks"), join(app, "note.jks"));
}
const unstage = () => {
    if (staged) {
        rmSync(signing, { force: true });
        rmSync(join(app, "note.jks"), { force: true });
    }
};
process.on("exit", unstage);
const release = existsSync(signing);

if (args.includes("--help") || args.includes("-h")) {
    console.log("Usage: npm run android:build");
    console.log("Builds the release variant when packages/android/app/signing.properties is there,");
    console.log("and the debug variant otherwise.");
    process.exit(0);
}

// google-services.json is not required — the app builds and runs without it and says pushes are
// unavailable (ADR 0211) — but an APK published to an instance that sends pushes and cannot receive
// them is a bug report waiting to happen, so it is worth one line here.
if (!existsSync(join(root, "packages", "android", "app", "google-services.json"))) {
    console.warn("No packages/android/app/google-services.json: this APK will not receive push notifications.\n");
}

if (release) {
    console.log("Signing with packages/android/app/signing.properties.\n");
} else {
    console.warn(
        [
            "No packages/android/app/signing.properties: building the debug variant.",
            "",
            "A debug APK is installable and is fine for trying the app out. It is not fine to publish:",
            "the container generates a debug key per build, so the next one will refuse to install over",
            "it and whoever has it will have to uninstall first — losing the offline copy on that phone.",
            "The docblock at the top of this file has the two commands that fix it.",
            ""
        ].join("\n")
    );
}

mkdirSync(out, { recursive: true });

const result = spawnSync(
    "docker",
    [
        "build",
        "-f",
        "infra/docker/Dockerfile.android",
        "--target",
        "artifacts",
        // Empty is meaningful and is passed as such, the way the Windows build passes its address:
        // the Dockerfile's own ARG default is empty, and empty means the debug variant.
        "--build-arg",
        `NOTE_ANDROID_RELEASE=${release ? "1" : ""}`,
        "--output",
        `type=local,dest=${out}`,
        "."
    ],
    { cwd: root, stdio: "inherit" }
);
if (result.status !== 0) {
    process.exit(result.status ?? 1);
}

const built = release ? "as a signed release" : "as debug — do not publish it";
console.log(`\nThe APK is in ${join("dist", "android")}, built ${built}.`);
