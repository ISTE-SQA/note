// The service-worker globals, declared for eslint: this file is the one place in the repo that runs
// in a worker scope rather than in the document, and the root config has no environment for it.
/* global self, caches, clients, fetch, Response, URL */

/**
 * Note's service worker (Note.md D7, PLAN Milestone 2.6).
 *
 * It exists for one reason: plugin bundles are large — Hylimo, Excalidraw and Monaco are the real
 * targets — and must not come off the wire twice. The asset proxy already marks content-hashed
 * plugin assets `immutable`, so the HTTP cache does most of the work while it lasts; this worker is
 * what survives a cache eviction, a reload and, eventually, being offline.
 *
 * **It is a plain file in `public/`, not a Vite entry.** A service worker's scope is the directory it
 * is served from, so it has to sit at `/sw.js`, and it has to exist at the same URL in development
 * (where the e2e suite runs and Vite serves `public/` verbatim) and in a static production build.
 * Vite has no first-class service-worker output, and the workarounds — `new URL(..., import.meta.url)`
 * or a second Rollup input — either break in `vite dev` or move the file under `/assets/`, which
 * silently narrows the scope. The cost of writing it by hand is that it must be plain ES2022 with no
 * imports; the parts that need the app's knowledge (its build version, and whether this is a
 * production build) are passed in the registration URL instead — see `src/lib/service-worker.ts`.
 *
 * ### What is cached, and what is deliberately not
 *
 * - **`/api/plugins/:id/assets/*` — cache-first, in its own cache.** Only when the proxy said
 *   `immutable`, which it only says for a content-hashed name: caching a mutable path forever would
 *   pin a plugin to a version nobody can move it off.
 * - **No other `/api/` path, ever.** Everything else behind the API is user data guarded by one ACL,
 *   and a cache is precisely where user data must not silently land — it outlives the session, it is
 *   readable by the next person to use the browser profile, and no permission change can reach it.
 * - **The app shell — production builds only.** In development Vite serves modules that change on
 *   every keystroke; precaching them makes HMR lie about what is on screen. In production the shell
 *   cache is keyed by the build version, so a deploy fills a new cache and the activate handler drops
 *   the old one.
 *
 * ### Lifecycle: `skipWaiting` + `clients.claim`, plus network-first navigation
 *
 * The new worker takes over immediately rather than waiting for every tab to close, and it claims the
 * pages that are already open. This is safe here because the worker owns no state a half-upgraded
 * page could corrupt: plugin assets are content-addressed, and the shell is re-fetched on navigation.
 * Navigations go to the network first and fall back to the precached shell only when the network
 * fails, so a deploy is picked up by the next reload and a user cannot be stranded on a stale shell
 * — which an "update available, click here" prompt could not promise without shell UI that belongs to
 * Milestone 5. The one accepted rough edge: a tab that was open across a deploy may ask for a lazy
 * chunk whose hash no longer exists in either cache. It then goes to the network and gets whatever
 * the static host has, exactly as it would with no worker installed.
 */

const params = new URL(self.location.href).searchParams;
const production = params.get("mode") === "production";
const build = params.get("build") ?? "dev";

/** Keyed by build: a deploy precaches into a new cache and `activate` deletes the previous ones. */
const shellCacheName = `note-shell-${build}`;
/** Stable, and dropped wholesale when the plugin registry version moves. */
const pluginCacheName = "note-plugin-assets";
/** The worker's own bookkeeping, kept out of the plugin cache so deleting that stays a clean sweep. */
const stateCacheName = "note-sw-state";
const registryVersionKey = "/__note-sw__/plugin-registry-version";

/**
 * The shell's fixed entry points. Everything else the app needs is content-hashed under `/assets/`
 * and is cached on first use, which avoids maintaining a build-time manifest for a bundle whose file
 * names this file cannot know.
 */
const shellPrecache = ["/", "/theme.js", "/favicon.svg"];

const pluginAssetPath = /^\/api\/plugins\/[^/]+\/assets\//;

