import {
    BulkJobs,
    bundleBeside,
    changedContainer,
    consoleLogger,
    definePluginService,
    mirrorAction,
    searchAction,
    serveRpc,
    toTextAction,
    waitForToken
} from "@note/plugin-sdk-server";
import type { Container, PluginRpcEnvelope } from "@note/protocol";
import { tlsInsecure } from "./imap.js";
import { searchContacts } from "./contacts.js";
import { sendInvitation } from "./invitation.js";
import { markRead, moveMail } from "./mail-actions.js";
import { MailMirror } from "./mirror.js";
import { senderName } from "./provider.js";
import { loadImages } from "./remote-images.js";
import { makeCourier, sendMail, type SendingContext } from "./sending.js";
import { threadText } from "./thread-text.js";
import { ancestorOfType } from "./tree.js";
import { mirrorOne, searchUpstream } from "./upstream-search.js";

/**
 * The mail plugin's backend service — the first one in this repository, and the reason
 * `@note/plugin-sdk-server` exists.
 *
 * It holds two things and no more: open IMAP connections, and the poll timer. Everything durable —
 * which accounts exist, what has been mirrored, how far each folder was read — lives in the platform
 * as containers, so this process can be killed at any moment and started again with no state to
 * recover. It has no database credential and no object-storage credential, because there is nothing
 * here for one to open.
 */

const logger = consoleLogger("mail");

// Throws for `MAIL_TLS_INSECURE=true` in production, so a deployment with the development switch left
// on never starts rather than starting and sending passwords unprotected on its first poll.
tlsInsecure();

const baseUrl = process.env.NOTE_URL ?? "http://127.0.0.1:8080";
const port = Number(process.env.MAIL_SERVICE_PORT ?? 4311);
/** The plugin's own frontend, served beside `/rpc` so the platform can install it from here. */
const bundle = bundleBeside(import.meta.url);
/** How often every account is re-read. IMAP IDLE would be better and is carried forward. */
const pollMs = Number(process.env.MAIL_POLL_MS ?? 60_000);
/**
 * The gap between pages of a whole-history import (ADR 0027).
 *
 * A page is twenty-five mails *with their bodies and attachments*, which is an order of magnitude
 * heavier than a page of chat, so this is longer than the chat mirror's second and a half. Two
 * seconds is about seven hundred mails a minute — slower than a person scrolling, which is the pace
 * this is meant to keep, and the reason "import everything" can be offered at all.
 */
const importPaceMs = Number(process.env.MAIL_IMPORT_PACE_MS ?? 2_000);

/**
 * `MAIL_SERVICE_TOKEN` first, because one `.env` carries a token per service and they are all
 * different: a shared `NOTE_SERVICE_TOKEN` is only meaningful to a process that is the only service
 * in its environment, which is the deployed shape (one container each) rather than the development
 * one (one `.env`, several services).
 *
 * Then `NOTE_SERVICE_TOKEN_FILE`, which is how a deployment hands it over. Until there is one, the
 * bundle is served and nothing else (ADR 0233).
 */
const token = await waitForToken({ env: "MAIL", pluginId: "dev.note.mail", port, bundle, logger });

/** One mirror for the process: it holds the per-account lock that keeps two passes from overlapping. */
let mirror: MailMirror | undefined;

/** Whole-history imports in flight, one per account, paced and cancellable (ADR 0027). */
const imports = new BulkJobs({ paceMs: importPaceMs });

/**
 * What every part of the service is handed (`context.ts`): the client is read from `service` when a
 * call needs it, and the mirror is the one above, made on first use.
 */
const context: SendingContext = {
    get client() {
        return service.client;
    },
    get courier() {
        return courier;
    },
    logger,
    baseUrl,
    token,
    mirror: () => (mirror ??= new MailMirror({ client: service.client, logger }))
};

/** The one courier, which carries every mail with a draft from the moment it is accepted (`sending.ts`). */
const courier = makeCourier(context);

