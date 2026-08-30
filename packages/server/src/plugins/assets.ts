import type { PluginManifest } from "@note/protocol";
import type { FastifyInstance } from "fastify";
import { AppError, notFound } from "../http/errors.js";
import { manifestOf } from "./registry.js";

/**
 * The asset proxy (Note.md §2.3): `GET /api/plugins/:id/assets/*` serves a plugin's frontend bundle
 * from this origin.
 *
 * **This route is deliberately unauthenticated, and that is a decision, not an oversight.** The
 * browser loads these files with `import()` and `<link rel="stylesheet">`. Neither can carry an
 * `Authorization` header, and the platform's access token lives in memory rather than in a cookie by
 * design (D15) — so there is no credential available at the moment the loader runs, and inventing a
 * cookie for it would put every API request back in reach of cross-site request forgery. The trade is
 * sound because of what is actually behind this route: a plugin's JavaScript, which is public code
 * that anyone may also fetch from the plugin's own origin. It contains no user data. Everything that
 * does — containers, documents, blobs — is behind the API and its one ACL guard, and a bundle without
 * a token can reach none of it.
 *
 * What the route must therefore be is *narrow*: it serves only paths the manifest allowlists, only
 * from the plugin's own base URL, only with a content type from a fixed list, and only up to a size
 * and time cap.
 */

/**
 * How long a sweep triggered by a stale asset suppresses the next one. A rebuild 404s every plugin at
 * once and the browser asks for all of them within a few milliseconds, so without a floor here one
 * reload would order a dozen passes over the origins to reach the same conclusion twice.
 */
export const staleAssetCooldownMs = 2_000;

/** Big enough for Monaco or Excalidraw in one file, small enough to bound memory. */
const assetMaxBytes = 32 * 1024 * 1024;
const assetTimeoutMs = 20_000;

/**
 * What a plugin bundle is allowed to be made of. Anything else — HTML above all, which is what an
 * origin serves when it means "404" — is refused rather than passed through, so this route can never
 * become a way to serve arbitrary markup from the platform's own origin.
 */
