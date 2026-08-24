import type { Container } from "@note/protocol";
import type { Logger, PluginServiceClient } from "@note/plugin-sdk-server";
import { DraftIndex } from "./drafts.js";
import { ImapMailProvider } from "./imap.js";
// Shared with the browser half deliberately: the mirror computes a preview when a mail arrives, and
// the list computes one for anything mirrored before previews existed. Two implementations would mean
// two answers for the same message depending on when it landed.
import { previewOf } from "../src/lib/preview.js";
import { readSettings, type MailMessage, type MailProvider } from "./provider.js";

/**
 * Mirroring a mailbox into the tree (§7.6): account → folder → message, with a thread in the middle
 * only once there is a conversation to hold — all of them containers created through the platform's
 * API like anything else.
 *
 * **A mail on its own is a mail, not a thread of one.** Every message used to get a thread container
 * wrapped around it the moment it arrived, which put a level in the tree that contained exactly one
 * thing, forever, for the overwhelming majority of mail — a receipt, a newsletter, a notification. A
 * conversation is something that *happens* to a mail, and it happens when somebody replies: at that
 * point {@link MailMirror.promote} builds the thread and moves the original into it, and from then on
 * the shape is the one it always was.
 *
 * **A conversation belongs to the account, not to a folder** (ADR 0027). The mail you send is filed by
 * the server in `Sent` and the reply to it arrives in `INBOX`, so a mirror that threads within a folder
 * splits every conversation you take part in down the middle: your half in one place, theirs in
 * another, neither of them the conversation. So a message joins its conversation wherever that
 * conversation already is, and the folder it physically arrived in gets a **link** to it — the
 * platform's own second-name-for-a-container (§2.3), which opens, drags and reveals like the thing it
 * points at. One mail, one container, in as many folders as the server put it.
 *
 * **The containers are the state.** This service keeps nothing across a restart — no cursor file, no
 * database — because the platform already holds the answer to every question it needs: which folders
 * exist, which messages are already here, and how far each folder has been read (`config.lastUid`).
 * That is what makes the service disposable, which D9 asks for and which a poller that remembered
 * things would quietly stop being.
 *
 * **Nothing bulk-loads.** A folder seen for the first time yields its most recent `recent` messages
 * and no more; afterwards only what has arrived since. The risk register's line about melting the
 * upstream server is about exactly this loop.
 */

/** How a message's `config` is shaped. The message list reads these without opening any body. */
export interface MailMessageConfig {
    uid: number;
    /**
     * The folder path this mail was read from, upstream.
     *
     * A uid means nothing without it, and since a conversation is account-wide the container's own
     * parent no longer answers the question: a reply you sent lives inside the thread in `INBOX` and
     * its uid belongs to `Sent`. Marking it read against the folder it *sits* in would flag whichever
     * unlucky message happens to hold that uid there.
     */
    path: string;
    messageId: string;
    from: string;
    fromName: string;
    to: string[];
    cc: string[];
    date: string;
    seen: boolean;
    hasAttachments: boolean;
    /**
     * The message's opening words (`preview.ts`), so a folder's list can say what a mail is about
     * without opening it. Stored rather than derived on read for the reason the rest of this config
     * exists: drawing a list must not cost one body fetch per row.
     */
    preview: string;
    /**
     * Which conversation this message belongs to — the same key the thread container carries.
     *
     * Written on every message and *needed* on the ones that sit directly in a folder: that is how a
     * reply arriving later finds the mail it answers, so that the two can be promoted into a thread
     * rather than listed as two unrelated mails with similar subjects.
     */
    threadKey: string;
    /**
     * Set once somebody has asked for this message's remote images (`main.ts`, `loadImages`).
     *
     * The record of a decision, not a cache: the images themselves are file containers of the message
     * by then. It is here so that the answer outlives the reading — a client that asks again every
     * time you open a mail has not remembered anything.
     */
    imagesLoaded?: boolean;
    /**
     * The blob holding the sender's own HTML, when they sent any. Absent for a plain-text mail.
     *
     * A blob rather than a field because a mail's HTML is routinely tens of kilobytes of table layout
     * — `config` is read every time a container is listed, and a folder listing must not carry a
     * megabyte of markup nobody is looking at.
     */
    htmlBlobId?: string;
}

