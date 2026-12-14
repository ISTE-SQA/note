import { astToHtml, replaceShortcodes, toAst } from "@note/editor-model";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { createTransport } from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { randomUUID } from "node:crypto";
import { connect, type Socket } from "node:net";
import type {
    DraftCopy,
    DraftRemoval,
    FlagRead,
    FolderCursor,
    FolderRead,
    FolderUids,
    MailAccountSettings,
    MailFolder,
    MailFolderRole,
    MailMessage,
    MailProvider,
    MailSearchHit,
    OutgoingDraft,
    OutgoingMail,
    SentMail
} from "./provider.js";
import { draftCopiesToRemove, senderName } from "./provider.js";
import { toMessage } from "./parsed-mail.js";

/**
 * IMAP and SMTP behind {@link MailProvider}. The only file in the plugin that knows either
 * protocol exists.
 *
 * **The body becomes markdown at this edge** (`parsed-mail.ts`), and that is a deliberate placement.
 * A mail arrives as HTML written by anyone at all, or as flowed plain text, and everything above this
 * point — the mirror, the search index, the agent, the message view — wants one representation. Markdown is
 * the one the platform already knows how to store, project and search (`document@1`, ADR 0001), so
 * converting once at the edge means nothing further in owns a second content format.
 *
 * ## nodemailer's six advisories, and why this file is not on the wrong side of them
 *
 * **Taken on 2026-09-07: this is `nodemailer@10`, and the advisories below are history.** They were
 * against `<= 9.0.0`, and the fix was a semver major published 2026-09-04 — inside `.npmrc`'s
 * two-day cooldown, so for two days the reasoning that follows was the only thing standing between
 * this file and them. The upgrade was the small surface it promised to be: `createTransport` with
 * host/port/secure/auth/tls, `MailComposer(...).compile().build()`, and `sendMail({ raw, envelope })`,
 * all unchanged. Nothing else here touches the library.
 *
 * The reasoning is kept because it is the reasoning, not the version, that has to hold: a library
 * this file composes raw messages through will have advisories again.
 *
 * Checked one by one rather than assumed, because "audit is noisy" is how a real one gets
 * through. **Five of the six concerned an option this file never sets**: `envelope.size` (the envelope
 * here is `{ from, to }`), the transport's `name` option (unset, so no attacker-shaped EHLO), `List-*`
 * header comments (no `List-*` headers), `jsonTransport` (this is SMTP), and the OAuth2 token fetch
 * (authentication is `{ user, pass }` out of the sealed account settings).
 *
 * The sixth was the one to be careful about, because it names something this file **does** use: the
 * message-level `raw` option bypassing `disableFileAccess`/`disableUrlAccess`, giving arbitrary file
 * read and a full-response SSRF *in the delivered message*. It does not reach here, and the reason is
 * a property worth keeping: `raw` is always a Buffer this file composed a few lines earlier, never a
 * `{ path }` or `{ href }` for nodemailer to go and fetch. The same holds for every attachment —
 * `content` is `Buffer.from(...)`, never a path or a URL. **If either of those ever becomes a value
 * from outside, this comment is wrong and the upgrade is no longer optional.**
 */

/**
 * How many mailboxes one search may open.
 *
 * Not a performance tuning number: it is the bound between a search box and somebody else's IMAP
 * server. An account with a folder per year and a folder per project has dozens, and a search that
 * selected every one of them on every query is the sync-all path a mirror never takes,
 * arrived at through a different door.
 */
const maxSearchFolders = 8;

/** And how many hits are taken from each, so one broad match cannot fill the answer by itself. */
const perFolderHits = 10;

/**
 * Which mailboxes to try, in the order a person would look.
 *
 * The walk stops as soon as it has enough, so this is not cosmetic — it decides which folders go
 * unsearched when the cap bites. What arrived, what was sent, what was filed; then everything else in
 * the order the server lists it. The two nobody means when they search are last, because a match in
 * `Trash` is usually not the one being looked for.
 */
function orderedForSearch(folders: MailFolder[]): string[] {
    const rank = (folder: MailFolder): number => {
        switch (folder.specialUse) {
            case "inbox":
                return 0;
            case "sent":
                return 1;
            case "archive":
                return 2;
            case "junk":
                return 8;
            case "trash":
                return 9;
            default:
                return 4;
        }
    };
    return folders
        .filter((folder) => !folder.noSelect)
        .map((folder, index) => ({ folder, order: [rank(folder), index] as const }))
        .sort((left, right) => left.order[0] - right.order[0] || left.order[1] - right.order[1])
        .map((entry) => entry.folder.path);
}

/**
 * Whether `MAIL_TLS_INSECURE` is set: accept a self-signed certificate, and a submission server that
 * offers no `STARTTLS`, which is what a local test server looks like and nothing real should.
 *
 * **Refused in production**, the way the server refuses its development `AUTH_SECRET` outside
 * development: both switches exist so a laptop can run the stack, and either one left on in a
 * deployment hands the account's password to whoever sits on the path. Plugin services are deployed
 * with `NODE_ENV=production`, so that is the marker. The service
 * asks once at startup so a misconfigured pod never comes up, and every connection asks again so a
 * provider used outside the service cannot skip it.
 */