const allowedContentTypes = new Set([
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

/**
 * A content-hashed name: `-` then at least eight characters of a bundler hash before the extension.
 * Those may be cached forever, because the name changes when the bytes do.
 *
 * The alphabet is Rollup's, which is what Vite emits and therefore what every first-party plugin
 * ships — `index-CR2CvKS3.js`, base64url rather than hex. Matching only hex looked tidier and marked
 * every real plugin asset `no-cache`, which is the whole feature gone.
 *
 * The second condition is what keeps `button-component.js` out: a hash of eight base64url characters
 * effectively always contains a digit or a capital, and an ordinary kebab-case filename never does.
 * The failure it guards against is the expensive one — a year of immutable caching on a name that can
 * change underneath it.
 */
const hashedName = /-([A-Za-z0-9_-]{8,})\.[a-z0-9]+$/;
const looksLikeHash = /[0-9A-Z]/;

const immutable = "public, max-age=31536000, immutable";

export async function registerAssetProxy(app: FastifyInstance): Promise<void> {
    app.get<{ Params: { id: string; "*": string } }>(
        "/api/plugins/:id/assets/*",
        {
            // Unauthenticated by design (see the file comment), so it gets its own address-keyed
            // budget: a first page load pulls a lot of files, a scraper pulls rather more.
            config: { rateLimit: { max: app.config.PLUGIN_ASSET_RATE_LIMIT, timeWindow: "1 minute" } }
        },
        async (request, reply) => {
            const row = await app.pluginRegistry.row(request.params.id).catch(() => undefined);
            if (!row || !row.enabled) {
                // A disabled plugin serves nothing. Same 404 as an unknown one: whether a plugin is
                // installed is administrative information.
                throw notFound("No such plugin asset");
            }

            const path = `/${request.params["*"]}`;
            if (!isSafePath(path) || !isAllowlisted(manifestOf(row), path)) {
                throw notFound("No such plugin asset");
            }

            // Rooted at the plugin's own base URL and nowhere else: nothing derived from the request
            // reaches this concatenation except a path the manifest itself allowlisted.
            const resource = await app.pluginRegistry.fetchFromOrigin(`${row.url}${path}`, {
                timeoutMs: assetTimeoutMs,
                maxBytes: assetMaxBytes
            });
            if (resource.status !== 200) {
                if (resource.status === 404 && namedByManifest(manifestOf(row), path)) {
                    // **The signal, and the reason this is worth doing here.** The manifest sent the
                    // browser to this exact file and the origin does not have it, which is not a
                    // missing asset — it is proof that the registration is older than the build. The
                    // platform proxies every one of these requests, so it learns that a plugin is
                    // stale at the very moment it becomes stale, without asking anyone anything.
                    //
                    // Not awaited: this request is a 404 whatever the sweep finds, because the name
                    // it asked for contains a hash that no longer exists anywhere. What the sweep
                    // does is adopt the new manifest and announce it, and the shell reloads the
                    // plugin from the entry that replaced this one. The blip is one failed import.
                    void app.pluginRegistry
                        .syncFromOrigins("a plugin asset the manifest names is gone", staleAssetCooldownMs)
                        .catch((error: unknown) => {
                            app.log.error({ err: error }, "failed to re-read plugin manifests after a stale asset");
                        });
                }
                throw notFound("No such plugin asset");
            }
            if (!resource.contentType || !allowedContentTypes.has(resource.contentType)) {
                throw new AppError(
                    "unsupported_media_type",
                    `A plugin may not serve ${resource.contentType ?? "an untyped response"} through the asset proxy`
                );
            }

            // `nosniff` because the proxy is the last thing between plugin bytes and the browser's
            // parser: sniffing would let a mislabelled file become something else entirely.
            reply.header("content-type", resource.contentType);
            reply.header("x-content-type-options", "nosniff");
            reply.header("cache-control", isContentHashed(path) ? immutable : "no-cache");
            return reply.send(Buffer.from(resource.body));
        }
    );
}

/**
 * Whether the manifest points at this exact path, as opposed to merely permitting it.
 *
 * The distinction is what keeps the staleness check honest. `frontend.assets` allowlists by prefix —
 * `/assets/*` — so a 404 under it proves nothing: it is equally a chunk the manifest never promised
 * and somebody walking the namespace looking for one. The entry and the stylesheets are different:
 * the manifest *named* them, so the origin not having one is a contradiction between the registry and
 * the build, and there is exactly one way to resolve it.
 */
function namedByManifest(manifest: PluginManifest, path: string): boolean {
    const frontend = manifest.frontend;
    return frontend !== undefined && (frontend.entry === path || frontend.css.includes(path));
}

export function isContentHashed(path: string): boolean {
    const match = hashedName.exec(path);
    return match !== null && looksLikeHash.test(match[1]!);
}

/**
 * Defence in depth. `pluginManifestSchema` already rejects traversal and protocol-relative paths, but
 * the manifest came off the network and the request path did not come from the manifest at all — so
 * the check that matters is this one, on the string that is about to be concatenated onto a URL.
 */
function isSafePath(path: string): boolean {
    // Checked before and after decoding. `%2e%2e` survives the literal check, and whether it is still
    // encoded when it reaches the plugin's origin depends on that origin's server, not on ours — so
    // the traversal is refused here rather than trusted to be harmless there.
    let decoded: string;
    try {
        decoded = decodeURIComponent(path);
    } catch {
        // A malformed escape is not a path we are willing to forward.
        return false;
    }
    if (decoded !== path && !isSafePath(decoded)) {
        return false;
    }
    return (
        path.startsWith("/") &&
        !path.startsWith("//") &&
        !path.includes("..") &&
        !path.includes("\\") &&
        !path.includes("\0") &&
        // A path that parses as its own URL would escape the plugin's base entirely.
        !/^\/[a-z][a-z0-9+.-]*:/i.test(path)
    );
}

/**
 * Only what the manifest declares. `frontend.assets` entries may end in `*`, which matches by prefix
 * — that is how a plugin allowlists its whole build output directory without listing every hash.
 */
function isAllowlisted(manifest: PluginManifest, path: string): boolean {
    const frontend = manifest.frontend;
    if (!frontend) {
        return false;
    }
    if (frontend.entry === path || frontend.css.includes(path)) {
        return true;
    }
    return frontend.assets.some((pattern) =>
        pattern.endsWith("*") ? path.startsWith(pattern.slice(0, -1)) : pattern === path
    );
}