const service = definePluginService({
    baseUrl,
    token,
    pluginId: "dev.note.mail",
    logger,
    onReady: async (identity, client) => {
        // Runs on every successful handshake, reconnects included — which is the point: a service that
        // was disconnected missed events, so it reconciles from what is in the tree rather than
        // assuming it is up to date.
        logger.info(`connected to the platform as ${identity.pluginId}`);
        mirror ??= new MailMirror({ client, logger });
        await mirror.syncAll();
    },
    onContainerChanged: async (event, client) => {
        mirror ??= new MailMirror({ client, logger });
        // An unsent mail appearing or leaving, wherever in the account it is: the drafts folder lists
        // every one of them, and it is kept by these events rather than by a walk (`drafts.ts`).
        await mirror.drafts.follow(event);

        // A draft sent or thrown away here is taken out of the server's drafts mailbox too (ADR 0164).
        if (event.change === "deleted") {
            // Any container's deletion arrives here, most of them not this service's to read.
            const gone = await client.getContainer(event.containerId).catch((error: unknown) => {
                logger.debug(`could not read the deleted container ${event.containerId}`, error);
                return undefined;
            });
            if (gone?.type === "mail-draft") {
                await mirror.discardDraft(gone).catch((error: unknown) => {
                    logger.warn(`could not remove the draft ${gone.id} from the server`, error);
                });
            }
            return;
        }

        // An account that was just created or reconfigured is worth reading immediately: the person
        // who typed the password is watching the sidebar for a folder to appear.
        const container = await changedContainer(event, client, "mail-account");
        if (container) {
            await mirror.syncAccount(container.id);
        }
    }
});

const identity = await service.start();
logger.info(`mirroring ${identity.containerTypes.join(", ")}`);

/**
 * The inbound half (ADR 0010): what the platform forwards when somebody presses Send.
 *
 * Sending is a **platform action**, not something the agent can reach: there is no send tool and no
 * capability that wraps this, so the only path to it starts at a button a person pressed.
 */