export function tlsInsecure(env: NodeJS.ProcessEnv = process.env): boolean {
    if (env.MAIL_TLS_INSECURE !== "true") {
        return false;
    }
    if (env.NODE_ENV === "production") {
        throw new Error(
            "MAIL_TLS_INSECURE=true is refused with NODE_ENV=production: it sends mail passwords over " +
                "connections that may be unencrypted or unauthenticated"
        );
    }
    return true;
}

/** What a read of recent mail asks the server for: a fetch range, its options, and the uids named in it. */
interface RecentRange {
    range: string;
    options: { uid?: boolean };
    asked: number[];
}

/**
 * The range a read of up to `limit` messages fetches: the oldest `limit` uids above `sinceUid` when
 * the read follows a mark, a window at the end of the `exists` messages otherwise. `undefined` when
 * nothing follows the mark.
 */
async function recentRange(
    client: ImapFlow,
    sinceUid: number | undefined,
    exists: number,
    limit: number
): Promise<RecentRange | undefined> {
    /*
     * Following on from a known uid takes the **oldest** `limit` of what is new.
     *
     * It took everything above the mark and kept the newest `limit`, and the mirror then moved
     * the mark to the highest uid it stored — so a burst of more than `limit` mails between two
     * passes lost all but its newest part for good: below the mark, so no later pass asked for
     * them, and above the oldest mail already here, so the history import never reached them
     * either. Taking the oldest part instead means the mark only moves over mail that was
     * fetched, and the rest arrives on the next pass. The uids come from a `SEARCH` first, so
     * a burst of a thousand is a list of numbers and `limit` bodies, not a thousand bodies.
     */
    let range: string;
    let options: { uid?: boolean } = {};
    /** The uids asked for by name, when this read follows a mark. Empty on a first visit. */
    let asked: number[] = [];
    if (sinceUid) {
        const found = await client.search({ uid: `${sinceUid + 1}:*` }, { uid: true });
        const wanted = (Array.isArray(found) ? found : [])
            .filter((uid) => uid > sinceUid)
            .sort((left, right) => left - right)
            .slice(0, limit);
        if (wanted.length === 0) {
            return undefined;
        }
        range = wanted.join(",");
        options = { uid: true };
        asked = wanted;
    } else {
        // A first visit asks for a window at the end, and never the whole folder.
        range = `${Math.max(1, exists - limit + 1)}:*`;
    }
    return { range, options, asked };
}

/**
 * A mail account over IMAP (imapflow): listing, fetching, searching and the flag and move writes the
 * mirror makes — over one connection, opened when first needed (again if it drops) and closed by `close`.
 */
export class ImapMailProvider implements MailProvider {
    private client: ImapFlow | undefined;

    /**
     * Where a folder-level failure goes.
     *
     * A search touches several mailboxes and any one of them may refuse — a permission, a folder that
     * has gone since it was listed — and none of that is a failed search. The provider has no logger
     * of its own, so the caller lends it one; without it the failures are silent, which is the right
     * default for a class that is also used in tests.
     */
    log: ((message: string, error?: unknown) => void) | undefined;

    constructor(private readonly settings: MailAccountSettings) {}

    private async connected(): Promise<ImapFlow> {
        if (this.client?.usable) {
            return this.client;
        }
        const client = new ImapFlow({
            host: this.settings.host,
            port: this.settings.port,
            secure: this.settings.secure,
            auth: { user: this.settings.username, pass: this.settings.password },
            // The library logs every command at info level otherwise, which for a mirror of several
            // folders is a wall of IMAP with the account's own mail in it.
            logger: false,
            // A test server has a self-signed certificate and a real one does not. Refusing the first
            // would mean no local development; accepting the second silently would be a hole, so the
            // decision is the deployment's to make and its default is strict.
            tls: { rejectUnauthorized: !tlsInsecure() },
            // Without TLS from the first byte, `STARTTLS` is required, not opportunistic: imapflow
            // otherwise logs in over plaintext when the capability list — itself read in the clear,
            // so anybody on the path can strip it — does not offer the upgrade (security review
            // 2026-12-14, L22; the SMTP side's `requireTLS` is the same rule). Left to imapflow's
            // default only under `MAIL_TLS_INSECURE`, for a local test server with no TLS at all.
            doSTARTTLS: this.settings.secure || tlsInsecure() ? undefined : true
        });
        await client.connect();
        this.client = client;
        return client;
    }

    /** Runs `work` on the connected client with `path` locked, and releases the lock however it ends. */
    private async withMailbox<T>(path: string, work: (client: ImapFlow) => Promise<T>): Promise<T> {
        const client = await this.connected();
        const lock = await client.getMailboxLock(path);
        try {
            return await work(client);
        } finally {
            lock.release();
        }
    }

    async listFolders(): Promise<MailFolder[]> {
        const client = await this.connected();
        const list = await client.list();
        return list.map((entry) => ({
            path: entry.path,
            name: entry.name,
            noSelect: entry.flags.has("\\Noselect"),
            specialUse: roleOf(entry.specialUse)
        }));
    }

