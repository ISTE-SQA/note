import { configOf, type Container } from "@note/protocol";
import { WarnOnce } from "@note/plugin-sdk-server";
import type { JobControl, Logger, PluginServiceClient } from "@note/plugin-sdk-server";
import { DraftIndex } from "./drafts.js";
import { ImapMailProvider } from "./imap.js";
import { readSettings, type MailFolder, type MailProvider } from "./provider.js";
import { accountIndex, indexAccount, type AccountIndex } from "./mirror/account-index.js";
import { mendBodies } from "./mirror/bodies.js";
import { hiddenPaths, textAt } from "./mirror/config.js";
import { accountSettings } from "./mirror/connection.js";
import type { MirrorContext } from "./mirror/context.js";
import {
    discardDraftUpstream,
    removeDraftUpstreamWith,
    saveDraftUpstream,
    syncDrafts
} from "./mirror/drafts-mailbox.js";
import { tidyDrafts } from "./mirror/drafts-tidy.js";
import { MailFiler } from "./mirror/filing.js";
import { syncFlags } from "./mirror/flags.js";
import { syncFolder } from "./mirror/folder-pass.js";
import { importAccountHistory } from "./mirror/history.js";
import { mendAccount } from "./mirror/mending.js";
import { emptyMailboxUpstream, moveMailUpstream } from "./mirror/moves.js";
import { markReadUpstream } from "./mirror/reading.js";

/**
 * Mirroring a mailbox into the tree: account → folder → conversation → message, all of them
 * containers created through the platform's API like anything else.
 *
 * **A mail is a conversation from the first one** (ADR 0027). A thread used to be built only when
 * somebody replied, on the grounds that a receipt is not a conversation and a level of tree holding
 * exactly one thing forever is noise. That argument is about how mail is *drawn*, and answering it
 * here made the identity of a conversation retroactive: everything that pointed at a mail before the
 * reply arrived — a link in a project folder, an embed in somebody's notes, a search hit — went on
 * pointing at one message inside a conversation it could not see, and the answer that came tomorrow
 * was invisible from all of them. So the conversation exists from the start, and the views draw a
 * conversation of one as a mail.
 *
 * **A conversation belongs to the account, not to a folder** (ADR 0027). The mail you send is filed by
 * the server in `Sent` and the reply to it arrives in `INBOX`, so a mirror that threads within a folder
 * splits every conversation you take part in down the middle: your half in one place, theirs in
 * another, neither of them the conversation. So a message joins its conversation wherever that
 * conversation already is, and the folder it physically arrived in gets a **link** to it — the
 * platform's own second-name-for-a-container, which opens, drags and reveals like the thing it
 * points at. One mail, one container, in as many folders as the server put it.
 *
 * **The containers are the state.** This service keeps nothing across a restart — no cursor file, no
 * database — because the platform already holds the answer to every question it needs: which folders
 * exist, which messages are already here, and how far each folder has been read (`config.lastUid`).
 * That is what makes the service disposable, which a plugin service is meant to be and which a poller that
 * remembered things would quietly stop being.
 *
 * **Nothing bulk-loads.** A folder seen for the first time yields its most recent `recent` messages
 * and no more; afterwards only what has arrived since. The risk register's line about melting the
 * upstream server is about exactly this loop.
 */

/**
 * The folders shown even when they are empty: the three a mail client always has. An empty Inbox is
 * good news rather than a folder not worth drawing, and Drafts is where composing starts.
 */
const alwaysShown = new Set(["inbox", "drafts", "sent"]);

/** What a save into the server's drafts mailbox answers with: where the copy is, so it can be removed. */
export interface SavedDraft {
    saved: boolean;
    messageId?: string;
    upstream?: { path: string; uid: number | undefined };
}

export interface MirrorDeps {
    client: PluginServiceClient;
    logger: Logger;
    /** Injected so the mirror can be tested against a fake mailbox with no server in sight. */
    connect?: (settings: ReturnType<typeof readSettings>) => MailProvider;
}

