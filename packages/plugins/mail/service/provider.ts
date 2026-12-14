/**
 * What the rest of the mail plugin knows about a mailbox.
 *
 * Nothing above this interface names IMAP, SMTP, or any library. That is the whole of the decision:
 * IMAP is what works against Uni Stuttgart's Exchange today and against every other server that
 * matters, and EWS, Graph or JMAP can be added later as another implementation of this file rather
 * than as a second mirror.
 *
 * The shapes below are deliberately plain data — no library types leak through — so that the mirror
 * can be tested against a fake provider with no server at all.
 */

export interface MailAddress {
    name: string;
    address: string;
}

export interface MailFolder {
    /** The server's own path, e.g. `INBOX.Sent`. Stable, and what the mirror keys on. */
    path: string;
    /** The last segment, for display. */
    name: string;
    /** True for a folder that cannot hold messages, only other folders. */
    noSelect: boolean;
    /**
     * What the server says this folder is *for* — `\Sent`, `\Drafts`, `\Junk`, `\Trash`, `\Archive`,
     * or absent for an ordinary one.
     *
     * It is the only reliable way to find the Sent folder, and finding it is what makes a mail you
     * sent something you can look at afterwards. The name will not do: it is `Sent`, `Sent Items`,
     * `Gesendet`, `INBOX.Sent` or whatever the person who set the account up called it, and guessing
     * wrong means quietly filing the record of everything you send into a folder of its own that no
     * other client will ever show you.
     */
    specialUse?: MailFolderRole;
}

/**
 * The roles a mirrored folder can have, as the mirror records them on the container (`config.role`).
 *
 * Stored because the account view's rail is built from them: "Inbox, Sent, Drafts" is three folders
 * picked out of a list that also holds Junk, Trash and whatever else the account has, and picking them
 * out by title is the same guess this exists to avoid.
 */
export type MailFolderRole = "inbox" | "sent" | "drafts" | "junk" | "trash" | "archive";

/** What the platform learns about a mail once it has gone. */
export interface SentMail {
    /** The `Message-ID` it went out with — the key its replies will thread on. */
    messageId: string;
    /**
     * Where the copy was filed upstream, when it could be. Absent means the mail was sent and the
     * server would not take a copy of it, which is worth saying out loud rather than pretending.
     */
    appended?: { path: string; uid?: number };
    /** Why there is no copy, when there is not. Reported rather than raised: the mail did go. */
    appendError?: string;
}

export interface MailAttachment {
    filename: string;
    contentType: string;
    content: Uint8Array;
    /**
     * The `Content-ID` of a part the body refers to with `cid:`, when it has one — a logo in a
     * signature, the images of a newsletter. Kept because without it the reader has bytes and markup
     * that name each other and no way to tell which is which, and every inline image in every mail
     * draws as a broken one.
     */
    cid?: string;
}

export interface MailMessage {
    /** Unique within a folder, and ascending: the mirror's high-water mark. */
    uid: number;
    messageId: string;
    inReplyTo: string | undefined;
    /** Oldest first, as the header has them. */
    references: string[];
    subject: string;
    from: MailAddress | undefined;
    to: MailAddress[];
    cc: MailAddress[];
    /** ISO 8601. */
    date: string;
    /** The body as markdown — see `imap.ts` for why the conversion happens this far down. */
    markdown: string;
    /**
     * The body as the sender wrote it, when they wrote HTML. Kept **beside** the markdown, never
     * instead of it: the markdown is what the platform stores, indexes and lets the agent read, and
     * this is what the reader draws so that a mail looks like the mail that was sent.
     *
     * Undefined for a plain-text mail, which has nothing more faithful than the text it already is.
     */
    html: string | undefined;
    attachments: MailAttachment[];
    seen: boolean;
}