    async fetchRecent(path: string, limit: number, cursor?: FolderCursor): Promise<FolderRead> {
        const client = await this.connected();
        const lock = await client.getMailboxLock(path);
        try {
            const mailbox = client.mailbox;
            if (!mailbox) {
                return { messages: [], uidValidity: cursor?.uidValidity ?? 0 };
            }
            // `uidValidity` is a 32-bit unsigned integer that imapflow hands over as a BigInt.
            const uidValidity = Number(mailbox.uidValidity ?? 0);
            const exists = mailbox.exists;
            if (exists === 0) {
                return { messages: [], uidValidity, exists };
            }

            // The mark is only usable if it was taken under the validity the server still reports.
            // When it was not, this folder is treated as one seen for the first time: the alternative
            // is asking for uids beyond the end of a mailbox that started counting again, which
            // returns nothing, for ever, without ever looking like a failure.
            const sinceUid = cursor && cursor.uidValidity === uidValidity ? cursor.uid : undefined;

            const picked = await recentRange(client, sinceUid, exists, limit);
            if (!picked) {
                return { messages: [], uidValidity, exists };
            }
            const { range, options, asked } = picked;

            const messages: MailMessage[] = [];
            /** What the server did answer about, so the caller can be told what it did not. */
            const answered = new Set<number>();
            for await (const message of client.fetch(range, { source: true, uid: true, flags: true }, options)) {
                if (!message.source) {
                    continue;
                }
                answered.add(message.uid);
                // A `uid:*` range answers with the last message when nothing is newer, so the
                // high-water mark has to be re-checked here rather than trusted from the range.
                if (sinceUid && message.uid <= sinceUid) {
                    continue;
                }
                messages.push(
                    toMessage(await simpleParser(message.source), message.uid, path, message.flags?.has("\\Seen"))
                );
            }
            // Oldest first: the mirror creates containers in this order, and a thread reads in the
            // order it happened.
            return {
                messages: messages.sort((left, right) => left.uid - right.uid).slice(-limit),
                uidValidity,
                exists,
                missed: asked.filter((uid) => !answered.has(uid))
            };
        } finally {
            lock.release();
        }
    }

    /**
     * Every uid the mailbox holds (ADR 0027).
     *
     * `SEARCH ALL`, which is the only IMAP command that answers "what is in here" without fetching
     * any of it. A hundred thousand mails is a list of a hundred thousand numbers, asked for **once**
     * at the start of an import and then walked from the end — the alternative, a search per page,
     * asks the same expensive question two thousand times.
     */
    async listUids(path: string): Promise<FolderUids> {
        return this.withMailbox(path, async (client): Promise<FolderUids> => {
            const mailbox = client.mailbox;
            const uidValidity = Number(mailbox ? (mailbox.uidValidity ?? 0) : 0);
            if (!mailbox || mailbox.exists === 0) {
                return { uids: [], uidValidity };
            }
            // `false` is what imapflow answers with when the mailbox went away underneath the lock.
            const found = await client.search({ all: true }, { uid: true });
            const uids = Array.isArray(found) ? [...found] : [];
            return { uids: uids.sort((left, right) => left - right), uidValidity };
        });
    }

    /**
     * One page of a backwards walk: exactly these uids, oldest first.
     *
     * A uid the server no longer has is simply missing from the answer — mail is deleted between the
     * listing and the page that reaches it, and that is a page of nineteen rather than an error.
     */
    async fetchUids(path: string, uids: number[]): Promise<MailMessage[]> {
        if (uids.length === 0) {
            return [];
        }
        const client = await this.connected();
        const lock = await client.getMailboxLock(path);
        try {
            const messages: MailMessage[] = [];
            for await (const message of client.fetch(uids, { source: true, uid: true, flags: true }, { uid: true })) {
                if (!message.source) {
                    continue;
                }
                messages.push(
                    toMessage(await simpleParser(message.source), message.uid, path, message.flags?.has("\\Seen"))
                );
            }
            return messages.sort((left, right) => left.uid - right.uid);
        } finally {
            lock.release();
        }
    }

    /**
     * What the server now says about the read state of mail this mirror already holds (ADR 0027).
     *
     * Two shapes, and which one runs is the server's choice rather than ours:
     *
     * - **With `CONDSTORE`** — RFC 7162, which every server worth mirroring has had for a decade —
     *   `changedSince` answers with only the messages whose flags have moved since the last pass.
     *   On a quiet mailbox that is an empty answer in one round trip, whatever the mailbox's size.
     * - **Without it**, the uids given are asked about directly, which is why the caller bounds that
     *   list to a window rather than handing over an entire imported history.
     *
     * `FLAGS` and nothing else: this must never fetch a body. It runs on every folder on every pass.
     */
    async fetchFlags(path: string, uids: number[], sinceModseq?: string): Promise<FlagRead> {
        return this.withMailbox(path, async (client): Promise<FlagRead> => {
            const mailbox = client.mailbox;
            const uidValidity = Number(mailbox ? (mailbox.uidValidity ?? 0) : 0);
            const highest = mailbox ? mailbox.highestModseq : undefined;
            const modseq = highest === undefined || highest === null ? undefined : String(highest);
            const seen = new Map<number, boolean>();
            if (!mailbox || uids.length === 0) {
                return { seen, uidValidity, ...(modseq ? { modseq } : {}) };
            }

            // Only when the mark was taken under the same validity — a rebuilt mailbox is one whose
            // modseq means nothing, and whose uids mean nothing either.
            const incremental = modseq !== undefined && sinceModseq !== undefined;
            const options = incremental
                ? { uid: true, changedSince: BigInt(sinceModseq) }
                : ({ uid: true } as { uid: true });
            for await (const message of client.fetch(uids, { flags: true, uid: true }, options)) {
                seen.set(message.uid, message.flags?.has("\\Seen") ?? false);
            }
            return { seen, uidValidity, ...(modseq ? { modseq } : {}) };
        });
    }