/** What one whole-history import did, for the line the service logs when it ends (ADR 0027). */
export interface ImportReport {
    stored: number;
    folders: number;
    /** Whether every folder reached its first message. False when one refused, or it was stopped. */
    complete: boolean;
    cancelled: boolean;
}

/**
 * Mirrors mail accounts into containers, one pass per account at a time: folders, conversations,
 * messages and their flags, the drafts mailbox, and the one-off repairs an older mirror left owing.
 */
export class MailMirror {
    /**
     * The pass currently running for each account, so two never run at once.
     *
     * There are three things that start one — the poll timer, a reconnect, and somebody pressing
     * "Check now" — and nothing stops them coinciding. When they did, each pass saw the same message
     * with no attachment stored and each stored it: one mail with three identical attachments, which
     * is how this was found. Whoever arrives second waits for the first and returns; a mirror pass is
     * idempotent, so waiting gives them the same answer running would have.
     */
    private readonly running = new Map<string, Promise<void>>();

    /**
     * The drafts folder and its links. Owned here because the account pass is what creates the folder,
     * and public because the *events* that keep it up to date arrive at the service, not at the mirror.
     */
    readonly drafts: DraftIndex;

    /** Said once per container and reason, not on every pass: see {@link WarnOnce}. */
    private readonly unconfigured: WarnOnce;

    /** What the parts of a pass in `mirror/` work through: these deps, the one filer, the drafts and the lock. */
    private readonly context: MirrorContext;

    constructor(private readonly deps: MirrorDeps) {
        this.drafts = new DraftIndex(deps);
        this.unconfigured = new WarnOnce(deps.logger);
        this.context = {
            deps,
            filer: new MailFiler(deps),
            drafts: this.drafts,
            exclusive: <T>(accountId: string, work: () => Promise<T>): Promise<T> => this.exclusive(accountId, work)
        };
    }

    /** Every account this service can see. What runs on connect, and on the poll timer. */
    async syncAll(): Promise<void> {
        for await (const account of this.deps.client.iterateByType("mail-account")) {
            try {
                await this.syncAccount(account.id);
            } catch (error) {
                // One unreachable server must not stop the others. The account stays in the tree with
                // whatever it last mirrored, which is the honest state: this is a mirror, not a client.
                this.deps.logger.warn(`could not mirror ${account.title}`, error);
            }
        }
    }

    async syncAccount(accountId: string): Promise<void> {
        const running = this.running.get(accountId);
        if (running) {
            return running;
        }
        // Only its own entry is cleared: work chained on behind it (`exclusive`) has replaced it in the
        // map, and deleting that would let the next poll start while the work still runs.
        const pass: Promise<void> = this.readAccount(accountId).finally(() => {
            if (this.running.get(accountId) === pass) {
                this.running.delete(accountId);
            }
        });
        this.running.set(accountId, pass);
        return pass;
    }

