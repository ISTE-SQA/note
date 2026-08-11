import { connection } from "@/lib/connection";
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
