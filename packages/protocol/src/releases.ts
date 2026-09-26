import { z } from "zod";

/**
 * Desktop releases, served by the instance the app is pointed at (ADR 0101).
 *
 * The desktop app already takes its *shell* from its server (ADR 0002), so upgrading a server
 * upgrades every desktop client without anybody reinstalling. What that cannot carry is the native
 * half: a new preload method, a new `nativeContract`, a Chromium security release. Those need a new
 * installer, and until now the answer was "somebody emails you one".
 *
 * So the installer comes from the same place the shell does. An instance holds the artefacts for
 * every platform it has been given, the app asks whether there is a newer one for its own, and the
 * settings dialog lists them for a person setting up a second machine.
 */

/**
 * A build target, as electron-builder names it, because that is what the artefact is named after and
 * a second vocabulary would only have to be mapped back.
 *
 * **`android` is the exception, and is named for the platform rather than for an architecture.**
 * Nothing about it comes from electron-builder, and there is one APK: `abiFilters` puts `arm64-v8a`
 * and `x86_64` in the same file (ADR 0211), so a phone and an emulator install the same artefact and
 * a second entry would be a distinction with no file behind it.
 */
export const releasePlatforms = ["win-x64", "linux-x64", "mac-x64", "mac-arm64", "android"] as const;

export const releasePlatformSchema = z.enum(releasePlatforms);
export type ReleasePlatform = z.infer<typeof releasePlatformSchema>;

export const releasePlatformLabels: Record<ReleasePlatform, string> = {
    "win-x64": "Windows",
    "linux-x64": "Linux",
    "mac-x64": "macOS (Intel)",
    "mac-arm64": "macOS (Apple silicon)",
    android: "Android"
};

/**
 * What each platform's installer is called, and what the updater expects to find beside it.
 *
 * `channel` is electron-updater's metadata file — `latest.yml` on Windows, `latest-linux.yml`,
 * `latest-mac.yml` — which is what makes the feed a feed rather than a directory of files. It is
 * produced by electron-builder, uploaded verbatim, and served back unchanged.
 *
 * **`latest-android.yml` is ours and nothing updates from it yet.** An APK is installed by a person,
 * not by an updater, so the file is carried for one reason that is not about the future: the upload
 * is refused when the artefact's digest disagrees with the one in the channel file, and dropping it
 * for a single platform would mean the one artefact nobody can install by mistake is also the one
 * nobody checked. The shape is electron-builder's so that a phone that learns to ask can read it.
 */
export const releaseChannelFile: Record<ReleasePlatform, string> = {
    "win-x64": "latest.yml",
    "linux-x64": "latest-linux.yml",
    "mac-x64": "latest-mac.yml",
    "mac-arm64": "latest-mac.yml",
    android: "latest-android.yml"
};

export const releaseArtifactSchema = z.object({
    /** The file's own name, as electron-builder emitted it. Also the name it downloads as. */
    name: z.string(),
    size: z.number().int().nonnegative(),
    /** Base64 SHA-512, the digest electron-updater's metadata carries and checks. */
    sha512: z.string(),
    contentType: z.string()
});

export type ReleaseArtifact = z.infer<typeof releaseArtifactSchema>;

export const desktopReleaseSchema = z.object({
    id: z.uuid(),
    version: z.string(),
    platform: releasePlatformSchema,
    artifact: releaseArtifactSchema,
    /** The `nativeContract` this build offers a shell, so a mismatch can be explained rather than hit. */
    nativeContract: z.number().int().nonnegative(),
    publishedAt: z.iso.datetime(),
    /** Display name of whoever uploaded it, or null if that account is gone. */
    publishedBy: z.string().nullable(),
    notes: z.string().nullable()
});

export type DesktopRelease = z.infer<typeof desktopReleaseSchema>;

/** The newest release per platform: what the downloads section draws and the updater asks for. */
export const desktopReleaseListSchema = z.object({ releases: z.array(desktopReleaseSchema) });

export type DesktopReleaseList = z.infer<typeof desktopReleaseListSchema>;

/**
 * What the upload script sends, as form fields beside the file.
 *
 * Strings rather than a JSON body because this is a multipart upload — the artefact is a couple of
 * hundred megabytes and is streamed, so the metadata travels as fields in front of it.
 */
export const publishReleaseSchema = z.object({
    version: z.string().trim().min(1).max(64),
    platform: releasePlatformSchema,
    nativeContract: z.coerce.number().int().nonnegative(),
    /**
     * The artefact's length, sent ahead of it.
     *
     * Required rather than convenient, for the reason `BlobStorage.write` gives: without a known
     * length the S3 client falls back to a multipart upload that buffers parts in the server's
     * memory, which is the one thing streaming a 200 MB installer exists to avoid.
     */
    size: z.coerce.number().int().positive(),
    notes: z.string().max(4000).optional()
});

export type PublishReleaseRequest = z.infer<typeof publishReleaseSchema>;

/**
 * What the upload script sends before the bytes.
 *
 * The artefact and the metadata cannot travel together without multipart, and multipart for one file
 * and five fields is a parser, a dependency and a new failure surface. So this is the same shape the
 * blob upload already uses (ADR 0005): describe it, get a ticket, stream the bytes against it. The
 * channel file rides along because it is a few hundred bytes of YAML and it is what the digest is
 * checked against.
 */
export const releaseUploadRequestSchema = publishReleaseSchema.extend({
    fileName: z.string().trim().min(1).max(200),
    contentType: z.string().trim().min(1).max(200),
    channelFile: z.string().min(1).max(64_000)
});

export type ReleaseUploadRequest = z.infer<typeof releaseUploadRequestSchema>;

export const releaseUploadTicketSchema = z.object({
    /** Signed, short-lived, and carries the whole request. Presented on the PUT that follows. */
    ticket: z.string(),
    expiresAt: z.iso.datetime()
});

export type ReleaseUploadTicket = z.infer<typeof releaseUploadTicketSchema>;