    private async readAccount(accountId: string): Promise<void> {
        const { account, settings } = await accountSettings(this.deps.client, accountId);
        if (!settings.host || !settings.username) {
            this.unconfigured.warn(account.id, `${account.title} is not configured yet; skipping`);
            return;
        }
        this.unconfigured.clear(account.id);

        const provider = this.deps.connect?.(settings) ?? new ImapMailProvider(settings);
        try {
            const folders = await provider.listFolders();
            const { children, mirrored } = await this.mirrorFolders(accountId, folders);

            // Somewhere to find what has been started and not sent: the server's own drafts mailbox when
            // it declares one, kept in both directions (ADR 0164), and a folder of ours when it does not.
            const draftsFolder = await this.drafts.ensureFolder(accountId, [...children, ...mirrored]);
            await this.drafts.backfill(account, draftsFolder).catch((error: unknown) => {
                this.deps.logger.warn(`could not index the existing drafts of ${account.title}`, error);
            });
            await tidyDrafts(this.context, draftsFolder, mirrored).catch((error: unknown) => {
                this.deps.logger.warn(`could not tidy the drafts folder of ${account.title}`, error);
            });
            await mendAccount(this.context, account, mirrored).catch((error: unknown) => {
                this.deps.logger.warn(`could not mend what is stored for ${account.title}`, error);
            });

            /**
             * One index for the whole account, because a conversation is account-wide: the reply in
             * `Sent` belongs to the thread in `INBOX`, and neither folder can answer that on its own.
             *
             * **Built on demand, once** (ADR 0027). It used to be built at the top of every pass, and
             * that was affordable while a mailbox held fifty mails per folder. With the whole history
             * imported it is tens of thousands of containers listed every minute to discover that
             * nothing has arrived. Now a pass that finds no new mail and no changed flag lists
             * nothing at all.
             */
            // Every folder, hidden or not: a reply arriving in `INBOX` belongs to the conversation it
            // answers even when that conversation sits in a folder nobody looks at any more.
            let building: Promise<AccountIndex> | undefined;
            const index = (): Promise<AccountIndex> => (building ??= indexAccount(this.deps.client, mirrored));

            const polled = await this.pollFolders(provider, account, mirrored, settings.recent, index);
            await syncFlags(this.context, provider, polled, index);
            await mendBodies(this.context, accountId, provider, index).catch((error: unknown) => {
                this.deps.logger.warn(`could not fetch the plain-text mail of ${account.title} again`, error);
            });
        } finally {
            await provider.close();
        }
    }

    /**
     * Each selectable folder the server listed, as its `mail-folder` container: created when it is new,
     * given its role when it has gained one. `children` is everything the account held before.
     */
    private async mirrorFolders(
        accountId: string,
        folders: MailFolder[]
    ): Promise<{ children: Container[]; mirrored: Container[] }> {
        const children: Container[] = [];
        const existing = new Map<string, Container>();
        for await (const child of this.deps.client.iterateChildren(accountId)) {
            children.push(child);
            const path = textAt(child, "path");
            if (path) {
                existing.set(path, child);
            }
        }

        const mirrored: Container[] = [];
        for (const folder of folders) {
            if (folder.noSelect) {
                continue;
            }
            let container = existing.get(folder.path);
            if (!container) {
                container = await this.deps.client.createContainer({
                    type: "mail-folder",
                    parentId: accountId,
                    title: folder.name,
                    config: { path: folder.path, ...(folder.specialUse ? { role: folder.specialUse } : {}) }
                });
            } else if (folder.specialUse && textAt(container, "role") !== folder.specialUse) {
                // What the folder is *for*, recorded the first time this account is read by a
                // version that asks. The account's rail is built from it, and a folder that has
                // been in the tree since before roles existed would otherwise never gain one.
                container = await this.deps.client.updateContainer(container.id, {
                    config: { ...configOf(container), role: folder.specialUse }
                });
            }
            mirrored.push(container);
        }
        return { children, mirrored };
    }

    /**
     * Each folder the account has not unticked, read from the server in order — the drafts mailbox as
     * drafts — and shown or hidden by what it holds; an unticked one is only marked hidden. Answers the
     * folders that were read.
     */
    private async pollFolders(
        provider: MailProvider,
        account: Container,
        mirrored: Container[],
        recent: number,
        index: () => Promise<AccountIndex>
    ): Promise<Container[]> {
        const unwanted = hiddenPaths(account);
        const polled: Container[] = [];
        for (const folder of mirrored) {
            const path = textAt(folder, "path") ?? "";
            if (unwanted.has(path)) {
                // Not polled, not imported (ADR 0155). What is already here stays.
                await this.setHidden(folder, true);
                continue;
            }
            const exists =
                textAt(folder, "role") === "drafts"
                    ? await syncDrafts(this.context, provider, folder, index)
                    : await syncFolder(this.context, provider, folder, recent, index, account);
            polled.push(folder);
            // Empty on the server, and not one of the three a mail client always shows. A provider
            // that cannot count leaves the folder as it was.
            if (exists !== undefined) {
                const keep = alwaysShown.has(textAt(folder, "role") ?? "");
                await this.setHidden(folder, exists === 0 && !keep);
            }
        }
        return polled;
    }