export interface OutgoingMail {
    to: string[];
    cc: string[];
    subject: string;
    /** Markdown, rendered to mail-safe HTML by the provider. */
    markdown: string;
    /**
     * The HTML body, when the sender already has one — a draft whose tables and pictures were written
     * into it (ADR 0025). The provider wraps it; omitted means it is rendered from `markdown`.
     */
    html?: string | undefined;
    /**
     * Files that go out with it — what a forward carries. Read from the platform by the service, not
     * uploaded by the browser: the bytes are already stored, and sending a mail should not mean
     * shipping its attachments up the wire a second time from the machine that is only asking.
     */
    attachments?: MailAttachment[];
    /**
     * An iCalendar payload to carry as `text/calendar` (RFC 6047), which is what makes a mail an
     * *invitation* rather than a mail with a file on it: every mail client that knows about
     * appointments reads this part and offers to answer it.
     */
    invitation?: { method: string; ics: string } | undefined;
    /** Set when this is a reply: the `Message-ID` it answers, so threading survives at the far end. */
    inReplyTo?: string | undefined;
    references?: string[] | undefined;
    /** The name beside the address when the account has none of its own ({@link MailAccountSettings.name}). */
    fromName?: string | undefined;
}

/**
 * Where the mirror got to in a folder, and what that position is worth.
 *
 * A uid means nothing on its own. IMAP promises that uids ascend and are never reused **for as long
 * as `UIDVALIDITY` stays the same**, and a server is entitled to change it whenever the mailbox is
 * rebuilt, restored from backup, or — as the development GreenMail does — restarted. When it changes,
 * every uid the mirror has starts again from 1, so "give me everything after 7" asks for mail that
 * does not exist yet and the mirror goes quiet: not an error, no warning, simply no new mail, for
 * ever.
 */
export interface FolderCursor {
    uid: number;
    uidValidity: number;
}

export interface FolderRead {
    messages: MailMessage[];
    /** What the server says now. Stored with the mark, and compared against it on the next pass. */
    uidValidity: number;
    /**
     * How many messages the folder holds on the server, whatever was fetched. What "empty" means when
     * the mirror decides whether to hide a folder (ADR 0155). Optional so a provider that cannot say
     * leaves every folder shown.
     */
    exists?: number;
    /**
     * Uids this read asked the server for by name and got nothing usable back for.
     *
     * A `FETCH` of an explicit uid set does not have to answer about every uid in it: one expunged
     * between the `SEARCH` and the `FETCH` is simply absent, and one the server cannot render comes
     * back with no `source`. Both used to be dropped in silence while the mark moved to the highest
     * uid that *did* arrive — so a single mail vanished from the middle of a folder with nothing in
     * the log and both ends of the folder in order. The mirror says so now, and the reconcile pass
     * is what actually goes back for them.
     *
     * Empty on a first visit, which asks by sequence number and has no set to compare against.
     */
    missed?: number[];
}

/**
 * Everything a mailbox holds, as numbers.
 *
 * One `SEARCH ALL` — a few hundred kilobytes for a mailbox of a hundred thousand, and the only way to
 * page *backwards* through one exactly. Asked once at the start of a whole-history import and then
 * walked from the end, so the import costs one of these and a paced fetch per page rather than a
 * search per page (ADR 0027).
 */
export interface FolderUids {
    /** Ascending. Sparse: a uid is not an index, and mail is deleted. */
    uids: number[];
    uidValidity: number;
}

/**
 * What the server says about the `\Seen` flag of the mail this mirror already holds.
 *
 * The inbound half of read state (ADR 0027). `seen` carries only what was asked about — or, where the
 * server has `CONDSTORE`, only what has changed since `modseq`, which is the difference between one
 * cheap request per folder per pass and one that grows with the mailbox.
 */
export interface FlagRead {
    /** uid → whether the server calls it read. */
    seen: Map<number, boolean>;
    uidValidity: number;
    /**
     * The mailbox's `HIGHESTMODSEQ`, as a decimal string — it is a 63-bit counter and arrives as a
     * BigInt. Absent when the server has no `CONDSTORE`, which is the signal to ask by uid instead.
     */
    modseq?: string;
}