function configOf(container: Container): Record<string, unknown> {
    return (container.config as Record<string, unknown> | null) ?? {};
}

function textAt(container: Container, key: string): string | undefined {
    const value = configOf(container)[key];
    return typeof value === "string" ? value : undefined;
}

function numberAt(container: Container, key: string): number | undefined {
    const value = configOf(container)[key];
    return typeof value === "number" ? value : undefined;
}

/**
 * Which thread a message belongs to.
 *
 * The first entry of `References` is the root of the conversation and is what every mail client
 * threads on; `In-Reply-To` is the fallback for a client that sent only that; and a message with
 * neither starts a thread of its own, keyed by its own id. Subject matching is deliberately **not**
 * used — "Re: lunch" from two different conversations is two conversations, and merging them by their
 * first line is how a mail client loses somebody's reply.
 */
function threadKeyOf(message: MailMessage): string {
    return message.references[0] ?? message.inReplyTo ?? message.messageId;
}

export interface MirrorDeps {
    client: PluginServiceClient;
    logger: Logger;
    /** Injected so the mirror can be tested against a fake mailbox with no server in sight. */
    connect?: (settings: ReturnType<typeof readSettings>) => MailProvider;
}

/**
 * What is already in this account, keyed the way a mail arriving has to ask about it.
 *
 * Built once per pass from the same listings each folder needed anyway, and *mutated* as the pass goes
 * — a mail that starts a conversation in `INBOX` is the conversation the reply lands in ten lines
 * later, and re-reading the folder to discover that would be a listing per message.
 */
