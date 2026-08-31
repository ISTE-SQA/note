import { logger } from "@/lib/logger";
import { trail } from "@/lib/trail";
import { ref, type Ref } from "vue";

/**
 * Whether the desktop app has a socket to the server, as the shell's own state.
 *
 * **The window's socket is not the product's connection.** In the desktop app it ends in the main
 * process (ADR 0042), on loopback, and stays open through anything the network does — so the shell
 * read a healthy socket and said "Connected" while sync, presence and the agent had been dead for
 * twelve minutes. Reported as a pseudo-online mode, and the window had no way to know: everything it
 * could see was working.
 *
 * `undefined` means *this app cannot say* — a browser, or an app older than this shell (ADR 0039), or
 * an installation with no local copy, which forwards the socket and whose window socket therefore is
 * the answer. In all three the shell falls back to what it always read, which is right for each of
 * them and is why this is a tri-state rather than a boolean.
 */
export const desktopServerSocket: Ref<boolean | undefined> = ref(undefined);

interface Bridge {
    desktop?: boolean;
    server?: () => Promise<boolean | null>;
    onServerChanged?: (listener: (online: boolean) => void) => () => void;
}

const bridge = (): Bridge | undefined => (globalThis as { note?: Bridge }).note;

/** Starts following it. Returns the unsubscribe; safe to call where there is nothing to follow. */
export function watchDesktopServer(): () => void {
    const note = bridge();
    if (note?.desktop !== true || typeof note.server !== "function") {
        return () => {};
    }
    void note
        .server()
        .then((online) => {
            desktopServerSocket.value = online ?? undefined;
            trail(`the app ${online === null ? "forwards the socket" : online ? "has a server" : "has no server"}`);
        })
        .catch((error: unknown) => logger.warn("could not ask the app about its socket", error));

    return (
        note.onServerChanged?.((online) => {
            desktopServerSocket.value = online;
            trail(`the app ${online ? "connected to" : "lost"} the server`);
        }) ?? (() => {})
    );
}
