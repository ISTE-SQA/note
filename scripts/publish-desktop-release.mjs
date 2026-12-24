import { createHash } from "node:crypto";
import { createReadStream, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { releasePlatforms } from "@note/protocol";

/**
 * Uploads a built desktop release to an instance (ADR 0101).
 *
 * The half of the flow that runs on somebody's laptop: `npm run desktop:build` (or
 * `desktop:package`) makes the artefacts, and this sends them to whichever instance is named, with a
 * personal access token carrying `releases:write` (ADR 0100).
 *
 * **The channel file is computed here, from the bytes being uploaded.** electron-updater reads a
 * `latest*.yml` naming an artefact and carrying its SHA-512, and that file *is* the update feed.
 * electron-builder can write one, but only under a publish policy that also wants to upload
 * somewhere — `--publish never` emits the installer and no metadata — and depending on that
 * behaviour to produce our feed means a build flag silently deciding whether updates work.
 *
 * Deriving it from the artefact is both simpler and stricter: the digest describes the exact bytes
 * that go up, rather than bytes that were in the same directory. The server hashes the stream as it
 * receives it and refuses the upload if the two disagree, so a file corrupted in transit is caught
 * here instead of by a user mid-upgrade.
 *
 *   node scripts/publish-desktop-release.mjs \
 *     --endpoint https://note.example \
 *     --dir dist/desktop \
 *     --token note_pat_...        (or NOTE_TOKEN in the environment)
 */

function usage(message) {
    if (message) {
        console.error(`${message}\n`);
    }
    console.error(
        [
            "Usage: node scripts/publish-desktop-release.mjs --endpoint <url> [--dir <path>] [options]",
            "",
            "  --endpoint <url>     the instance to publish to",
            "  --dir <path>         where a build put its artefacts; repeatable.",
            "                       Default: dist/desktop and dist/android, whichever exist",
            "  --token <secret>     a personal access token with releases:write (default: $NOTE_TOKEN)",
            "  --platform <name>    only this one; repeatable. Default: every one found in --dir",
            "  --notes <text>       release notes, shown in the settings download section",
            "  --dry-run            say what would be uploaded and stop"
        ].join("\n")
    );
    process.exit(message ? 1 : 0);
}

function parseArgs(argv) {
    const options = { dirs: [], platforms: [], dryRun: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const next = () => argv[++i] ?? usage(`${arg} needs a value`);
        switch (arg) {
            case "--endpoint":
                options.endpoint = next();
                break;
            case "--dir":
                options.dirs.push(next());
                break;
            case "--token":
                options.token = next();
                break;
            case "--platform":
                options.platforms.push(next());
                break;
            case "--notes":
                options.notes = next();
                break;
            case "--dry-run":
                options.dryRun = true;
                break;
            case "-h":
            case "--help":
                usage();
                break;
            default:
                usage(`Unrecognised argument ${arg}`);
        }
    }
    return options;
}

/**
 * Which artefact is the one an updater should be pointed at.
 *
 * Windows builds two `.exe`s — the NSIS installer and a portable copy — and only the installer can be
 * updated into. macOS is the `.zip`, which is the one electron-updater knows how to unpack over a
 * running bundle — and there is one per architecture, side by side when both were built. The Intel one
 * is whatever does not say `arm64`, which is how electron-updater tells them apart too.
 */
const updatable = {
    "win-x64": (names) => names.find((name) => /setup.*\.exe$/i.test(name)) ?? names.find((n) => /\.exe$/i.test(n)),
    "linux-x64": (names) => names.find((name) => /\.appimage$/i.test(name)),
    "mac-x64": (names) => names.find((name) => /\.zip$/i.test(name) && !/arm64/i.test(name)),
    "mac-arm64": (names) => names.find((name) => /arm64.*\.zip$/i.test(name)),
    // Nothing updates into an APK — a person installs it — so "updatable" is a misnomer for this one
    // row and the answer is simply the artefact. `dist/android` holds a `note.apk` beside the
    // versioned copy; the narrowing in `found` is what keeps the nameless one out of a release.
    android: (names) => names.find((name) => /\.apk$/i.test(name))
};

/**
 * The two things this publishes, and where each one's truth is kept.
 *
 * A version and a contract are read from the source that decides them rather than restated here — a
 * number typed twice is a number that disagrees with itself eventually — and the two halves keep
 * their own: the desktop app is versioned in its `package.json` by `npm version`, and the Android
 * app in `build.gradle.kts`, which is the file Gradle reads and the only one a phone ever sees.
 *
 * They are released independently and their versions are unrelated. The row in the database is keyed
 * by (version, platform), so nothing anywhere needs them to agree.
 */
const families = [
    {
        name: "desktop",
        platforms: ["win-x64", "linux-x64", "mac-x64", "mac-arm64"],
        dir: "dist/desktop",
        build: "npm run desktop:build",
        version: (root) => JSON.parse(readFileSync(join(root, "packages", "desktop", "package.json"), "utf8")).version,
        // The contract the *installer* offers a shell.
        contract: (root) =>
            read(join(root, "packages", "desktop", "src", "shell-source.ts"), /export const nativeContract = (\d+)/)
    },
    {
        name: "android",
        platforms: ["android"],
        dir: "dist/android",
        build: "npm run android:build",
        version: (root) =>
            read(join(root, "packages", "android", "app", "build.gradle.kts"), /versionName = "([^"]+)"/),
        // The APK's half of the same handshake: `bridge.js` is what injects `window.note` into the
        // WebView, so the number it announces is the contract that build offers a shell.
        contract: (root) =>
            read(join(root, "packages", "android", "app", "src", "main", "assets", "bridge.js"), /contract:\s*(\d+)/)
    }
];