    /**
     * One message, by mailbox and uid — what mirror-on-demand fetches when a search hit is clicked
     * (ADR 0062).
     *
     * `undefined` rather than an error when it is not there: between the search and the click the mail
     * may have been deleted, moved, or had its `UIDVALIDITY` reset underneath it. All three mean the
     * same thing to the person who clicked, and none of them is this plugin failing.
     */
    async fetchOne(path: string, uid: number): Promise<MailMessage | undefined> {
        const client = await this.connected();
        const lock = await client.getMailboxLock(path);
        try {
            const message = await client.fetchOne(String(uid), { source: true, uid: true, flags: true }, { uid: true });
            if (!message || !message.source) {
                return undefined;
            }
            return toMessage(await simpleParser(message.source), message.uid, path, message.flags?.has("\\Seen"));
        } finally {
            lock.release();
        }
    }

    /**
     * `SEARCH TEXT`, folder by folder, bounded at both ends (ADR 0062).
     *
     * IMAP has no cross-mailbox search — `SEARCH` runs against the selected mailbox and nothing else —
     * so this is a lock, a search and a fetch per folder, and the whole design is about how few of
     * those to do. Two bounds:
     *
     * - **how many mailboxes are opened at all** ({@link maxSearchFolders}), which is what stops a
     *   server with two hundred archive folders being walked on somebody's keystroke;
     * - **how many hits are taken from each** ({@link perFolderHits}), because a query like "invoice"
     *   matches half a mailbox and the reader is going to look at the first few.
     *
     * The order the folders are tried in is the order a person would: what arrived, what they sent,
     * what they filed, then everything else. That matters because the walk stops early once it has
     * enough, so the cap decides *which* mailboxes go unsearched.
     *
     * `TEXT` rather than `SUBJECT` or `BODY`: it is headers *and* body, which is what somebody typing
     * into a search box means, and it is the server's own index doing the work.
     */
    async search(query: string, options: { limit: number; folder?: string }): Promise<MailSearchHit[]> {
        const terms = query.trim();
        if (!terms) {
            return [];
        }
        const client = await this.connected();
        const folders = options.folder
            ? [options.folder]
            : orderedForSearch(await this.listFolders()).slice(0, maxSearchFolders);

        const hits: MailSearchHit[] = [];
        for (const path of folders) {
            if (hits.length >= options.limit) {
                break;
            }
            let lock;
            try {
                lock = await client.getMailboxLock(path);
            } catch (error) {
                // A mailbox that will not open — permissions, a folder that has gone — is one folder's
                // worth of nothing, not a failed search.
                this.log?.(`could not open ${path} to search it`, error);
                continue;
            }
            try {
                const found = await client.search({ text: terms }, { uid: true });
                if (!found || found.length === 0) {
                    continue;
                }
                // The newest, which is the end: uids ascend with arrival. A folder of four hundred
                // matches contributes its most recent handful and the rest stay on the server.
                const newest = [...found].sort((left, right) => left - right).slice(-perFolderHits);
                for await (const message of client.fetch(newest, { envelope: true, uid: true }, { uid: true })) {
                    const envelope = message.envelope;
                    const sender = envelope?.from?.[0];
                    hits.push({
                        path,
                        uid: message.uid,
                        messageId: envelope?.messageId ?? `${path}:${message.uid}`,
                        subject: envelope?.subject ?? "(no subject)",
                        from: sender?.name || sender?.address || "",
                        fromAddress: sender?.address ?? "",
                        date: envelopeDate(envelope?.date)
                    });
                }
            } catch (error) {
                this.log?.(`could not search ${path}`, error);
            } finally {
                lock.release();
            }
        }

        // Newest first across everything that was searched. The folders were tried in a useful order,
        // but within the answer the reader wants recency, not mailbox order.
        return hits.sort((left, right) => Date.parse(right.date) - Date.parse(left.date)).slice(0, options.limit);
    }

    /**
     * `STORE +FLAGS (\Seen)`, for the uids given and no others.
     *
     * The lock is taken read-write, which is the default and the point: `fetchRecent` could just as
     * well run against a mailbox opened read-only, and this is the one call in the plugin that cannot.
     * A server that has given us the folder in `EXAMINE` mode answers a store with a `NO`, which
     * arrives here as a rejection rather than as a mail that quietly stays bold.
     */
    async markSeen(path: string, uids: number[]): Promise<void> {
        if (uids.length === 0) {
            return;
        }
        await this.withMailbox(path, (client) => client.messageFlagsAdd(uids.join(","), ["\\Seen"], { uid: true }));
    }