    /**
     * Marks a folder shown or hidden (ADR 0155) — **only when that changes**.
     *
     * The folder is a container this service listens to, and a pass that wrote the flag every minute
     * would be the mirror triggering itself (the loop the wiki mirror was caught in). Re-read first, so
     * the flag is merged into whatever the folder pass just wrote rather than over it.
     */
    private async setHidden(folder: Container, hidden: boolean): Promise<void> {
        const current = await this.deps.client.getContainer(folder.id);
        if ((configOf(current).hidden === true) === hidden) {
            return;
        }
        const rest = { ...configOf(current) };
        delete rest.hidden;
        await this.deps.client.updateContainer(current.id, { config: hidden ? { ...rest, hidden: true } : rest });
    }

    /** The whole of an account's past, oldest-ward, paced (ADR 0027): see {@link importAccountHistory}. */
    importHistory(accountId: string, job: JobControl): Promise<ImportReport> {
        return importAccountHistory(this.context, accountId, job);
    }

    /**
     * Mirror-on-demand: one message, fetched and filed because somebody clicked a search hit
     * (ADR 0062).
     *
     * **Idempotent, and that is what makes it the right answer to a click.** A hit for a mail that is
     * already mirrored resolves to the container that already exists — `storeMessage` checks by
     * `messageId` — so the panel does not have to know which of its hits are already here, and
     * clicking twice cannot produce two mails.
     *
     * **The folder's high-water mark is deliberately not advanced.** A mail from March has a uid far
     * below the mark, and one from a folder nobody has mirrored is not evidence about any other
     * message in it. Moving the cursor here would tell the next poll that everything up to this uid
     * has been fetched, which is exactly the opposite of the truth.
     *
     * Serialised against a running pass on the same account, for the same reason two passes are: both
     * write into the same folders, and two writers filing the same conversation is how a thread ends
     * up with two copies of a message.
     */
    async storeOne(accountId: string, path: string, uid: number): Promise<string | undefined> {
        return this.exclusive(accountId, () => this.fetchAndStore(accountId, path, uid));
    }

    /**
     * `work`, once whatever is running on this account has finished — and holding the account until it
     * has. What a search click, a draft save, a Delete and a read all go through, for the reason two
     * passes do.
     *
     * **Chained onto whatever is running, and published synchronously.** Awaiting the previous pass and
     * then registering would leave a gap of one microtask in which a poll sees an idle account, starts,
     * and gets overwritten here — after which neither is in the map and both are writing into the same
     * folders. Chaining registers before anything can look.
     *
     * The cost, stated: a poll arriving while this is in flight sees the map, waits for it and returns —
     * treating the work as a whole pass. It is a skipped poll, not a lost mail, and the next one is a
     * minute away.
     */
    async exclusive<T>(accountId: string, work: () => Promise<T>): Promise<T> {
        let result: T | undefined;
        const pass = (this.running.get(accountId) ?? Promise.resolve())
            // Only waited for: the previous work's failure was already answered to whoever started it.
            .catch(() => undefined)
            .then(async () => {
                result = await work();
            });
        this.running.set(accountId, pass);
        try {
            await pass;
            return result as T;
        } finally {
            if (this.running.get(accountId) === pass) {
                this.running.delete(accountId);
            }
        }
    }

    /**
     * Messages taken out of the tree, and the conversations they leave behind put right: see
     * {@link MailFiler.removeMessages}.
     */
    removeMessages(messages: Container[]): Promise<void> {
        return this.context.filer.removeMessages(messages);
    }