/** One capture out of a file, or a failure that names the file rather than a later confusing one. */
function read(path, pattern) {
    const match = pattern.exec(readFileSync(path, "utf8"));
    if (!match) {
        throw new Error(`Could not read ${pattern} from ${path}`);
    }
    return match[1];
}

function digest(path) {
    const hash = createHash("sha512");
    hash.update(readFileSync(path));
    return hash.digest("base64");
}

/**
 * electron-updater's channel file, written the way electron-builder writes it.
 *
 * Five keys and one list. `files` is what current electron-updater reads; `path` and the top-level
 * `sha512` are the older shape it still falls back to, and both are emitted for the same reason
 * electron-builder emits both — an app updating *from* an old version reads the feed with its own old
 * parser.
 */
function channelFileFor(fileName, size, sha512, version) {
    return [
        `version: ${version}`,
        "files:",
        `  - url: ${fileName}`,
        `    sha512: ${sha512}`,
        `    size: ${size}`,
        `path: ${fileName}`,
        `sha512: ${sha512}`,
        `releaseDate: '${new Date().toISOString()}'`,
        ""
    ].join("\n");
}

const contentTypes = {
    ".exe": "application/vnd.microsoft.portable-executable",
    ".appimage": "application/x-executable",
    ".deb": "application/vnd.debian.binary-package",
    ".rpm": "application/x-rpm",
    ".zip": "application/zip",
    ".dmg": "application/x-apple-diskimage",
    ".apk": "application/vnd.android.package-archive"
};

function contentTypeOf(name) {
    const dot = name.lastIndexOf(".");
    return contentTypes[name.slice(dot).toLowerCase()] ?? "application/octet-stream";
}

/**
 * Which platforms this directory actually holds, decided by the artefacts in it.
 *
 * **Narrowed to the version being published first**, because a build directory accumulates: after
 * building 0.1.2 into a directory that still held 0.1.1, `find` returned `Note Setup 0.1.1.exe` —
 * the first `.exe` readdir happened to hand back — and it would have been uploaded under 0.1.2's
 * number, its own digest, and a channel file telling every installation to update to it. There is no
 * delete route (ADR 0101), so that is not a mistake anyone can take back.
 *
 * The fallback is deliberate rather than an oversight: a directory whose artefacts do not carry the
 * version in their names is a legitimate shape, and refusing to publish from one would be a new rule
 * about file naming. It says so out loud instead.
 */
function found(dir, wanted, family, version) {
    const all = readdirSync(dir);
    const versioned = all.filter((name) => name.includes(version));
    if (versioned.length === 0 && all.length > 0) {
        console.warn(`Nothing in ${dir} names ${version}; publishing whatever is there.`);
    }
    const names = versioned.length > 0 ? versioned : all;
    const out = [];
    for (const platform of family.platforms) {
        if (wanted.length > 0 && !wanted.includes(platform)) {
            continue;
        }
        const artifact = updatable[platform](names);
        if (!artifact) {
            if (wanted.includes(platform)) {
                console.error(`Nothing to publish for ${platform} in ${dir}. Run \`${family.build}\` first.`);
                process.exit(1);
            }
            continue;
        }
        out.push({ platform, artifact, dir, version, contract: family.contract });
    }
    return out;
}