    /** `UID MOVE` where the server has it; imapflow falls back to copy and expunge where it does not. */
    async moveMessages(path: string, uids: number[], destination: string): Promise<void> {
        if (uids.length === 0 || path === destination) {
            return;
        }
        await this.withMailbox(path, (client) => client.messageMove(uids.join(","), destination, { uid: true }));
    }

    async deleteMessages(path: string, uids: number[]): Promise<void> {
        if (uids.length === 0) {
            return;
        }
        await this.withMailbox(path, (client) => client.messageDelete(uids.join(","), { uid: true }));
    }

    async emptyFolder(path: string): Promise<void> {
        const client = await this.connected();
        const lock = await client.getMailboxLock(path);
        try {
            if (client.mailbox && client.mailbox.exists > 0) {
                await client.messageDelete("1:*");
            }
        } finally {
            lock.release();
        }
    }

    /**
     * Composed the way {@link send} composes, so a draft opened in another client reads as the mail it
     * will be — then appended, and the older copies found by `Message-ID` and removed.
     *
     * The uid is the append's where the server has `UIDPLUS`, and the newest copy the search finds where
     * it has not.
     */
    async saveDraft(path: string, draft: OutgoingDraft): Promise<{ uid: number | undefined }> {
        const client = await this.connected();
        const raw = await new MailComposer({
            from: this.sender(draft.fromName),
            to: draft.to,
            cc: draft.cc.length > 0 ? draft.cc : undefined,
            subject: draft.subject,
            // The HTML part draws `:tada:` as 🎉 through the projection; the plain part says the same.
            text: replaceShortcodes(draft.markdown),
            html: htmlOf(draft.markdown),
            messageId: draft.messageId,
            inReplyTo: draft.inReplyTo,
            references: draft.references
        })
            .compile()
            .build();
        const appended = await client.append(path, raw, ["\\Draft", "\\Seen"]);
        return this.withMailbox(path, async (locked) => {
            // Only exact `\Draft` copies of this id: the search alone matches substrings (see
            // `draftCopiesToRemove`), and the id is whatever the draft's config says.
            const copies = await draftCopiesOf(locked, draft.messageId);
            const verdict = draftCopiesToRemove(copies, draft.messageId);
            const ours = verdict.removed;
            const uid =
                appended !== false && appended.uid ? appended.uid : ours.length > 0 ? Math.max(...ours) : undefined;
            const older = ours.filter((copy) => copy !== uid);
            if (verdict.refused) {
                this.log?.(`saved the draft ${draft.messageId} and removed no older copy: ${verdict.refused}`);
            } else if (older.length > 0) {
                await locked.messageDelete(older.join(","), { uid: true });
            }
            return { uid };
        });
    }

    async removeDraft(path: string, messageId: string): Promise<DraftRemoval> {
        return this.withMailbox(path, async (client) => {
            const verdict = draftCopiesToRemove(await draftCopiesOf(client, messageId), messageId);
            if (verdict.removed.length > 0) {
                await client.messageDelete(verdict.removed.join(","), { uid: true });
            }
            return verdict;
        });
    }

    /**
     * The `From` line: the address, and a name beside it — the account's own, else whoever is sending.
     * Without one a recipient's client labels the mail with the address, and quotes it twice.
     */
    private sender(fallback: string | undefined): string | { name: string; address: string } {
        const address = this.settings.address || this.settings.username;
        const name = this.settings.name || senderName(fallback);
        return name ? { name, address } : address;
    }

