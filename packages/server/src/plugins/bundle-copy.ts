import { isContentHashed, type PluginManifest } from "@note/protocol";
import type { Readable } from "node:stream";
import type { BlobStorage } from "../blobs/storage.js";
import type { Logger } from "../logger.js";
import type { FetchedResource, FetchLimits } from "./http.js";

/**
 * The platform's own copy of every installed plugin's bundle, in object storage (ADR 0233).
 *
 * The asset proxy used to fetch each file from the plugin's origin on every request, so a plugin's
 * screens were exactly as available as whatever served its bundle. That was tolerable while one
 * static nginx served them all; it is not once a plugin serves its own bundle from its backend, which
 * runs one replica with `Recreate` and is down for the length of every upgrade. With the copy, the
 * origin has to be up when a build is **adopted** — it is, because adopting means its manifest was
 * just read from it — and at no other time.
 *
 * Filled before a build is adopted, so by the time the registry names a file the copy has it; kept one
 * generation back, so a browser that loaded the previous entry can still import its lazy chunks; and
 * checked once per process per version, so an installation that predates the copy is filled on the
 * first sweep after the upgrade that introduced it. Every failure here falls back to the origin — the
 * copy can make a plugin more available and never less.
 */

/** The part of {@link BlobStorage} the copy uses, so a test can hand it a map. */
export type BundleStore = Pick<BlobStorage, "head" | "read" | "put" | "delete" | "list">;

/** Where the copy reads a file from when it fills: the registry's one door to a plugin's origin. */
export interface BundleSource {
    fetchFromOrigin(url: string, limits: FetchLimits): Promise<FetchedResource>;
}

/** A file served from the copy. */
export interface CopiedAsset {
    body: Readable;
    contentType: string;
    contentLength?: number;
}

/** Big enough for Monaco or Excalidraw in one file, small enough to bound memory. */
export const assetLimits: FetchLimits = { timeoutMs: 20_000, maxBytes: 32 * 1024 * 1024 };

/**
 * What a plugin bundle is allowed to be made of. Anything else — HTML above all, which is what an
 * origin serves when it means "404" — is refused rather than passed through, so neither the proxy nor
 * the copy can become a way to serve arbitrary markup from the platform's own origin.
 */
export const allowedAssetTypes: ReadonlySet<string> = new Set([
    "application/javascript",
    "text/javascript",
    "application/json",
    "application/wasm",
    "text/css",
    "image/svg+xml",
    "image/png",
    "image/jpeg",
    "image/webp",
    "font/woff2",
    "application/font-woff2"
]);

/** How many files one fill fetches at once. An origin is one small process; a bundle is ~120 files. */
const fillConcurrency = 8;

/** Every path a manifest says its bundle is made of: the entry, the stylesheets, the declared files. */
function bundlePaths(manifest: PluginManifest): string[] {
    const frontend = manifest.frontend;
    if (!frontend?.entry) {
        return [];
    }
    return [...new Set([frontend.entry, ...frontend.css, ...(frontend.files ?? [])])];
}

/** Object key of one file. Paths are already checked (manifest schema, proxy) and start with `/`. */
function keyOf(pluginId: string, path: string): string {
    return `${prefixOf(pluginId)}${path.slice(1)}`;
}

function prefixOf(pluginId: string): string {
    return `plugin-assets/${pluginId}/`;
}

/** The copy itself. One per process; every method is safe to call concurrently and none throws. */
export class PluginBundleCopy {
    /** `plugin id → version` this process has seen complete, so a sweep checks each build once. */
    private readonly verified = new Map<string, string>();
    /** `plugin id → version` whose last fill failed, so a store that is down warns once, not per tick. */
    private readonly failing = new Map<string, string>();

    constructor(
        private readonly store: BundleStore,
        private readonly source: BundleSource,
        private readonly log: Logger
    ) {}

    /**
     * Makes sure the copy holds every file of this build, fetching what it lacks from `baseUrl`.
     *
     * Content-hashed files already in the store are skipped (a name is its content); the handful of
     * unhashed ones — vendor fonts — are fetched again, because the same name may now be other bytes.
     * Never throws: a failure is logged and retried on the next sweep, and the proxy falls back to the
     * origin meanwhile.
     */
    async keep(pluginId: string, baseUrl: string, manifest: PluginManifest, version: string): Promise<void> {
        if (this.verified.get(pluginId) === version) {
            return;
        }
        try {
            await this.fill(pluginId, baseUrl, bundlePaths(manifest));
            this.verified.set(pluginId, version);
            this.failing.delete(pluginId);
        } catch (error) {
            const repeated = this.failing.get(pluginId) === version;
            this.failing.set(pluginId, version);
            this.log[repeated ? "debug" : "warn"](
                { err: error, pluginId, version },
                "could not copy a plugin bundle; its files are served from the origin until it can be"
            );
        }
    }

    /** A file from the copy, or undefined when the copy does not have it (or cannot say). */
    async open(pluginId: string, path: string): Promise<CopiedAsset | undefined> {
        try {
            const object = await this.store.read(keyOf(pluginId, path));
            const contentType = object.contentType ?? "";
            if (!allowedAssetTypes.has(contentType)) {
                object.body.destroy();
                return undefined;
            }
            return {
                body: object.body,
                contentType,
                ...(object.contentLength !== undefined && { contentLength: object.contentLength })
            };
        } catch (error) {
            const name = (error as { name?: string }).name;
            if (name !== "NoSuchKey" && name !== "NotFound") {
                this.log.warn({ err: error, pluginId, path }, "could not read a plugin asset from the copy");
            }
            return undefined;
        }
    }

    /**
     * Deletes every file of this plugin that none of `keep` names — the generation before the one just
     * adopted, and anything older. An empty list removes the plugin's copy entirely.
     */
    async prune(pluginId: string, keep: readonly PluginManifest[]): Promise<void> {
        const wanted = new Set(keep.flatMap((manifest) => bundlePaths(manifest).map((path) => keyOf(pluginId, path))));
        try {
            const stale = (await this.store.list(prefixOf(pluginId))).filter((key) => !wanted.has(key));
            for (const key of stale) {
                await this.store.delete(key);
            }
        } catch (error) {
            this.log.warn({ err: error, pluginId }, "could not prune a plugin's bundle copy");
        }
        if (keep.length === 0) {
            this.verified.delete(pluginId);
        }
    }

    /** Fetches and stores every path the copy lacks, a few at a time. Throws on the first failure. */
    private async fill(pluginId: string, baseUrl: string, paths: readonly string[]): Promise<void> {
        const queue = [...paths];
        const worker = async (): Promise<void> => {
            for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
                await this.copyOne(pluginId, baseUrl, path);
            }
        };
        await Promise.all(Array.from({ length: Math.min(fillConcurrency, queue.length) }, worker));
    }

    private async copyOne(pluginId: string, baseUrl: string, path: string): Promise<void> {
        const key = keyOf(pluginId, path);
        if (isContentHashed(path) && (await this.store.head(key))) {
            return;
        }
        const resource = await this.source.fetchFromOrigin(`${baseUrl}${path}`, assetLimits);
        if (resource.status !== 200) {
            throw new Error(`${baseUrl}${path} answered ${resource.status}`);
        }
        if (!resource.contentType || !allowedAssetTypes.has(resource.contentType)) {
            throw new Error(`${baseUrl}${path} is ${resource.contentType ?? "untyped"}, not a bundle file`);
        }
        await this.store.put(key, resource.body, resource.contentType);
    }
}
