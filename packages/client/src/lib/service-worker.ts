import { connection } from "@/lib/connection";
import { desktopBridge } from "@/lib/desktop-update";
import { logger } from "@/lib/logger";

/**
 * Registration and the one message the page ever sends the service worker (D7).
 *
 * The worker itself is `public/sw.js` — a plain file, for the reasons set out at the top of it. Two
 * things it cannot know about itself are passed in its URL:
 *
 * - `build`, the shell's version, which names the app-shell cache. A deploy therefore changes the
 *   worker's URL, which is itself what makes the browser fetch and install the new one.
 * - `mode`, so the worker can precache the app shell in a production build and stay out of Vite's way
 *   in development. Registration happens in both, because plugin-asset caching is the feature and the
 *   e2e suite verifies it against the dev server.
 *
 * Everything here is best-effort. Service workers are unavailable in private windows in some
 * browsers, over plain HTTP on a non-localhost host, and wherever a policy has switched them off; in
 * all of those the shell must work exactly as before, just without the cache.
 */

const messageType = "note:plugin-registry-version";

/** The most recent version seen, kept so it can be re-sent once a worker is actually controlling us. */
let latestVersion: number | undefined;

/**
 * Registers `public/sw.js` where a service worker can and should run — never in the desktop app — and
 * keeps it told the plugin registry version from the socket. Best-effort throughout; see the module comment.
 */
export function registerServiceWorker(): void {
    // Subscribed unconditionally: the socket is the only source of the registry version, and knowing
    // it costs nothing when there is no worker to tell.
    connection.on((message) => {
        if (message.channel !== "system") {
            return;
        }
        if (message.type === "welcome") {
            publishRegistryVersion(message.pluginRegistryVersion);
        } else if (message.type === "pluginChanged") {
            publishRegistryVersion(message.registryVersion);
        }
    });

    if (!("serviceWorker" in navigator)) {
        logger.info("service workers are unavailable; plugin assets fall back to the HTTP cache");
        return;
    }

    /**
     * **Never in the desktop app**, which has a better copy of everything this worker would keep.
     *
     * The main process already answers from `ShellSource` and `LocalStore` — the shell cache-first by
     * build stamp, plugin assets cache-first because they are content-hashed, and a whole offline
     * copy of the API underneath (ADR 0002, 0041). A worker here would be a second cache in front of
     * that one, filled from it, agreeing with it.
     *
     * And it would not even be one cache. The loopback origin takes a **fresh port every launch**, so
     * each launch is a new origin: a new registration, a new set of caches, and the previous
     * launch's left in the profile with nothing able to reach them again. `sw.js` is not served from
     * there either — the request carries `?build=…&mode=…` and the copy is keyed by path *and*
     * query — so what a person actually saw was a 404 in the console on every start, for a feature
     * that should not have been asked for.
     */
    if (desktopBridge()?.desktop === true) {
        logger.debug("running in the desktop app; its own copy answers for the shell and for plugin assets");
        return;
    }

    const url = `/sw.js?build=${encodeURIComponent(__NOTE_VERSION__)}&mode=${encodeURIComponent(import.meta.env.MODE)}`;
    navigator.serviceWorker.register(url, { scope: "/" }).then(
        () => {
            logger.debug("service worker registered");
            // A worker that installs after the first registry version arrived would otherwise never
            // hear about it until the next `pluginChanged`.
            if (latestVersion !== undefined) {
                publishRegistryVersion(latestVersion);
            }
        },
        (error: unknown) => {
            // Not fatal, and not even unusual. Nothing in the shell depends on the worker existing.
            logger.warn("service worker registration failed", error);
        }
    );

    navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (latestVersion !== undefined) {
            publishRegistryVersion(latestVersion);
        }
    });
}

function publishRegistryVersion(version: number): void {
    latestVersion = version;
    if (!("serviceWorker" in navigator)) {
        return;
    }
    const controller = navigator.serviceWorker.controller;
    if (controller) {
        controller.postMessage({ type: messageType, version });
        return;
    }
    // First load: nothing is controlling the page yet. `ready` resolves once an active worker exists,
    // and never rejects — if registration failed it simply stays pending, which is the right amount
    // of noise for something optional.
    void navigator.serviceWorker.ready.then((registration) => {
        registration.active?.postMessage({ type: messageType, version });
    });
}