    /**
     * Sends, as **mail-safe HTML** plus a plain-text alternative, and files the copy.
     *
     * The HTML comes from the platform's own markdown-to-HTML projection — the same one the clipboard
     * uses, which is pure and therefore runs here in Node with no DOM. That matters more than it
     * sounds: a reply written in the document editor arrives at the far end as the document said,
     * rather than as a second renderer's opinion of it, and there is one implementation to be wrong.
     *
     * **The message is built once and then used twice.** Nodemailer would happily compose it again for
     * the copy, but a second composition is a second `Message-ID`, a second boundary and a second set
     * of dates — so the record in `Sent` would be a mail that resembles the one that was sent rather
     * than being it. Composing to MIME here and handing the same bytes to SMTP and to `APPEND` makes
     * the copy exact, which is the whole point of keeping one.
     *
     * **The `APPEND` is not optional and not fatal.** SMTP tells nobody at this end that a mail
     * existed; the copy in `Sent` is the only record, and every other client reads it from there. But
     * a server that refuses the append has still *delivered* the mail, and reporting that as a failure
     * would invite somebody to send it a second time — so it is logged by the caller and the send
     * stands.
     *
     * What is deliberately *not* here: turning embeds into anything. The composer does that — a table
     * or a picture arrives already written into `html`, its pictures as attachments with a `cid`, and
     * everything else as an exported file (ADR 0025).
     *
     * `messageId` is the id a courier chose when it accepted the mail, so every attempt carries one;
     * `onSubmitted` runs the moment the SMTP server has taken it, before the copy is filed — the
     * point after which the mail must never be submitted again (`courier.ts`).
     */
    async send(
        message: OutgoingMail,
        options: { messageId?: string; onSubmitted?: () => Promise<void>; signal?: AbortSignal } = {}
    ): Promise<SentMail> {
        const from = this.settings.address || this.settings.username;
        // Ours rather than nodemailer's, because the mirror will read this mail back off the server in
        // a minute and has to recognise it: `Message-ID` is what a conversation is keyed on, and the
        // one the far end quotes in its reply.
        const messageId = options.messageId ?? mintMessageId(from);
        const raw = await new MailComposer({
            from: this.sender(message.fromName),
            to: message.to,
            cc: message.cc.length > 0 ? message.cc : undefined,
            subject: message.subject,
            text: replaceShortcodes(message.markdown),
            html: htmlOf(message.markdown, message.html),
            messageId,
            // Nodemailer builds the alternative part and the `method=` parameter from this; a
            // hand-assembled one is how invitations end up unreadable in exactly one client.
            icalEvent: message.invitation
                ? { method: message.invitation.method, filename: "invite.ics", content: message.invitation.ics }
                : undefined,
            inReplyTo: message.inReplyTo,
            references: message.references,
            attachments: message.attachments?.map((attachment) => ({
                filename: attachment.filename,
                contentType: attachment.contentType,
                content: Buffer.from(attachment.content),
                // Named by the body, so shown in it: nodemailer puts these in a `multipart/related`.
                ...(attachment.cid ? { cid: attachment.cid, contentDisposition: "inline" as const } : {})
            }))
        })
            .compile()
            .build();

        await this.transmit(raw, { from, to: [...message.to, ...message.cc] }, options.signal);
        await options.onSubmitted?.();

        try {
            return { messageId, appended: await this.fileCopy(raw) };
        } catch (error) {
            // Reported, never raised. The mail has left; a rejection here would tell the person it did
            // not, and the next thing anybody does about that is send it again.
            return { messageId, appendError: error instanceof Error ? error.message : String(error) };
        }
    }

    /**
     * Which of TLS's two shapes this account's server was last reached with, once one of them worked.
     *
     * Held here rather than written back to the account: which handshake a server wants is a property
     * of the connection, and editing somebody's configuration behind them — from a service, while they
     * are looking at the form — is not this file's to do. Remembering it costs nothing and means the
     * wasted attempt below happens once per service rather than once per mail.
     */
    private implicitTls: boolean | undefined;

    /**
     * Hands the composed bytes to the SMTP server, over whichever of TLS's two shapes it speaks.
     *
     * A submission port takes TLS one of two ways and they are not interchangeable: 465 expects the
     * handshake **first**, while 587 expects a plaintext conversation upgraded by `STARTTLS`. Choosing
     * the wrong one is the commonest mistake in a mail setup — "SMTP over TLS" reads like a question
     * about whether the connection is encrypted, when both of them are — and what it produces says
     * nothing about ports. A handshake against 587 reads the server's `220 … ESMTP` greeting as a TLS
     * record and dies with OpenSSL's `wrong version number`; a plaintext greeting never arrives on 465,
     * because the server is waiting for a ClientHello, so the connection dies on the greeting timeout.
     * Neither names the checkbox that caused it, and the second attempt of the day looks identical.
     *
     * So a mismatch is corrected rather than reported. **Only at the connection stage**, and that is
     * the property which makes a retry safe rather than reckless: `command: "CONN"` means the greeting
     * was never completed, so no envelope was offered and no `DATA` was sent, and the far end holds
     * nothing that a second attempt could deliver twice. Every later failure — a refused recipient, a
     * connection dropped mid-body — is raised untouched, because a mail that *may* have arrived must
     * never be sent again ({@link send}'s reasoning about the `Sent` copy, for the same reason).
     */
    private async transmit(raw: Buffer, envelope: { from: string; to: string[] }, signal?: AbortSignal): Promise<void> {
        const preferred = this.implicitTls ?? this.settings.smtpSecure;
        try {
            signal?.throwIfAborted();
            await this.transmitOver(raw, envelope, preferred, signal);
            this.implicitTls = preferred;
            return;
        } catch (error) {
            if (!isTlsShapeMismatch(error, preferred)) {
                throw error;
            }
            const wanted = preferred ? "STARTTLS" : "TLS from the first byte";
            this.log?.(
                `${this.settings.smtpHost}:${this.settings.smtpPort} wants ${wanted}, not what this account asks ` +
                    `for; sending that way instead. Switch this account's "Implicit TLS (port 465)" ` +
                    `${preferred ? "off" : "on"} to save the failed attempt.`
            );
        }
        signal?.throwIfAborted();
        await this.transmitOver(raw, envelope, !preferred, signal);
        this.implicitTls = !preferred;
    }

