#!/usr/bin/env node
/**
 * Builds the Android app (ADR 0211) and puts it where it can be found: **`../note.apk`, beside the
 * checkout** (`NOTE_APK_OUT` to put it elsewhere), and `dist/android/`, where the same file is kept
 * under its version as well.
 *
 *   npm run android:package              # debug APK, both ABIs (a phone and an x86_64 emulator)
 *   npm run android:package -- --release # release APK, signed by packages/android/app/signing.properties
 *   npm run android:package -- --skip-build   # reuse the dist the last `npm run build` made
 *
 * **This is the build for a machine that has the tools.** `npm run android:build` is the same thing
 * in a container (ADR 0101), which is what a workstation with only Docker runs — and what runs this
 * script, inside the image, once the workspace is built.
 *
 * Needs the Android SDK (`ANDROID_HOME`, or ~/android-sdk), a JDK 17+, patchelf, and the tunnel's
 * Android builds (`node packages/desktop/scripts/tunnel.mjs android-arm64 android-x64`, which this runs
 * when they are missing). See packages/android/README.md.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const android = join(repo, "packages", "android");
const release = process.argv.includes("--release");

function run(command, args, options = {}) {
    console.log(`> ${command} ${args.join(" ")}`);
    const result = spawnSync(command, args, { stdio: "inherit", cwd: repo, ...options });
    if (result.status !== 0) {
        process.exit(result.status ?? 1);
    }
}

const sdk = process.env.ANDROID_HOME ?? join(homedir(), "android-sdk");
if (!existsSync(sdk)) {
    console.error(`No Android SDK at ${sdk}. Set ANDROID_HOME. See packages/android/README.md.`);
    process.exit(1);
}

if (!process.argv.includes("--skip-build")) {
    // The desktop package's dist is the app's JavaScript, and the client's is its shell.
    run("npx", ["tsc", "-b", "packages/desktop"]);
    run("npm", ["run", "-w", "@note/client", "build"]);
}
const tunnels = ["android-arm64", "android-x64"].filter(
    (target) => !existsSync(join(repo, "packages", "desktop", "tunnel", "bin", target, "note-tunnel"))
);
if (tunnels.length > 0) {
    run("node", ["packages/desktop/scripts/tunnel.mjs", ...tunnels]);
}
run("node", ["packages/android/scripts/prepare.mjs"]);
run(join(android, "gradlew"), [release ? "assembleRelease" : "assembleDebug", "--no-daemon", "-q"], {
    cwd: android,
    env: { ...process.env, ANDROID_HOME: sdk }
});

const variant = release ? "release" : "debug";
const built = join(android, "app", "build", "outputs", "apk", variant, `app-${variant}.apk`);
const gradle = readFileSync(join(android, "app", "build.gradle.kts"), "utf8");
const version = /versionName = "([^"]+)"/.exec(gradle)?.[1] ?? "0.0.0";
const out = join(repo, "dist", "android");
mkdirSync(out, { recursive: true });
const named = join(out, `note-${version}-${variant}.apk`);
copyFileSync(built, named);
copyFileSync(built, join(out, "note.apk"));
// And the one place somebody installing it looks: beside the checkout, or wherever NOTE_APK_OUT says.
const wellKnown = process.env.NOTE_APK_OUT ?? join(dirname(repo), "note.apk");
copyFileSync(built, wellKnown);
console.log(`\n${wellKnown}\n${named}`);