self.addEventListener("install", (event) => {
    event.waitUntil(
        (async () => {
            if (production) {
                const cache = await caches.open(shellCacheName);
                // Best-effort: an install that fails because one file 404s leaves the browser with no
                // worker at all, which is a worse outcome than an unprimed cache.
                await cache.addAll(shellPrecache).catch(() => undefined);
            }
            await self.skipWaiting();
        })()
    );
});

self.addEventListener("activate", (event) => {
    event.waitUntil(
        (async () => {
            const names = await caches.keys();
            await Promise.all(
                names
                    .filter((name) => name.startsWith("note-shell-") && name !== shellCacheName)
                    .map((name) => caches.delete(name))
            );
            await clients.claim();
        })()
    );
});

self.addEventListener("fetch", (event) => {
    const request = event.request;
    if (request.method !== "GET") {
        return;
    }

    const url = new URL(request.url);
    if (url.origin !== self.location.origin) {
        // Nothing cross-origin is ours to cache; the CSP means there should not be any.
        return;
    }

    if (pluginAssetPath.test(url.pathname)) {
        event.respondWith(pluginAsset(request));
        return;
    }
    if (url.pathname.startsWith("/api/")) {
        // User data. Straight to the network, never through a cache.
        return;
    }
    if (!production) {
        // Development: Vite owns the module graph, and a worker in the middle of it only lies.
        return;
    }
    if (request.mode === "navigate") {
        event.respondWith(navigation(request));
        return;
    }
    if (url.pathname.startsWith("/assets/") || shellPrecache.includes(url.pathname)) {
        event.respondWith(appAsset(request));
    }
});

self.addEventListener("message", (event) => {
    const data = event.data;
    if (typeof data === "object" && data !== null && data.type === "note:plugin-registry-version") {
        event.waitUntil(syncRegistryVersion(data.version));
    }
});

/**
 * Cache-first. The response is written before it is handed back rather than in the background: the
 * asset is usually a module the page is about to execute, and a put that loses the race means the
 * next load pays for the bundle again for no reason anybody could observe.
 */
async function pluginAsset(request) {
    const cache = await caches.open(pluginCacheName);
    const hit = await cache.match(request);
    if (hit) {
        return hit;
    }
    const response = await fetch(request);
    if (response.ok && isImmutable(response)) {
        await cache.put(request, response.clone());
    }
    return response;
}

/** The proxy sends `immutable` exactly for content-hashed names; anything else may change under us. */
function isImmutable(response) {
    return (response.headers.get("cache-control") ?? "").includes("immutable");
}

async function navigation(request) {
    try {
        return await fetch(request);
    } catch (error) {
        // Every route renders from the same document, so the precached `/` is the right fallback for
        // a deep link too.
        const cached = await caches.match("/", { cacheName: shellCacheName });
        if (cached) {
            return cached;
        }
        throw error;
    }
}

async function appAsset(request) {
    const cache = await caches.open(shellCacheName);
    const hit = await cache.match(request);
    if (hit) {
        return hit;
    }
    const response = await fetch(request);
    if (response.ok) {
        await cache.put(request, response.clone());
    }
    return response;
}

/**
 * The page posts the registry version it was told about (`welcome`, then every `pluginChanged`).
 * A change means some plugin's assets were replaced, so the whole plugin cache goes: the content
 * hashes make the stale entries harmless to *serve*, but nothing would ever evict them, and a plugin
 * upgraded weekly would accumulate every version it ever had.
 *
 * The last known version lives in a cache rather than in a variable because the worker is killed
 * between events; a variable would make every wake-up look like a change and defeat the cache
 * entirely.
 */
async function syncRegistryVersion(version) {
    if (typeof version !== "number" || !Number.isInteger(version) || version < 0) {
        return;
    }
    const state = await caches.open(stateCacheName);
    const stored = await state.match(registryVersionKey);
    const previous = stored ? Number(await stored.text()) : undefined;
    if (previous === version) {
        return;
    }
    if (previous !== undefined) {
        await caches.delete(pluginCacheName);
    }
    await state.put(registryVersionKey, new Response(String(version)));
}