interface AccountIndex {
    /** Conversations by thread key, wherever in the account they live. */
    threads: Map<string, Container>;
    /** Mails still on their own, by thread key. The next message of that conversation promotes them. */
    singles: Map<string, Container>;
    /** Per folder, what it already links to — so a re-read window does not stack up second links. */
    links: Map<string, Set<string>>;
}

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

    constructor(private readonly deps: MirrorDeps) {
        this.drafts = new DraftIndex(deps);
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
        const pass = this.readAccount(accountId).finally(() => this.running.delete(accountId));
        this.running.set(accountId, pass);
        return pass;
    }

    private async readAccount(accountId: string): Promise<void> {
        const account = await this.deps.client.getContainer(accountId);
        const secrets = await this.deps.client.getSecrets(accountId);
        const settings = readSettings(configOf(account), secrets);
        if (!settings.host || !settings.username) {
            this.deps.logger.warn(`${account.title} is not configured yet; skipping`);
            return;
        }

        const provider = this.deps.connect?.(settings) ?? new ImapMailProvider(settings);
        try {
            const folders = await provider.listFolders();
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
                // Collapsed here rather than inside the pass: the shape it repairs is the shape the
                // index below reads, and the container it returns is the one carrying the flag that
                // says so — writing the folder's high-water mark from a copy taken before this would
                // put the flag straight back to where it was and run the migration again for ever.
                mirrored.push(await this.collapseSingles(container));
            }

            // Somewhere to find what has been started and not sent. Not an upstream folder unless the
            // server declares one, and never polled — see `drafts.ts`.
            const draftsFolder = await this.drafts.ensureFolder(accountId, [...children, ...mirrored]);
            await this.drafts.backfill(account, draftsFolder).catch((error: unknown) => {
                this.deps.logger.warn(`could not index the existing drafts of ${account.title}`, error);
            });

            // One index for the whole account, because a conversation is account-wide: the reply in
            // `Sent` belongs to the thread in `INBOX`, and neither folder can answer that on its own.
            const index = await this.indexAccount(mirrored);
            for (const folder of mirrored) {
                await this.syncFolder(provider, folder, settings.recent, index, account);
            }
        } finally {
            await provider.close();
        }
    }

    /**
     * Everything already mirrored into this account, by conversation.
     *
     * One listing per folder, which is what each folder used to do for itself. The saving is not the
     * point; being able to answer "where is this conversation" across folders is.
     */
    private async indexAccount(folders: Container[]): Promise<AccountIndex> {
        const index: AccountIndex = { threads: new Map(), singles: new Map(), links: new Map() };
        for (const folder of folders) {
            const linked = new Set<string>();
            for await (const child of this.deps.client.iterateChildren(folder.id)) {
                if (child.type === "link") {
                    if (child.linkTo) {
                        linked.add(child.linkTo);
                    }
                    continue;
                }
                const key = textAt(child, "threadKey");
                if (!key) {
                    continue;
                }
                if (child.type === "mail-thread") {
                    index.threads.set(key, child);
                } else if (child.type === "mail-message") {
                    index.singles.set(key, child);
                }
            }
            index.links.set(folder.id, linked);
        }
        return index;
    }

    private async syncFolder(
        provider: MailProvider,
        folder: Container,
        recent: number,
        index: AccountIndex,
        account: Container
    ): Promise<void> {
        const path = textAt(folder, "path");
        if (!path) {
            return;
        }
        const lastUid = numberAt(folder, "lastUid");
        const uidValidity = numberAt(folder, "uidValidity");
        // The cursor is only offered when both halves are known. A mark stored before this plugin
        // recorded validity cannot be trusted against a server that may have been rebuilt since, and
        // re-reading one window of a folder is the cheap side of that doubt.
        const cursor = lastUid !== undefined && uidValidity !== undefined ? { uid: lastUid, uidValidity } : undefined;
        const read = await provider.fetchRecent(path, recent, cursor);
        const messages = read.messages;

        // Written even when the folder yielded nothing, so that the *next* pass has a cursor and does
        // not re-read the window every minute. This is also what repairs a folder whose server was
        // rebuilt: the validity changes, the mark is ignored once, and the new one is stored here.
        // Re-read afterwards so that the mark written at the end of this pass is merged into the
        // config that now carries the new validity, rather than over the top of it.
        let current = folder;
        if (read.uidValidity !== uidValidity) {
            await this.deps.client.updateContainer(folder.id, {
                config: { ...configOf(folder), uidValidity: read.uidValidity }
            });
            current = await this.deps.client.getContainer(folder.id);
        }

        if (messages.length === 0) {
            return;
        }

        // Where the mark starts from — and **zero when the validity changed**, because the uids in
        // hand are from a mailbox that began counting again. Comparing them against the old mark
        // would leave it stuck above every uid the server now has, so the folder would re-read its
        // whole window on every pass for ever and never advance.
        const baseline = read.uidValidity === uidValidity ? (lastUid ?? 0) : 0;
        let highest = baseline;
        for (const message of messages) {
            try {
                await this.storeMessage(folder, message, path, account, index);
                highest = Math.max(highest, message.uid);
            } catch (error) {
                // A message that cannot be stored — a body the platform refuses, an attachment over
                // the size cap — must not block the ones behind it, and must not advance the mark
                // past itself either, so the next pass tries again.
                this.deps.logger.warn(`could not store message ${message.uid} in ${path}`, error);
                break;
            }
        }

        if (highest > baseline) {
            await this.deps.client.updateContainer(current.id, {
                config: { ...configOf(current), lastUid: highest }
            });
        }
    }

    /**
     * One message, filed where the account says it belongs — and the **only** writer that does it.
     *
     * Extracted from the folder pass so that mirror-on-demand (ADR 0062) files a mail exactly as the
     * poll does. A search result and a poll producing subtly different containers for the same mail
     * is the kind of divergence nobody notices until a thread has two copies of one message in it.
     *
     * Answers with the container for the **message**, which is what a caller who clicked on it wants
     * to open — not the thread it may have been filed into.
     */
    private async storeMessage(
        folder: Container,
        message: MailMessage,
        path: string,
        account: Container,
        index: AccountIndex
    ): Promise<Container> {
        const key = threadKeyOf(message);
        const thread = index.threads.get(key);
        if (thread) {
            // The conversation exists — here, or in whichever folder it started in. The mail goes into
            // it either way, and this folder gets a link when it is somewhere else.
            const stored = await this.storeIntoThread(thread, message, path, account);
            await this.fileHere(folder, thread, stored, index);
            return stored;
        }
        const lone = index.singles.get(key);
        if (!lone) {
            // Nothing of this conversation anywhere yet: the mail goes straight into the folder it
            // arrived in, and stays there unless somebody answers it.
            const created = await this.createMessage(folder, message, path, account, key);
            index.singles.set(key, created);
            return created;
        }
        if (textAt(lone, "messageId") === message.messageId) {
            // The same mail again — a re-read window, a pass that died partway, the one message filed
            // in two folders upstream, or somebody clicking a search result for a mail that is already
            // here. Its attachments are finished; nothing else is touched but the link that makes it
            // visible from this folder.
            await this.storeAttachments(lone, message);
            await this.fileHere(folder, lone, lone, index);
            return lone;
        }
        // The reply that turns a mail into a conversation. The thread is built where the *first* mail
        // is, which is where the conversation started.
        const promoted = await this.promote(lone, key);
        index.threads.set(key, promoted);
        index.singles.delete(key);
        const stored = await this.createMessage(promoted, message, path, account);
        await this.fileHere(folder, promoted, stored, index);
        return stored;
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
        let stored: string | undefined;
        /**
         * Chained onto whatever is running, and published **synchronously**.
         *
         * Awaiting the previous pass and then registering would leave a gap of one microtask in which
         * a poll sees an idle account, starts, and gets overwritten here — after which neither is in
         * the map and both are writing into the same folders. Chaining registers before anything can
         * look.
         *
         * The cost, stated: a poll arriving while this is in flight sees the map, waits for it and
         * returns — treating one message as a whole pass. It is a skipped poll, not a lost mail, and
         * the next one is a minute away.
         */
        const pass = (this.running.get(accountId) ?? Promise.resolve())
            .catch(() => undefined)
            .then(async () => {
                stored = await this.fetchAndStore(accountId, path, uid);
            });
        this.running.set(accountId, pass);
        try {
            await pass;
            return stored;
        } finally {
            if (this.running.get(accountId) === pass) {
                this.running.delete(accountId);
            }
        }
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
            const children: Container[] = [];
            for await (const child of this.deps.client.iterateChildren(accountId)) {
                children.push(child);
                if (child.type === "mail-folder" && textAt(child, "path") === path) {
                    folder = child;
                }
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
            const index = await this.indexAccount(children.filter((child) => child.type === "mail-folder"));
            if (!index.links.has(folder.id)) {
                index.links.set(folder.id, new Set());
            }
            const stored = await this.storeMessage(folder, message, path, account, index);
            return stored.id;
        } finally {
            await provider.close();
        }
    }

    /**
     * A message arriving in a conversation that already has a thread.
     *
     * **Resumable, not skippable.** Existence is checked by `messageId` — a mirror runs again after
     * every restart, and a mail that appeared twice would appear twice for good — but finding the
     * container is not a reason to stop: an earlier pass may have created the message and then failed
     * on its third attachment. Returning early there is how a mail keeps a missing attachment
     * permanently, since the next pass sees the message and leaves. So each piece is checked for
     * itself, and anything already there is left alone.
     */
    private async storeIntoThread(
        thread: Container,
        message: MailMessage,
        path: string,
        account: Container
    ): Promise<Container> {
        for await (const child of this.deps.client.iterateChildren(thread.id)) {
            if (textAt(child, "messageId") === message.messageId) {
                await this.storeAttachments(child, message);
                return child;
            }
        }
        return await this.createMessage(thread, message, path, account);
    }

    /**
     * This folder's own view of a mail that is filed somewhere else: a link, or nothing when the mail
     * is already here (ADR 0027).
     *
     * The link points at the **message**, not at the conversation holding it, because the folder is a
     * record of what the server put in it: a `Sent` folder whose rows were conversations would show
     * you the last thing the *other* person said under the heading "Sent". Opening one still lands in
     * the conversation — the reader walks up — so nothing is lost by pointing at the smaller thing.
     */
    private async fileHere(folder: Container, home: Container, target: Container, index: AccountIndex): Promise<void> {
        if (home.parentId === folder.id) {
            return;
        }
        const linked = index.links.get(folder.id) ?? new Set<string>();
        if (linked.has(target.id)) {
            return;
        }
        // No title: a link's title is its target's (§2.3), and a copy taken now is a copy that goes
        // stale the first time the subject is corrected.
        await this.deps.client.createContainer({
            type: "link",
            parentId: folder.id,
            title: "",
            linkTo: target.id
        });
        linked.add(target.id);
        index.links.set(folder.id, linked);
    }

    /**
     * A mail turning into a conversation: the thread it should have been in, with it moved inside.
     *
     * The thread is built **where the first mail is** — which since ADR 0027 need not be the folder the
     * reply arrived in: you send a mail, it is filed in `Sent`, and the answer lands in `INBOX`. The
     * conversation belongs where it started, and `INBOX` gets a link to the reply.
     *
     * The thread takes the **first** message's subject, not the reply's, for the same reason it always
     * did — a later "Re:" does not rename a conversation — and the mail is moved rather than copied so
     * that everything already pointing at it keeps pointing at it: an embed in somebody's notes, a
     * search hit, a link in a chat.
     */
    private async promote(lone: Container, key: string): Promise<Container> {
        if (!lone.parentId) {
            throw new Error("That message is not in a folder");
        }
        const thread = await this.deps.client.createContainer({
            type: "mail-thread",
            parentId: lone.parentId,
            title: lone.title,
            config: { threadKey: key }
        });
        await this.deps.client.moveContainer(lone.id, { parentId: thread.id });
        return thread;
    }

    /** One message: the container, its body, its HTML and its attachments. */
    private async createMessage(
        parent: Container,
        message: MailMessage,
        path: string,
        account: Container,
        threadKey?: string
    ): Promise<Container> {
        const config: MailMessageConfig = {
            uid: message.uid,
            path,
            messageId: message.messageId,
            from: message.from?.address ?? "",
            fromName: message.from?.name ?? "",
            to: message.to.map((address) => address.address),
            cc: message.cc.map((address) => address.address),
            date: message.date,
            seen: message.seen,
            hasAttachments: message.attachments.length > 0,
            preview: previewOf(message.markdown),
            threadKey: threadKey ?? threadKeyOf(message)
        };

        const container = await this.deps.client.createContainer({
            type: "mail-message",
            parentId: parent.id,
            title: message.subject,
            config: config as unknown as Record<string, unknown>
        });

        // The body goes through the platform, which writes it into the container's `document@1`
        // document as a full peer (ADR 0010). This is why a mirrored mail is searchable the moment it
        // lands and readable by the agent without this plugin running.
        await this.deps.client.writeContent(container.id, message.markdown, "replace");
        await this.storeHtml(container, message);
        await this.storeAttachments(container, message);
        await this.announce(container, message, path, account);
        return container;
    }

    /**
     * Tells the platform a mail arrived, so that workflows watching for one run (§8.2, ADR 0037).
     *
     * **After the body is written**, deliberately: the first thing a graph does with a mail is read
     * it, and a trigger fired before `writeContent` would hand a workflow a container whose text is
     * still empty. The attachments are stored first for the same reason.
     *
     * Addressed to the **account's owner**, which is who a mirrored mailbox belongs to. Deduplicated
     * on the account and the message id, because a mirror re-reads its window after every reconnect
     * and re-reports mails it has already seen — without a key, a reconnection loop would run every
     * matching workflow again over the same mail.
     *
     * A failure here is logged and swallowed. Mirroring the mail is the job; starting somebody's
     * workflow is a consequence of it, and a platform that is briefly unreachable must not leave the
     * mailbox unmirrored.
     */
    private async announce(
        container: Container,
        message: MailMessage,
        path: string,
        account: Container
    ): Promise<void> {
        try {
            await this.deps.client.fireTrigger({
                triggerId: "mail.received",
                userId: account.ownerId,
                containerId: container.id,
                payload: {
                    from: message.from?.address ?? "",
                    fromName: message.from?.name ?? "",
                    to: message.to.map((address) => address.address).join(", "),
                    subject: message.subject,
                    text: message.markdown,
                    receivedAt: message.date,
                    folder: path,
                    hasAttachments: message.attachments.length > 0
                },
                dedupeKey: `${account.id}:${message.messageId}`
            });
        } catch (error) {
            this.deps.logger.warn(`could not report a new mail to the platform`, error);
        }
    }

    /**
     * The one-time repair of folders mirrored before a lone mail was allowed to be a lone mail.
     *
     * Every message in them has a thread container of its own, and most of those threads will never
     * hold a second message. Left alone they would stay that way for ever — the promotion path above
     * only ever *adds* a level — so each folder walks its threads once, unwraps the ones holding a
     * single message, and records that it has done so. The flag is what keeps this from being a
     * listing per thread on every poll for the rest of the folder's life.
     *
     * A failure leaves the flag unset and the folder as it was, so the next pass tries again; nothing
     * downstream depends on the shape being uniform, because both shapes are ones the reader draws.
     */
    private async collapseSingles(folder: Container): Promise<Container> {
        if (configOf(folder).singlesCollapsed === true) {
            return folder;
        }
        try {
            const threads: Container[] = [];
            for await (const child of this.deps.client.iterateChildren(folder.id)) {
                if (child.type === "mail-thread") {
                    threads.push(child);
                }
            }
            for (const thread of threads) {
                const messages: Container[] = [];
                for await (const child of this.deps.client.iterateChildren(thread.id)) {
                    if (child.type === "mail-message") {
                        messages.push(child);
                    }
                }
                const only = messages.length === 1 ? messages[0] : undefined;
                if (!only) {
                    continue;
                }
                await this.deps.client.moveContainer(only.id, { parentId: folder.id });
                // The key moves with it: without one, the reply that arrives tomorrow cannot find
                // this mail, and the conversation starts again as a second entry in the folder.
                await this.deps.client.updateContainer(only.id, {
                    config: { ...configOf(only), threadKey: textAt(thread, "threadKey") ?? textAt(only, "messageId") }
                });
                await this.deps.client.deleteContainer(thread.id);
            }
            await this.deps.client.updateContainer(folder.id, {
                config: { ...configOf(folder), singlesCollapsed: true }
            });
            return await this.deps.client.getContainer(folder.id);
        } catch (error) {
            this.deps.logger.warn(`could not collapse the single-message threads of ${folder.title}`, error);
            return folder;
        }
    }

    /**
     * The sender's own HTML, kept beside the markdown so the reader can draw the mail as it was sent.
     *
     * Marked **unsafe**, like an attachment and for the same reason (§3.4): nobody here chose to
     * receive it, and it is a document written by a stranger. What that flag buys is at the other end
     * — the reader will not load anything remote out of it until a person says to.
     *
     * A failure is logged and swallowed rather than raised. The markdown is already stored by this
     * point, so a mail whose HTML could not be kept is a mail that reads as text — worse, but not
     * worth failing the pass for and re-fetching the whole message next time.
     */
    private async storeHtml(container: Container, message: MailMessage): Promise<void> {
        if (!message.html) {
            return;
        }
        try {
            const blob = await this.deps.client.uploadBlob(container.id, new TextEncoder().encode(message.html), {
                contentType: "text/html; charset=utf-8",
                safety: "unsafe"
            });
            await this.deps.client.updateContainer(container.id, {
                config: { ...configOf(container), htmlBlobId: blob.id }
            });
        } catch (error) {
            this.deps.logger.warn(`could not store the HTML of message ${message.uid}`, error);
        }
    }

    /** The attachments of one message, as File containers (§7.6). Anything already stored is skipped. */
    private async storeAttachments(container: Container, message: MailMessage): Promise<void> {
        if (message.attachments.length === 0) {
            return;
        }
        const stored = new Set<string>();
        for await (const child of this.deps.client.iterateChildren(container.id)) {
            stored.add(child.title);
        }

        for (const attachment of message.attachments) {
            if (stored.has(attachment.filename)) {
                continue;
            }
            const file = await this.deps.client.createContainer({
                type: "file",
                parentId: container.id,
                title: attachment.filename
            });
            const blob = await this.deps.client.uploadBlob(file.id, attachment.content, {
                contentType: attachment.contentType,
                // Nobody chose this file (§3.4). It is marked unsafe until a person says otherwise,
                // which is the one thing the file plugin's viewer asks before rendering it.
                safety: "unsafe"
            });
            await this.deps.client.updateContainer(file.id, {
                config: {
                    blobId: blob.id,
                    filename: attachment.filename,
                    contentType: attachment.contentType,
                    size: attachment.content.byteLength,
                    // What the body's `cid:` references point at. Only inline parts have one.
                    ...(attachment.cid ? { cid: attachment.cid } : {})
                }
            });
        }
    }
}