const rpc = serveRpc({
    bundle,
    token,
    port,
    logger,
    handlers: {
        /** A thread's text (ADR 0036), composed in `thread-text.ts`. */
        [toTextAction]: (envelope: PluginRpcEnvelope) => threadText(context, envelope),
        /** `SEARCH` on the mail server, past what has been mirrored (ADR 0062) — `upstream-search.ts`. */
        [searchAction]: (envelope: PluginRpcEnvelope) => searchUpstream(context, envelope),

        /** Mirror-on-demand: one message, fetched and filed because somebody clicked it (ADR 0062). */
        [mirrorAction]: (envelope: PluginRpcEnvelope) => mirrorOne(context, envelope),

        /** Sends a new mail, or a reply — through the courier when it has a draft (`sending.ts`). */
        send: (envelope: PluginRpcEnvelope) => sendMail(context, envelope),

        /**
         * Takes back a mail the courier is holding — waiting to try again, or not yet started — and
         * makes it an ordinary draft. Refused while it is in the middle of being submitted.
         */
        cancelSend: async (envelope: PluginRpcEnvelope) => {
            const draft = await service.client.getContainer(envelope.containerId);
            if (draft.type !== "mail-draft") {
                throw new Error("cancelSend must be called on a mail draft");
            }
            return { cancelled: await courier.cancel(draft.id) };
        },

        /** An invitation, as iMIP (RFC 6047) — `invitation.ts`. */
        sendInvitation: (envelope: PluginRpcEnvelope) => sendInvitation(context, envelope),

        /**
         * Who this mailbox has corresponded with, for the contact picker.
         *
         * Reading only — it walks containers this service already wrote and talks to no mail server —
         * and scoped to the one account the caller named, which the platform has already checked this
         * user may read.
         */
        contacts: async (envelope: PluginRpcEnvelope) => {
            const payload = (envelope.payload ?? {}) as { query?: string; limit?: number };
            const account = await service.client.getContainer(envelope.containerId);
            if (account.type !== "mail-account") {
                throw new Error("contacts must be called on a mail account");
            }
            // Up to the composer's whole book (`src/lib/address-book.ts`), which it searches itself.
            const limit = Math.min(Math.max(payload.limit ?? 8, 1), 500);
            const answer = await searchContacts(service.client, account, payload.query ?? "", limit);
            if (answer.capped) {
                logger.warn(`the address book of ${account.title} stopped at its cap; older mail was not read`);
            }
            return { contacts: answer.contacts };
        },

        /** The remote images of one message, fetched **here** because the browser must not. */
        loadImages: (envelope: PluginRpcEnvelope) => loadImages(context, envelope),

        /** "I have read this" — flagged `\Seen` on the server, then recorded on our own copy (`mail-actions.ts`). */
        read: (envelope: PluginRpcEnvelope) => markRead(context, envelope),

        /**
         * "Import everything", on an account or on one of its folders (ADR 0027).
         *
         * Answered straight away: the import outlives the request, and what the person watches is
         * their mail arriving. It walks backwards from what is already here, a page every couple of
         * seconds, and it can be stopped — see `stopImport`.
         *
         * There is no notification at the end of it (ADR 0053): the folders filling in are container
         * updates the browser is already subscribed to, and "your mail finished importing" is exactly
         * the sort of unasked-for line that decision is about.
         */
        importHistory: async (envelope: PluginRpcEnvelope) => {
            const container = await service.client.getContainer(envelope.containerId);
            const accountId = container.type === "mail-account" ? container.id : (container.parentId ?? "");
            if (!accountId) {
                throw new Error("That container is not inside a mail account");
            }
            const account = await service.client.getContainer(accountId);
            if (imports.isRunning(accountId)) {
                return { message: `${account.title} is already being imported` };
            }
            startImport(account);
            return { message: `Importing ${account.title} — this runs in the background` };
        },

        /**
         * "Stop" — at the next pause, not mid-page.
         *
         * Nothing in an import is a transaction, so between pages is the only harmless place to give
         * up. What arrived stays, and starting again carries on from the cursor rather than from the
         * beginning.
         */
        stopImport: async (envelope: PluginRpcEnvelope) => {
            const container = await service.client.getContainer(envelope.containerId);
            const accountId = container.type === "mail-account" ? container.id : (container.parentId ?? "");
            const stopped = accountId ? imports.cancel(accountId) : false;
            return { stopped, message: stopped ? "Stopping after the page in flight" : "Nothing is being imported" };
        },

        /** "Check for new mail now", from the folder view's refresh button. */
        refresh: async (envelope: PluginRpcEnvelope) => {
            const container = await service.client.getContainer(envelope.containerId);
            // A folder's account is what actually gets read: IMAP connections are per account, and
            // one folder's worth of work is not worth a second connection.
            const accountId = container.type === "mail-account" ? container.id : (container.parentId ?? "");
            if (accountId) {
                mirror ??= new MailMirror({ client: service.client, logger });
                await mirror.syncAccount(accountId);
            }
            return { refreshed: true };
        },

        /**
         * The composer's copy of a draft, saved into the server's drafts mailbox (ADR 0164).
         *
         * Called on the account, which is what the platform has checked this person may edit — so the
         * draft named in the payload has to be inside it, or a crafted call could save somebody else's
         * draft through this account.
         */
        saveDraft: async (envelope: PluginRpcEnvelope) => {
            const payload = (envelope.payload ?? {}) as { draftId?: unknown; markdown?: unknown; fromName?: unknown };
            if (typeof payload.draftId !== "string" || typeof payload.markdown !== "string") {
                throw new Error("saveDraft needs a draft and its text");
            }
            const draft = await service.client.getContainer(payload.draftId);
            const account = await ancestorOfType(context, draft, "mail-account");
            if (account.id !== envelope.containerId) {
                throw new Error("That draft is not in this account");
            }
            mirror ??= new MailMirror({ client: service.client, logger });
            return await mirror.saveDraft(account.id, draft.id, payload.markdown, senderName(payload.fromName));
        },

        /**
         * Delete: to Trash, or for good when it is already there (ADR 0164) — and for good only when the
         * person asking owns the account (ADR 0164).
         */
        trash: (envelope: PluginRpcEnvelope) => moveMail(context, envelope, "trash"),
        /** Junk: into the account's Junk folder. */
        junk: (envelope: PluginRpcEnvelope) => moveMail(context, envelope, "junk"),
        /** Not junk: out of Junk, back to the Inbox. */
        notJunk: (envelope: PluginRpcEnvelope) => moveMail(context, envelope, "inbox"),

        /** Empty Trash, or Junk: everything in it deleted from the server for good; the owner's alone (ADR 0164). */
        emptyFolder: async (envelope: PluginRpcEnvelope) => {
            const folder = await service.client.getContainer(envelope.containerId);
            if (folder.type !== "mail-folder") {
                throw new Error("Only a folder can be emptied");
            }
            const account = await ancestorOfType(context, folder, "mail-account");
            mirror ??= new MailMirror({ client: service.client, logger });
            logger.info(`emptying ${folder.title} in ${account.title}`, {
                accountId: account.id,
                userId: envelope.userId
            });
            return { emptied: await mirror.emptyMailbox(account.id, folder, envelope.userId) };
        }
    }
});