export interface MailProvider {
    listFolders(): Promise<MailFolder[]>;
    /**
     * The most recent messages in a folder, oldest first.
     *
     * `cursor` is the mirror's high-water mark **and** the uid validity it was taken under. On a
     * folder that has been seen before under the same validity, the **oldest** `limit` of what arrived
     * after it — so the mark only ever moves over mail that was fetched, and a burst larger than
     * `limit` arrives over several passes instead of losing everything but its newest part. On a
     * folder that has not — or one whose validity has changed underneath us — the newest `limit` and
     * no more; **never the whole folder**, which is the risk register's line about melting the
     * upstream server, and the reason this takes a limit at all rather than a date range.
     */
    fetchRecent(path: string, limit: number, cursor?: FolderCursor): Promise<FolderRead>;
    /**
     * Every uid in a mailbox, for walking it backwards (ADR 0027).
     *
     * The one call in this interface that is deliberately unbounded, and it is bounded in what it
     * *costs*: uids are numbers, so the answer for a mailbox nobody could read in a lifetime is a few
     * hundred kilobytes, once, at the start of an import that will then take hours. Everything that
     * fetches actual mail below this line still takes a limit.
     */
    listUids(path: string): Promise<FolderUids>;
    /**
     * Exactly these messages, oldest first — one page of a backwards walk.
     *
     * By uid rather than by range because a uid is not an index: mail is deleted, so a range of a
     * hundred uids is somewhere between nothing and a hundred messages, and a paced import has to
     * know what a page costs.
     */
    fetchUids(path: string, uids: number[]): Promise<MailMessage[]>;
    /**
     * The `\Seen` flags of mail this mirror already has (ADR 0027).
     *
     * `sinceModseq` is the mailbox's `HIGHESTMODSEQ` at the last pass. Where the server has
     * `CONDSTORE` the answer is only what has changed since — usually nothing, in one round trip that
     * does not grow with the mailbox. Where it has not, the uids given are asked about directly, which
     * is why the caller bounds that list.
     */
    fetchFlags(path: string, uids: number[], sinceModseq?: string): Promise<FlagRead>;
    /**
     * Flags messages `\Seen` in a folder — what opening a mail does in every other client.
     *
     * On the server and not merely on our copy, because `seen` is a property of the mailbox: a mail
     * read here is read, and the phone that still lists it as new is wrong. It also has to be the
     * server's answer for the mirror to keep agreeing with itself, since a folder re-read after a
     * `UIDVALIDITY` change learns every flag again from scratch.
     *
     * By uid, which is the only identifier that survives the round trip: sequence numbers shift under
     * a mailbox that has had a message expunged from the middle of it, and marking mail read by
     * sequence number is how a client marks the wrong one.
     */
    markSeen(path: string, uids: number[]): Promise<void>;
    /**
     * Sends, and files the copy.
     *
     * Both halves, in one call, because a mail client that only does the first one is the reason
     * "where is everything I sent?" is a question at all: SMTP hands the message to the far end and
     * tells nobody at this end that it existed. IMAP has no notion of an outbox — the copy in `Sent`
     * is put there by the client that sent it, with `APPEND` — so a send that skips it leaves the
     * mailbox with no record, here or on the phone in your pocket.
     */
    send(message: OutgoingMail): Promise<SentMail>;
    /**
     * `SEARCH` on the server, over folders the mirror has never fetched (ADR 0062).
     *
     * This is the half of "search my mail" the index cannot answer. The mirror keeps the most recent
     * `recent` per folder on purpose, so a mail from March is upstream and nowhere else — and IMAP
     * has had a server-side search since 1988 that finds it in one round trip per mailbox.
     *
     * Bounded twice over, because the risk register's line about melting somebody else's server
     * applies to a search box more than to anything: **how many folders** are opened at all, and how
     * many hits are taken from each. A search that walked two hundred mailboxes on every keystroke is
     * the thing this must never become.
     *
     * `folder` narrows it to one mailbox — the panel attached to a folder rather than to the account.
     */
    search(query: string, options: { limit: number; folder?: string }): Promise<MailSearchHit[]>;
    /**
     * One message, by mailbox and uid, for mirror-on-demand (ADR 0062).
     *
     * `undefined` when it is no longer there — deleted, moved, or a mailbox whose `UIDVALIDITY` has
     * been reset since the search. The reader sees the same thing for all three, which is that the
     * mail they clicked has gone.
     */
    fetchOne(path: string, uid: number): Promise<MailMessage | undefined>;
    /**
     * Moves mail to another mailbox on the server — what Delete (to Trash), Junk and Not junk are
     * (ADR 0164). By uid, for the reason {@link markSeen} is.
     */
    moveMessages(path: string, uids: number[], destination: string): Promise<void>;
    /** Deletes mail for good: flagged `\Deleted` and expunged. Delete in Trash. */
    deleteMessages(path: string, uids: number[]): Promise<void>;
    /** Every message in a mailbox deleted for good — Empty Trash. */
    emptyFolder(path: string): Promise<void>;
    /**
     * A draft saved into the drafts mailbox (ADR 0164): appended `\Draft`, then every older copy with
     * the same `Message-ID` removed. Appending first, so there is never a moment with no copy at all.
     *
     * IMAP cannot change a message, so this is how every client saves a draft, and why the uid that
     * comes back is new every time while the `Message-ID` stays.
     */
    saveDraft(path: string, draft: OutgoingDraft): Promise<{ uid: number | undefined }>;
    /**
     * Every copy of a draft taken out of the drafts mailbox — it was sent, or thrown away — by the rule
     * of {@link draftCopiesToRemove}. `path` must be the server's own drafts mailbox, never one a
     * container names (security review 2026-12-14, M4).
     */
    removeDraft(path: string, messageId: string): Promise<DraftRemoval>;
    close(): Promise<void>;
}