    /**
     * One attempt at submission, with TLS taken the given way.
     *
     * **`requireTLS` whenever TLS is not implicit.** Without `secure`, nodemailer upgrades when the
     * server offers `STARTTLS` and otherwise carries on in the clear, authenticating on the plaintext
     * socket — so anybody between this pod and a real submission server could strip `STARTTLS` from the
     * `EHLO` answer and read the account's password. That used to be refused only on the path this
     * file corrected to STARTTLS, and left alone for an account that asked for STARTTLS itself, which
     * is the default for every port but 465. Now a server that offers no `STARTTLS` is refused before
     * `AUTH`, whichever way the account came to be on STARTTLS.
     *
     * `MAIL_TLS_INSECURE` lifts it, as it lifts the certificate check, and for the same reason: a
     * server on this machine with a self-signed certificate and no `STARTTLS` (GreenMail's plain port)
     * is the one place where there is nothing to protect. {@link tlsInsecure} refuses it in production.
     */
    private async transmitOver(
        raw: Buffer,
        envelope: { from: string; to: string[] },
        implicitTls: boolean,
        signal?: AbortSignal
    ): Promise<void> {
        /**
         * The socket, so a person pressing Stop (`courier.ts`) can end an attempt that is stuck
         * reaching a server that does not answer — which is where a send spends its time when it
         * fails slowly. Closing it before the body's final `.` delivers nothing, by SMTP's own rule.
         */
        let held: Socket | undefined;
        const stop = (): void => {
            held?.destroy(new Error("Stopped by the sender."));
        };
        signal?.addEventListener("abort", stop, { once: true });
        const transport = createTransport({
            host: this.settings.smtpHost,
            port: this.settings.smtpPort,
            secure: implicitTls,
            requireTLS: !implicitTls && !tlsInsecure(),
            // A server that offers no authentication — the local test one — must not be sent
            // credentials, and a real one must.
            ...(this.settings.password ? { auth: { user: this.settings.username, pass: this.settings.password } } : {}),
            tls: { rejectUnauthorized: !tlsInsecure() },
            /**
             * Dialled by Node, not by nodemailer. nodemailer resolves the host itself and connects to
             * a random one of its addresses, and in a pod with an IPv6 interface and no IPv6 route
             * every send failed with `ENETUNREACH` on the AAAA address, while the A address answered
             * from the same pod (2026-09-15). IMAP, which connects through `net.connect`, was fine all
             * along; `autoSelectFamily` is that same happy-eyeballs dial. nodemailer still does
             * STARTTLS, or TLS for `secure`, on this socket, checked against the host name.
             */
            getSocket: (_options, callback) => {
                dialSmtp(this.settings.smtpHost, this.settings.smtpPort).then(
                    (connection) => {
                        if (signal?.aborted) {
                            connection.destroy();
                            callback(new Error("Stopped by the sender."));
                            return;
                        }
                        held = connection;
                        callback(null, { connection });
                    },
                    (error: Error) => callback(error)
                );
            }
        });
        try {
            // The envelope has to be spelled out beside a raw message: nodemailer builds one from the
            // fields it composed, and there are none here for it to read.
            await transport.sendMail({ raw, envelope });
        } finally {
            signal?.removeEventListener("abort", stop);
            transport.close();
        }
    }

    /**
     * The copy in `Sent`, appended and flagged read.
     *
     * `\Seen` because you wrote it: a folder of your own mail arriving in bold, every one of them
     * asking to be marked as read, is a mail client telling you about your own outbox.
     *
     * The folder is the one the server says is for this (`\Sent`), and if the account has none, one is
     * created — a mailbox with nowhere to file sent mail is a mailbox nobody has sent from yet, not a
     * mailbox that has refused. What comes back is the uid, when the server supports `UIDPLUS`, which
     * is only ever used for logging: the mirror reads this folder like any other and finds the message
     * on its own.
     */
    private async fileCopy(raw: Buffer): Promise<SentMail["appended"]> {
        const client = await this.connected();
        const path = await this.sentPath();
        const appended = await client.append(path, raw, ["\\Seen"]);
        return { path, uid: appended === false ? undefined : appended.uid };
    }

    /** Where this account files sent mail: what the server says, what it is usually called, or a new one. */
    private async sentPath(): Promise<string> {
        const folders = await this.listFolders();
        const declared = folders.find((folder) => folder.specialUse === "sent");
        if (declared) {
            return declared.path;
        }
        // imapflow already matches the localised names it knows, so reaching this means the account
        // genuinely has no sent folder. `Sent` is the name every client creates and every client
        // recognises afterwards.
        const created = await this.connected().then((client) => client.mailboxCreate("Sent").catch(() => undefined));
        return created?.path ?? "Sent";
    }

    async close(): Promise<void> {
        const client = this.client;
        this.client = undefined;
        if (client?.usable) {
            // best-effort: the connection is being dropped either way, and a refused LOGOUT changes nothing.
            await client.logout().catch(() => undefined);
        }
    }
}

/**
 * The body as a mail client will see it: the platform's own markdown-to-HTML projection, wrapped in
 * the smallest document that renders sensibly everywhere.
 *
 * Using the platform's projection rather than a second renderer here is the point — a reply written
 * in the document editor arrives as the document said, and there is one implementation to be wrong.
 * The wrapper is one inline `style` and nothing else, because mail clients strip stylesheets, rewrite
 * classes and disagree about nearly everything else; producing less is producing something more
 * likely to arrive looking as it left.
 */