    /**
     * Delete, Junk and Not junk (ADR 0164): the mail moved on the server, then taken out of the tree
     * here, with deleting for good the account owner's alone — see {@link moveMailUpstream}.
     */
    moveMail(
        accountId: string,
        messages: Container[],
        to: "trash" | "junk" | "inbox",
        fallbackPath?: string,
        actingUserId?: string
    ): Promise<number> {
        return moveMailUpstream(this.context, accountId, messages, to, fallbackPath, actingUserId);
    }

    /**
     * Mail marked read on the server, then here under the account's lock, so a flag pass that read it
     * unread a moment before cannot write that back over it: see {@link markReadUpstream}.
     */
    markRead(accountId: string, messages: Container[], fallbackPath?: string): Promise<number> {
        return markReadUpstream(this.context, accountId, messages, fallbackPath);
    }

    /** Empty Trash, or Junk (ADR 0164), the account owner's alone: see {@link emptyMailboxUpstream}. */
    emptyMailbox(accountId: string, folder: Container, actingUserId?: string): Promise<number> {
        return emptyMailboxUpstream(this.context, accountId, folder, actingUserId);
    }

    /**
     * A draft written here, saved into the server's drafts mailbox under the account's lock (ADR 0164):
     * see {@link saveDraftUpstream}.
     */
    saveDraft(accountId: string, draftId: string, markdown: string, fromName = ""): Promise<SavedDraft> {
        return saveDraftUpstream(this.context, accountId, draftId, markdown, fromName);
    }

    /** A draft sent or thrown away here, taken out of the server's drafts mailbox: see {@link discardDraftUpstream}. */
    discardDraft(draft: Container): Promise<void> {
        return discardDraftUpstream(this.context, draft);
    }

    /**
     * The same removal, on a connection the caller already holds inside the account's lock: see
     * {@link removeDraftUpstreamWith}.
     */
    removeDraftWith(provider: MailProvider, accountId: string, draft: Container): Promise<boolean> {
        return removeDraftUpstreamWith(this.context, provider, accountId, draft);
    }

    private async fetchAndStore(accountId: string, path: string, uid: number): Promise<string | undefined> {
        const account = await this.deps.client.getContainer(accountId);
        const secrets = await this.deps.client.getSecrets(accountId);
        const settings = readSettings(configOf(account), secrets);
        const provider = this.deps.connect?.(settings) ?? new ImapMailProvider(settings);
        try {
            const message = await provider.fetchOne(path, uid);
            if (!message) {
                return undefined;
            }

            // The folder container this mail belongs in. Made when it is not there: a search reaches
            // mailboxes the mirror has never opened, which is the whole point, and a mail cannot be
            // filed into a folder that does not exist here yet.
            let folder: Container | undefined;
            for await (const child of this.deps.client.iterateChildren(accountId)) {
                if (child.type === "mail-folder" && textAt(child, "path") === path) {
                    folder = child;
                }
            }
            // A hit in the drafts mailbox is an unsent mail, and filing it as a received one is the
            // shape ADR 0164 took out. The drafts pass brings it in as a draft; there is nothing
            // useful to do here, and something harmful.
            const drafts = await this.drafts.upstreamFolder(accountId);
            if ((folder && textAt(folder, "role") === "drafts") || (drafts && textAt(drafts, "path") === path)) {
                this.deps.logger.info(`${path}:${uid} is a draft; leaving it to the drafts pass`);
                return undefined;
            }
            folder ??= await this.deps.client.createContainer({
                type: "mail-folder",
                parentId: accountId,
                title: path.split(/[/.]/).pop() || path,
                // No `lastUid`: this folder has had exactly one message taken out of it and the next
                // poll must start from its own window, not from here.
                config: { path }
            });

            // The whole account, because a conversation is account-wide: the mail being filed may
            // belong to a thread that started in a different folder.
            const index = await accountIndex(this.deps.client, accountId);
            if (!index.links.has(folder.id)) {
                index.links.set(folder.id, new Set());
            }
            const stored = await this.context.filer.storeMessage(folder, message, path, account, index);
            return stored.id;
        } finally {
            await provider.close();
        }
    }
}