/** One message a `Message-ID` search of the drafts mailbox found: its uid, its exact id, its `\Draft` flag. */
export interface DraftCopy {
    uid: number;
    messageId: string;
    draft: boolean;
}

/** What a removal from the drafts mailbox did: the uids it took out, or why it took out none. */
export interface DraftRemoval {
    removed: number[];
    refused?: string;
}

/**
 * Which of the copies a `Message-ID` search found may be deleted as the draft with that id.
 *
 * IMAP's `SEARCH HEADER` matches a **substring**, so the search is only a shortlist: a copy is the
 * draft when its `Message-ID` is exactly this one. And the id comes from a draft's `config`, which
 * anybody with `edit` on it writes, so every exact match must also carry `\Draft` — what this
 * service appends with, and what every client saves a draft with. One that does not is mail that
 * was moved into the drafts mailbox, and the whole removal is refused rather than guessed around:
 * deleting it would be an expunge of somebody's mail on the strength of an id copied into a draft.
 */
export function draftCopiesToRemove(copies: DraftCopy[], messageId: string): DraftRemoval {
    const same = copies.filter((copy) => copy.messageId === messageId);
    if (same.some((copy) => !copy.draft)) {
        return { removed: [], refused: `a message in the drafts mailbox with ${messageId} is not a draft` };
    }
    return { removed: same.map((copy) => copy.uid) };
}

/** A draft as the drafts mailbox holds it. The body is markdown, rendered the way a sent mail is. */
export interface OutgoingDraft {
    messageId: string;
    to: string[];
    cc: string[];
    subject: string;
    markdown: string;
    inReplyTo?: string | undefined;
    references?: string[] | undefined;
    /** As on {@link OutgoingMail}: the copy in the drafts mailbox says who it will be from. */
    fromName?: string | undefined;
}

