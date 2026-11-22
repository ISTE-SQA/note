import { buildDefaults } from "../build-defaults.js";
import type { SetupDefaults } from "../setup-page.js";
import { plaintextRefused, type Session } from "../session.js";
import { removeOtherCopies } from "./copy-directories.js";
import { app, copy } from "./state.js";

/**
 * Which server this app talks to (audit H1, L14, L16): what the first-run page is told, and the
 * answer to it — an address checked, a move to another server confirmed outside the page, and
 * everything kept for the old one let go.
 *
 * A module of its own because it is the one path that changes the server under everything else, and
 * the order it does that in is the point of it.
 */

/**
 * What the first-run page knows: the build's defaults, and — while the saved server is one this app
 * refuses — why the page is showing at all, with the same address over https already in the field.
 *
 * A plaintext address saved before `note:configure` refused them is never loaded, updated from or
 * dialled (`Session.serverUrl`). Somebody who was using the app yesterday is owed a sentence saying so
 * rather than a first-run page that looks as though their settings were lost.
 */
export function setupDefaults(held: Session): () => SetupDefaults {
    return () => {
        const built = buildDefaults();
        const refused = held.refusedServerUrl();
        if (!refused) {
            return built;
        }
        let secure: string | undefined;
        try {
            const url = new URL(refused);
            url.protocol = "https:";
            secure = url.origin;
        } catch {
            secure = undefined;
        }
        return {
            ...built,
            ...(secure && { url: secure }),
            notice:
                `This app was connected to ${refused} over plain http, which anyone on the network could ` +
                `rewrite, and it loads its interface, plugins and updates from that server. Enter an https ` +
                `address to continue.`
        };
    };
}

/**
 * The first-run question, and a change of server: checks that the address is a Note server and,
 * when it is a different one and the person agrees, lets go of everything kept for the old one.
 * Answers `{ ok: false, message }` with the reason it refused.
 */
export async function configure(value: unknown, asking?: unknown): Promise<{ ok: boolean; message?: string }> {
    // A bare address, or `{url}`.
    const request = typeof value === "string" ? { url: value } : ((value ?? {}) as { url?: unknown });
    const address = typeof request.url === "string" ? request.url.trim() : "";
    if (address === "") {
        return { ok: false, message: "Enter the address of your Note server." };
    }
    let url: URL;
    try {
        url = new URL(/^https?:\/\//i.test(address) ? address : `https://${address}`);
    } catch {
        return { ok: false, message: "That does not look like a web address." };
    }

    // Plaintext is refused unless the server is on this machine. An address anything on the path
    // can rewrite is an address that can replace the application, because the shell, the plugins
    // and the installer all come from it — and the update is downloaded and installed without
    // anybody watching (ADR 0101). The development instance is `http://localhost:4242`, which is
    // why loopback stays allowed and why this is not simply "https only".
    if (plaintextRefused(url)) {
        return { ok: false, message: "A Note server has to be reached over https." };
    }

    // Moving an app that already has a server is asked about first, and asked outside the page.
    // The shell never calls `configure`; the first-run page does, and only ever when there is no
    // server to change. So a request to move an app that has one did not come from the person
    // using it, and the dialog is what tells them so.
    const configured = app.session?.serverUrl();
    if (configured && configured !== url.origin) {
        if (!(await app.host.confirmServerChange(configured, url.origin, asking))) {
            app.log.warn({ from: configured, to: url.origin }, "a server change was refused at the dialog");
            return { ok: false, message: "The app is still connected to its original server." };
        }
    }

    // Asked before it is stored: a typo saved is a typo the next launch inherits, and "is there a
    // Note server here" is one request. The health probe is unauthenticated by design — it is
    // what the container orchestrator reads — so this works before anybody has signed in.
    const reached = await reachNoteServer(url);
    if (!reached.ok) {
        return reached;
    }

    const changing = app.session?.serverUrl() !== url.origin;
    app.session?.setServerUrl(url.origin);
    if (changing) {
        // Another instance's data is not this one's, and the shell caches are keyed by server
        // anyway. Dropping it here is what stops a switch leaving rows nothing can ever answer.
        copy.store?.clear();
        // And the projection of it. A row that outlives the responses it was harvested from is a
        // search hit pointing at another instance's container.
        void copy.database?.clear();
        // Including the generation a database that would not open left beside the live one
        // (ADR 0041), which is the previous instance's rows kept against a bug of ours.
        copy.database?.forgetSetAside();
        /*
         * **And the queue**, which is the one piece of the old copy that does something by itself.
         * The courier posts whatever is waiting to whichever server is configured when it drains,
         * so a message written offline for one instance would be sent to the next one's plugin RPC
         * under whatever account answers there (audit L16).
         */
        copy.outbox?.clear();
        // The other accounts' copies, for the same reason and one worse: the copy is keyed by
        // account, not by server, so the next time one of those people signs in here their old
        // instance's rows would be opened as this instance's copy.
        removeOtherCopies(app.host.userData);
    }
    await app.shellSource?.refresh();
    // The window is showing the setup page; the shell is a navigation away, on the same origin. So
    // is every other window still on it — one opened before the question was answered is asking
    // a question that no longer exists.
    if (app.running) {
        await app.host.showShell(app.running.url, asking);
    }
    return { ok: true };
}

/** Whether `url` answers the unauthenticated health probe, or the sentence that says why not. */
async function reachNoteServer(url: URL): Promise<{ ok: boolean; message?: string }> {
    try {
        const response = await fetch(new URL("/api/health", url), { signal: AbortSignal.timeout(8000) });
        if (!response.ok) {
            return {
                ok: false,
                message: `The server answered ${response.status}. Is that the right address?`
            };
        }
        return { ok: true };
    } catch (error) {
        app.log.warn({ err: error, url: url.origin }, "could not reach the configured server");
        return { ok: false, message: "Could not reach a Note server at that address." };
    }
}