async function publish(options, entry) {
    const { version } = entry;
    const artifact = join(entry.dir, entry.artifact);
    const { size } = statSync(artifact);
    const sha512 = digest(artifact);
    const body = {
        version,
        platform: entry.platform,
        nativeContract: entry.nativeContract,
        size,
        fileName: basename(artifact),
        contentType: contentTypeOf(artifact),
        channelFile: channelFileFor(basename(artifact), size, sha512, version),
        ...(options.notes && { notes: options.notes })
    };

    const megabytes = (size / 1_048_576).toFixed(1);
    console.log(`${entry.platform}: ${body.fileName}  ${version}  ${megabytes} MB`);
    if (options.dryRun) {
        return;
    }

    const headers = { authorization: `Bearer ${options.token}` };
    const ticketResponse = await fetch(new URL("/api/desktop/releases", options.endpoint), {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body)
    });
    if (!ticketResponse.ok) {
        throw new Error(`asking to upload failed: ${ticketResponse.status} ${await ticketResponse.text()}`);
    }
    const { ticket } = await ticketResponse.json();

    const url = new URL("/api/desktop/releases/artifact", options.endpoint);
    url.searchParams.set("ticket", ticket);
    const upload = await fetch(url, {
        method: "PUT",
        headers: { ...headers, "content-type": body.contentType, "content-length": String(size) },
        body: createReadStream(artifact),
        // Required by undici whenever the body is a stream: the request is not finished before the
        // response starts. The same flag the desktop app's own proxy needs, for the same reason.
        duplex: "half"
    });
    if (!upload.ok) {
        throw new Error(`uploading failed: ${upload.status} ${await upload.text()}`);
    }
    const release = await upload.json();
    console.log(`  published ${release.version} for ${release.platform}`);
}

const options = parseArgs(process.argv.slice(2));
options.token ??= process.env.NOTE_TOKEN;
if (!options.endpoint) {
    usage("--endpoint is required");
}
if (!options.token && !options.dryRun) {
    usage("A token is required: --token, or NOTE_TOKEN in the environment");
}
for (const platform of options.platforms) {
    if (!releasePlatforms.includes(platform)) {
        usage(`Unknown platform ${platform}. One of: ${releasePlatforms.join(", ")}`);
    }
}

/**
 * Every directory that was asked for, or both of the ones the builds write to.
 *
 * A default that names two directories rather than one is what makes `--platform android` work
 * without also having to remember where the APK landed — and a directory that does not exist is a
 * build that was not run, which is only an error when its platform was asked for by name.
 */
const asked = options.dirs.length > 0;
const searched = [];
for (const family of families) {
    for (const candidate of asked ? options.dirs : [family.dir]) {
        const dir = resolve(candidate);
        if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
            continue;
        }
        const version = family.version(resolve("."));
        for (const entry of found(dir, options.platforms, family, version)) {
            // The contract is read only once a build of that family is actually being published, so
            // publishing an APK from a checkout is not held up by the desktop source, or the reverse.
            searched.push({ ...entry, nativeContract: Number(entry.contract(resolve("."))) });
        }
    }
}

// One artefact per platform, whichever directory it came from: two directories holding a Windows
// installer each would otherwise upload both under one version, and the second would win silently.
const entries = [];
for (const entry of searched) {
    const already = entries.find((other) => other.platform === entry.platform);
    if (already) {
        usage(
            `Two artefacts for ${entry.platform}: ${join(already.dir, already.artifact)} and ` +
                `${join(entry.dir, entry.artifact)}. Publish them one --dir at a time.`
        );
    }
    entries.push(entry);
}

if (entries.length === 0) {
    const where = asked ? options.dirs.join(", ") : families.map((family) => family.dir).join(", ");
    usage(`Nothing to publish in ${where}. Run \`${families.map((family) => family.build).join("` or `")}\` first.`);
}

for (const entry of entries) {
    await publish(options, entry);
}
console.log(options.dryRun ? "\nDry run: nothing was uploaded." : "\nDone.");
