/**
 * What the rest of the mail plugin knows about a mailbox (D11).
 *
 * Nothing above this interface names IMAP, SMTP, or any library. That is the whole of D11's decision:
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
}

export interface MailAttachment {
    filename: string;
    contentType: string;
    content: Uint8Array;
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
    attachments: MailAttachment[];
    seen: boolean;
}

export interface OutgoingMail {
    to: string[];
    cc: string[];
    subject: string;
    /** Markdown, rendered to mail-safe HTML by the provider (§7.6). */
    markdown: string;
    /** Set when this is a reply: the `Message-ID` it answers, so threading survives at the far end. */
    inReplyTo?: string | undefined;
    references?: string[] | undefined;
}

export interface MailProvider {
    listFolders(): Promise<MailFolder[]>;
    /**
     * The most recent messages in a folder, oldest first.
     *
     * `sinceUid` is the mirror's high-water mark: on a folder that has been seen before, only what
     * arrived after it. On a folder that has not, the newest `limit` and no more — **never the whole
     * folder**, which is the risk register's line about melting the upstream server, and the reason
     * this takes a limit at all rather than a date range.
     */
    fetchRecent(path: string, limit: number, sinceUid?: number): Promise<MailMessage[]>;
    send(message: OutgoingMail): Promise<void>;
    close(): Promise<void>;
}

/** Everything needed to reach one account. The password comes from the platform's secret store. */
export interface MailAccountSettings {
    address: string;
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

/** Reads an account container's `config` plus its secrets into settings, applying the defaults. */
export function readSettings(config: Record<string, unknown>, secrets: Record<string, string>): MailAccountSettings {
    const text = (key: string, fallback = ""): string => (typeof config[key] === "string" ? config[key] : fallback);
    const number = (key: string, fallback: number): number =>
        typeof config[key] === "number" ? config[key] : fallback;
    const flag = (key: string, fallback: boolean): boolean =>
        typeof config[key] === "boolean" ? config[key] : fallback;

    const host = text("host");
    return {
        address: text("address"),
        host,
        port: number("port", 993),
        secure: flag("secure", true),
        username: text("username"),
        password: secrets.password ?? "",
        // An account that gave no SMTP host almost always sends through the same server it reads
        // from, and asking twice for the same answer is how a form gets abandoned.
        smtpHost: text("smtpHost", host),
        smtpPort: number("smtpPort", 587),
        smtpSecure: flag("smtpSecure", false),
        recent: Math.min(Math.max(number("recent", 50), 1), 500)
    };
}
