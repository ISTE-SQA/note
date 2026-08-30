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
            "Usage: node scripts/publish-desktop-release.mjs --endpoint <url> --dir <path> [options]",
            "",
            "  --endpoint <url>     the instance to publish to",
            "  --dir <path>         where the build put its artefacts (default: dist/desktop)",
            "  --token <secret>     a personal access token with releases:write (default: $NOTE_TOKEN)",
            "  --platform <name>    only this one; repeatable. Default: every one found in --dir",
            "  --notes <text>       release notes, shown in the settings download section",
            "  --dry-run            say what would be uploaded and stop"
        ].join("\n")
    );
    process.exit(message ? 1 : 0);
}

function parseArgs(argv) {
    const options = { dir: "dist/desktop", platforms: [], dryRun: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const next = () => argv[++i] ?? usage(`${arg} needs a value`);
        switch (arg) {
            case "--endpoint":
                options.endpoint = next();
                break;
            case "--dir":
                options.dir = next();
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
 * updated into. macOS builds a `.dmg` to hand to a person and a `.zip` for the updater, which is the
 * one electron-updater knows how to unpack over a running bundle.
 */
const updatable = {
    "win-x64": (names) => names.find((name) => /setup.*\.exe$/i.test(name)) ?? names.find((n) => /\.exe$/i.test(n)),
    "linux-x64": (names) => names.find((name) => /\.appimage$/i.test(name)),
    "mac-x64": (names) => names.find((name) => /\.zip$/i.test(name)),
    "mac-arm64": (names) => names.find((name) => /\.zip$/i.test(name))
};

/** The version, taken from the package rather than from a filename that merely contains it. */
function versionOf(root) {
    return JSON.parse(readFileSync(join(root, "packages", "desktop", "package.json"), "utf8")).version;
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
    ".dmg": "application/x-apple-diskimage"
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
function found(dir, wanted, version) {
    const all = readdirSync(dir);
    const versioned = all.filter((name) => name.includes(version));
    if (versioned.length === 0 && all.length > 0) {
        console.warn(`Nothing in ${dir} names ${version}; publishing whatever is there.`);
    }
    const names = versioned.length > 0 ? versioned : all;
    const platforms = wanted.length > 0 ? wanted : releasePlatforms;
    const out = [];
    for (const platform of platforms) {
        if (!releasePlatforms.includes(platform)) {
            usage(`Unknown platform ${platform}. One of: ${releasePlatforms.join(", ")}`);
        }
        const artifact = updatable[platform](names);
        if (!artifact) {
            if (wanted.length > 0) {
                console.error(`Nothing updatable for ${platform} in ${dir}.`);
                process.exit(1);
            }
            continue;
        }
        out.push({ platform, artifact });
    }
    return out;
}

async function publish(options, entry, nativeContract, version) {
    const dir = resolve(options.dir);
    const artifact = join(dir, entry.artifact);
    const { size } = statSync(artifact);
    const sha512 = digest(artifact);
    const body = {
        version,
        platform: entry.platform,
        nativeContract,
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

const dir = resolve(options.dir);
try {
    statSync(dir);
} catch {
    usage(`No such directory: ${dir}. Run \`npm run desktop:build\` or \`npm run desktop:package\` first.`);
}

// The contract the *installer* offers a shell, read from the source of truth rather than restated
// here — a number typed twice is a number that disagrees with itself eventually.
const contractSource = readFileSync(resolve("packages/desktop/src/shell-source.ts"), "utf8");
const contractMatch = /export const nativeContract = (\d+)/.exec(contractSource);
if (!contractMatch) {
    throw new Error("Could not read nativeContract from packages/desktop/src/shell-source.ts");
}
const nativeContract = Number(contractMatch[1]);

const version = versionOf(resolve("."));
const entries = found(dir, options.platforms, version);
if (entries.length === 0) {
    usage(`Nothing to publish in ${dir}: no installer for any platform.`);
}

for (const entry of entries) {
    await publish(options, entry, nativeContract, version);
}
console.log(options.dryRun ? "\nDry run: nothing was uploaded." : "\nDone.");