/**
 * One thing the server says it has, from an envelope and nothing more.
 *
 * **No body, deliberately.** Fetching the source of every candidate to build a snippet is what turns
 * one search into megabytes over somebody else's connection, so what comes back is what `ENVELOPE`
 * carries: who, what, when. The body arrives when the mail is mirrored, and from then on it is in the
 * platform's index like everything else.
 */
export interface MailSearchHit {
    /** The mailbox it is in, upstream — `INBOX`, `Archive/2024`. Half of what identifies it. */
    path: string;
    /** The other half. Stable within a mailbox for as long as its `UIDVALIDITY` does not change. */
    uid: number;
    messageId: string;
    subject: string;
    /** The sender, as a display name where there is one and an address where there is not. */
    from: string;
    /**
     * The sender's address on its own, where the envelope had one.
     *
     * Carried beside the display name rather than folded into it, because the two are read by
     * different things: `from` is what a row prints, and this is what a face is drawn from — the
     * avatar's colour and initials are a function of the address, so a hit that offered only a name
     * drew a different person from the one the mailbox draws for the same mail.
     */
    fromAddress: string;
    /** ISO instant, from the envelope's own `Date`. */
    date: string;
}

/** Everything needed to reach one account. The password comes from the platform's secret store. */
export interface MailAccountSettings {
    address: string;
    /**
     * The name the `From` line shows beside the address. Empty means the account set none, and the
     * person sending is named instead (`fromName` on what is sent): a bare address is what every
     * mail used to go out as, and what a recipient's client then shows twice — "you@x <you@x>".
     */
    name: string;
    host: string;
    port: number;
    secure: boolean;
    username: string;
    password: string;
    smtpHost: string;
    smtpPort: number;
    smtpSecure: boolean;
    /** How many messages per folder the mirror keeps locally. */
    recent: number;
}

/**
 * A display name fit for a `From` line: trimmed, one line, and bounded. Nodemailer encodes and quotes
 * it, so commas and accents are safe; a line break is not something any header should be handed.
 */
export function senderName(value: unknown): string {
    return typeof value === "string"
        ? value
              // eslint-disable-next-line no-control-regex
              .replace(/[\u0000-\u001f\u007f]+/g, " ")
              .trim()
              .slice(0, 200)
        : "";
}

/** Reads an account container's `config` plus its secrets into settings, applying the defaults. */
export function readSettings(config: Record<string, unknown>, secrets: Record<string, string>): MailAccountSettings {
    const text = (key: string, fallback = ""): string => (typeof config[key] === "string" ? config[key] : fallback);
    const number = (key: string, fallback: number): number =>
        typeof config[key] === "number" ? config[key] : fallback;
    const flag = (key: string, fallback: boolean): boolean =>
        typeof config[key] === "boolean" ? config[key] : fallback;

    const host = text("host");
    const smtpPort = number("smtpPort", 587);
    return {
        address: text("address"),
        name: senderName(config.name),
        host,
        port: number("port", 993),
        secure: flag("secure", true),
        username: text("username"),
        password: secrets.password ?? "",
        // An account that gave no SMTP host almost always sends through the same server it reads
        // from, and asking twice for the same answer is how a form gets abandoned.
        smtpHost: text("smtpHost", host),
        smtpPort,
        // 465 means TLS from the first byte and 587 means STARTTLS, so an account that named a port and
        // said nothing about TLS means whichever that port is for. An account that *did* say is obeyed,
        // and corrected on the wire when the server disagrees (`imap.ts`, `transmit`) — because the
        // answer people give here is usually to the question they think is being asked, which is
        // whether the connection is encrypted rather than when the handshake happens.
        smtpSecure: flag("smtpSecure", smtpPort === 465),
        recent: Math.min(Math.max(number("recent", 50), 1), 500)
    };
}