await rpc.listening;
logger.info(`listening for platform calls on ${port}`);

/**
 * Starts the whole-history import for one account, unless one is already running (ADR 0027).
 *
 * The same function behind the menu item and behind the automatic pass, so an account with the
 * setting on and an account somebody asked about are doing exactly the same thing — and asking for
 * one that is already running is a no-op rather than a second walk of the same mailbox.
 */
function startImport(account: Container): void {
    const running = (mirror ??= new MailMirror({ client: service.client, logger }));
    void imports
        .start(account.id, (job) => running.importHistory(account.id, job))
        .then((report) => {
            // Silent when there was nothing to do. This runs every tick, and an account whose import
            // has finished — or whose one broken folder keeps `complete` false — must not write a
            // line a minute for the rest of the service's life.
            if (report.stored === 0 && !report.cancelled) {
                return;
            }
            logger.info(
                `${report.cancelled ? "stopped importing" : "imported"} ${account.title}: ${report.stored} mails` +
                    (report.complete ? ", back to the first message in every folder" : "")
            );
        })
        .catch((error: unknown) => {
            logger.warn(`could not import the history of ${account.title}`, error);
        });
}

/**
 * Whether this account wants its whole history here (ADR 0027).
 *
 * On by default, which is the one place this plugin departs from "nothing bulk-loads": the mirror
 * still *polls* a window and no more, and the import is a separate, paced, resumable walk that a
 * person can turn off per account. Absent means on, so an account added before the setting existed
 * gets its mail too.
 */
function wantsImport(account: Container): boolean {
    return ((account.config as Record<string, unknown> | null) ?? {}).importHistory !== false;
}

/**
 * The tick: the ordinary pass, then whatever import is owed.
 *
 * The import is started *after* the pass rather than beside it so that a folder's window is mirrored
 * before anything walks below it — the import's cursor is derived from the oldest mail already here,
 * and starting both at once on a brand new account would derive it from an empty folder.
 */
async function tick(): Promise<void> {
    const running = (mirror ??= new MailMirror({ client: service.client, logger }));
    await running.syncAll();
    for await (const account of service.client.iterateByType("mail-account")) {
        if (wantsImport(account) && !imports.isRunning(account.id)) {
            startImport(account);
        }
    }
}

const timer = setInterval(() => {
    void tick().catch((error: unknown) => {
        logger.warn("a scheduled mirror pass failed", error);
    });
}, pollMs);

/**
 * Mail the courier holds, picked up after a restart and checked again on a timer — a send accepted
 * by a process that stopped before it went, or one whose retry timer died with it.
 */
const courierMs = Number(process.env.MAIL_COURIER_MS ?? 60_000);
function sweepDrafts(): void {
    void courier.sweep().catch((error: unknown) => logger.warn("could not look for unsent mail", error));
}
setTimeout(sweepDrafts, 5_000).unref();
const courierTimer = setInterval(sweepDrafts, courierMs);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
        clearInterval(timer);
        clearInterval(courierTimer);
        courier.close();
        // An import outlives the request that started it; without this the process waits for one that
        // may have an hour left. What it stored stays stored, and it resumes from its cursor.
        imports.cancelAll();
        void rpc.close();
        service.stop();
    });
}