function htmlOf(markdown: string, html?: string): string {
    const body = html ?? astToHtml(toAst(markdown));
    return `<!doctype html><html><body style="font-family:sans-serif;font-size:14px;line-height:1.5">${body}</body></html>`;
}

/** A fresh `Message-ID` on the sender's own domain. */
export function mintMessageId(from: string): string {
    return `<${randomUUID()}@${domainOf(from)}>`;
}

/**
 * Whether a failed connection is the one failure worth trying the other way round.
 *
 * Both shapes of it are the server's first bytes being read by something expecting the other protocol,
 * and both happen before the conversation has begun. Matched on nodemailer's own `code` **and**
 * `command` rather than on the message alone: `CONN` is what says nothing was offered to the server
 * yet, so an error raised from any later stage — where a retry could deliver a mail twice — cannot
 * reach the fallback however its text reads.
 */
function isTlsShapeMismatch(error: unknown, implicitTls: boolean): boolean {
    if (!(error instanceof Error)) {
        return false;
    }
    const { code, command } = error as Error & { code?: string; command?: string };
    if (command !== "CONN") {
        return false;
    }
    return implicitTls
        ? // A handshake sent to a server that answered `220 …`: OpenSSL reads the greeting as a record
          // header, and the version it finds in it is the letters of the word.
          code === "ESOCKET" && /wrong version number/i.test(error.message)
        : // A plaintext greeting that never comes, because the server is waiting for a ClientHello.
          code === "ETIMEDOUT" && /greeting never received/i.test(error.message);
}

/** Long enough for a slow server, short enough that a send nobody can reach does not hang the composer. */
const smtpDialTimeoutMs = 30_000;

/**
 * A plain TCP connection to the SMTP server, over whichever address family actually answers.
 *
 * Settles once: an error after the connection is made belongs to nodemailer, which listens on the
 * socket from then on.
 */
function dialSmtp(host: string, port: number): Promise<Socket> {
    return new Promise((resolve, reject) => {
        const socket = connect({ host, port, autoSelectFamily: true });
        const fail = (error: Error): void => {
            socket.destroy();
            reject(error);
        };
        const timer = setTimeout(
            // Marked as nodemailer marks its own: a connection that never opened offered nothing, and
            // the courier tries such a mail again (`courier.ts`).
            () =>
                fail(
                    Object.assign(new Error(`Could not reach ${host}:${port} within ${smtpDialTimeoutMs / 1000}s`), {
                        timeoutType: "CONNECT_TIMEOUT"
                    })
                ),
            smtpDialTimeoutMs
        );
        socket.once("error", fail);
        socket.once("connect", () => {
            clearTimeout(timer);
            socket.removeListener("error", fail);
            resolve(socket);
        });
    });
}

/**
 * A folder's declared purpose, as one of the words the rest of the plugin uses.
 *
 * imapflow answers with the IMAP flag (`\Sent`) when the server supports `SPECIAL-USE` **and** with
 * one it inferred from the name when it does not, which is why nothing above this line has to know
 * that `Gesendete Objekte` is a sent folder.
 */
function roleOf(specialUse: string | undefined): MailFolderRole | undefined {
    switch (specialUse) {
        case "\\Inbox":
            return "inbox";
        case "\\Sent":
            return "sent";
        case "\\Drafts":
            return "drafts";
        case "\\Junk":
            return "junk";
        case "\\Trash":
            return "trash";
        case "\\Archive":
            return "archive";
        default:
            return undefined;
    }
}

/**
 * The messages in the selected mailbox whose `Message-ID` header contains `messageId`, with the exact
 * id and the `\Draft` flag of each — what {@link draftCopiesToRemove} decides on. The mailbox must be
 * locked by the caller.
 */
async function draftCopiesOf(client: ImapFlow, messageId: string): Promise<DraftCopy[]> {
    const found = await client.search({ header: { "message-id": messageId } }, { uid: true });
    if (!Array.isArray(found) || found.length === 0) {
        return [];
    }
    const copies: DraftCopy[] = [];
    for await (const message of client.fetch(
        found.join(","),
        { envelope: true, flags: true, uid: true },
        { uid: true }
    )) {
        copies.push({
            uid: message.uid,
            messageId: message.envelope?.messageId?.trim() ?? "",
            draft: message.flags?.has("\\Draft") === true
        });
    }
    return copies;
}

/** The right-hand side of the account's own address, for a `Message-ID` that looks like it belongs. */
function domainOf(address: string): string {
    return address.split("@")[1]?.trim() || "note.local";
}

/**
 * A search hit's date as ISO text, whatever imapflow made of the header.
 *
 * imapflow hands back the header's raw string when it cannot parse it — its types have said so since
 * 2.0 — and calling `toISOString` on that threw inside the loop, which the `catch` around it turned
 * into the rest of the folder's hits quietly disappearing because one message had a malformed `Date`.
 */
function envelopeDate(date: Date | string | undefined): string {
    const parsed = typeof date === "string" ? new Date(date) : date;
    return parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : new Date(0).toISOString();
}
