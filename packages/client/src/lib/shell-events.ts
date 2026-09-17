import { connection } from "@/lib/connection";
import { desktopServerSocket } from "@/lib/desktop-server";
import { logger } from "@/lib/logger";
import { theme } from "@/lib/theme";
import type { EventBus, ShellEventMap } from "@note/plugin-api";
import { watch } from "vue";

/**
 * The typed, versioned bus between the shell and its container instances (§2.4.4).
 *
 * It is a plain in-page emitter today. The reason it exists at all — rather than plugins watching the
 * shell's stores — is that the transport is meant to become `postMessage` the day a container type
 * has to run in a worker or an iframe, and that swap must not touch a single plugin. Hence the
 * version number, and hence payloads that are structured-cloneable by construction.
 */

type Listener = (payload: never) => void;

const listeners = new Map<keyof ShellEventMap, Set<Listener>>();

export const shellEvents: EventBus = {
    protocolVersion: 1,

    on(event, listener) {
        const existing = listeners.get(event);
        const set = existing ?? new Set<Listener>();
        if (!existing) {
            listeners.set(event, set);
        }
        set.add(listener as Listener);
        return () => {
            set.delete(listener as Listener);
        };
    },

    emit(event, payload) {
        for (const listener of listeners.get(event) ?? []) {
            try {
                (listener as (value: ShellEventMap[typeof event]) => void)(payload);
            } catch (error) {
                // One plugin's broken listener must not stop the next plugin's from running, and a
                // shell event is never important enough to take the tab down.
                logger.warn("shell event listener failed", event, error);
            }
        }
    }
};

watch(theme, (value) => {
    shellEvents.emit("shell.themeChanged", { theme: value });
});

/**
 * The socket coming up, for the plugins that hold pushed state (`shell.reconnected`).
 *
 * On every transition into `open`, including the first: a plugin activated before the socket
 * connected and one activated after it must see the same thing, or the case that works is decided by
 * a race.
 */
watch(connection.state, (state) => {
    if (state === "open") {
        shellEvents.emit("shell.reconnected", {});
    }
});

/*
 * And the desktop app's socket to the server coming back, which the window's socket never sees: that
 * one ends in the app on loopback and stays open through a sleep (ADR 0042). Only from `false` — the
 * first answer the app gives is not a reconnection.
 */
watch(desktopServerSocket, (online, previous) => {
    if (online === true && previous === false) {
        shellEvents.emit("shell.reconnected", {});
    }
});

window.addEventListener("beforeunload", () => {
    shellEvents.emit("shell.beforeUnload", {});
});
