import { configOf, type Container } from "@note/protocol";
import { WarnOnce } from "@note/plugin-sdk-server";
import type { JobControl, Logger, PluginServiceClient } from "@note/plugin-sdk-server";
import { noteMessage } from "./contacts.js";
import { DraftIndex } from "./drafts.js";
import { ImapMailProvider } from "./imap.js";
// Shared with the browser half deliberately: the mirror computes a preview when a mail arrives, and
// the list computes one for anything mirrored before previews existed. Two implementations would mean
// two answers for the same message depending on when it landed.
import { previewOf } from "../src/lib/preview.js";
// Shared with the browser half for the same reason: the row a conversation draws is stored on the
// conversation (ADR 0027), and the list has to read exactly what the mirror wrote.
import {
    FILED_VERSION,
    isFiled,
    messageIdsIn,
    readSummary,
    summarise,
    threadDates,
    withMessage,
    withSummary
} from "../src/lib/thread.js";
import {
    readSettings,
    type MailAccountSettings,
    type MailFolder,
    type MailMessage,
    type MailProvider
} from "./provider.js";
import { randomUUID } from "node:crypto";

/** What a person who may edit a shared account, but does not own it, is told when they ask to delete for good. */
const onlyTheOwnerExpunges = "Only the account's owner can delete mail for good";

/**
 * Mirroring a mailbox into the tree (§7.6): account → folder → conversation → message, all of them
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
     * Redundant with the thread above it, and kept because it is what a *reply* has to say: the
     * `References` header that threads a mail at the far end is built from it, and the folder list
     * matches a container that has gone against the rows it still has by the same key.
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
    /**
     * Which reading of a plain-text body this message's text was decoded by ({@link BODY_DECODED}).
     * Absent on mail mirrored before there was more than one; `mendBodies` fetches those again.
     */
    bodyDecoded?: number;
}

/**
 * How many uids one flag check asks about on a server with no `CONDSTORE` (ADR 0027).
 *
 * Not "how much mail is watched": with `CONDSTORE` — which is what nearly every server answers with —
 * the whole mailbox is watched for the cost of one empty response. This is the fallback's bound, and
 * two hundred is about four screens of a mailbox: what somebody might plausibly go and read on their
 * phone between two passes. Mail older than that has settled.
 */
const flagWindow = 200;

/**
 * How many mails one page of a history import fetches.
 *
 * Bodies, with attachments — an order of magnitude heavier than a page of chat — so this is smaller
 * than the chat mirror's fifty and paced further apart. At the default pace it is about seven hundred
 * mails a minute, which is slower than a person scrolling and is the point (ADR 0027).
 */
const importPage = 25;

/** The backstop on an import: pages, not mails. A quarter of a million of them at the size above. */
const MAX_IMPORT_PAGES = 10_000;

/**
 * Which reading of "this folder has been checked for gaps" the mark on a folder is (see
 * {@link MailMirror.repairGaps}).
 *
 * A **version** rather than a flag, because the check is a repair and a repair has to be able to run
 * again: raising this number is how a fix reaches mailboxes that were mirrored by the version with
 * the fault in it. `true` is what the first one wrote and reads as 1.
 *
 * - **1**: gaps left by the pass that took the *newest* part of a burst and moved the mark over the
 *   rest (ADR 0155). Only ever run from a history import, so an account with the import turned off
 *   was never checked at all.
 * - **2**: the same check, run from the ordinary pass, for every account.
 */
const GAP_CHECK = 2;

/**
 * How long a folder's gap check stands before it is made again.
 *
 * **It repeats, and that is the point.** A mirror that only ever appends cannot notice a hole: both
 * ends of the folder are in order, the marks agree with each other, and the only party that knows
 * the message exists is the server. So the question has to be asked again from time to time, and
 * asking it is one `SEARCH` answering with numbers.
 *
 * A day, because the holes this catches are rare and none of them is urgent — the mail is not lost,
 * it is upstream — and because the comparison needs the account's message index, which is the one
 * expensive thing in a pass. Once a day per folder is a cost nobody will find in a graph.
 */
const GAP_CHECK_EVERY_MS = 24 * 60 * 60 * 1000;

/** How far a folder has been checked for gaps. `true` is version 1; nothing is version 0. */
function gapsChecked(folder: Container): number {
    const mark = configOf(folder).gapsChecked;
    if (mark === true) {
        return 1;
    }
    return typeof mark === "number" ? mark : 0;
}

/**
 * Whether this folder is owed a gap check: it has never had one under the current reading of the
 * check, or the one it had has gone stale.
 */
function owedGapCheck(folder: Container): boolean {
    if (gapsChecked(folder) < GAP_CHECK) {
        return true;
    }
    const at = Date.parse(textAt(folder, "gapsCheckedAt") ?? "");
    return !Number.isFinite(at) || Date.now() - at >= GAP_CHECK_EVERY_MS;
}

/** How much one pass repairs before leaving the rest to the next one. Pages, as the import counts. */
const REPAIR_PAGES = 8;

/**
 * Which reading of "the conversations in this account have been re-keyed" the mark on it is (see
 * {@link MailMirror.mendAccount}).
 *
 * A version rather than a flag, for the same reason the gap check is one: a repair has to be able to
 * run again when a later fix reaches further.
 *
 * - **1**: conversations keyed by a whole `References` header, because the client that sent it
 *   separated the ids with commas and nothing could split them apart again.
 */
const MENDED_KEYS = 1;

/**
 * Which reading of "the links in this account are dated by their mail" the mark on it is.
 *
 * - **1**: links written before {@link linkDates}, which carry the moment the mirror created them.
 *   A folder asked for newest-first — which is how a mail list reads one — put every pointer to a
 *   mail imported this afternoon above mail that actually arrived today.
 * - **2**: the links the first reading left undated. It marked an account done whether or not its
 *   writes landed, and the links the conversation-joining repair wrote on the same night were created
 *   without dates — so a folder kept a handful of mails from August above everything since Sunday,
 *   with nothing left that would ever look at them again.
 */
const MENDED_LINK_DATES = 2;

/**
 * How many rows one pass of a repair writes before leaving the rest to the next.
 *
 * Two hundred because the platform's write budget is six hundred a minute for a caller
 * (`API_RATE_LIMIT`) and a pass has its own mail to file inside the same minute. A mailbox with
 * thousands of conversations in it is therefore mended over some minutes, which is the right trade:
 * nothing here is urgent, and a repair that spends the account's whole budget is a repair that stops
 * mail arriving while it runs.
 */
const MENDED_PER_PASS = 200;

/**
 * Which reading of "the conversations in this account are dated by their mail" the mark on it is.
 *
 * - **1**: conversations mirrored before ADR 0184 gave a container the source's own dates. They
 *   carry none, so the platform orders them by when this service last wrote the row — which is the
 *   order an import happened to run in, and has nothing to do with when anybody wrote the mail.
 */
const MENDED_THREAD_DATES = 1;

/**
 * Which reading of "every mail in this account is a row of the folder it arrived in" the mark on it
 * is — see {@link FILED_VERSION}, which each conversation carries once its mail is linked.
 *
 * - **1**: conversations mirrored while a folder's row for a conversation living in it stood for
 *   every mail of it that arrived there. Their later mail in that folder has no link, so `Sent`
 *   showed the first thing you sent in a thread and never the rest.
 */
const MENDED_FILED = 1;

/**
 * Which reading of a plain-text body a message's text was decoded by, as `config.bodyDecoded`.
 *
 * - **1**: `format=flowed` unwrapped per quote depth (`flowed.ts`). Before it, `mailparser`'s decoder
 *   joined a wrapped quoted line with the next line whatever its depth, so a quoted paragraph read
 *   `> noch einmal > sortiert …` and a signature's `-- ` was glued onto the last quoted line.
 *
 * Raised when the decoding of a plain-text body changes, which is what sends every plain-text mail
 * stored under the older reading back to the server once ({@link MailMirror.mendBodies}).
 */
const BODY_DECODED = 1;

/** And the account's mark that none of its plain-text mail is left under an older reading. */
const MENDED_BODIES = 1;

/**
 * How many mails one pass fetches again for {@link MailMirror.mendBodies}. Whole sources from the mail
 * server, so fewer than a repair that only writes to the platform, and the pass's own mail goes first.
 */
const REDECODED_PER_PASS = 100;

function textAt(container: Container, key: string): string | undefined {
    const value = configOf(container)[key];
    return typeof value === "string" ? value : undefined;
}

/**
 * Whether the dates a repair would write are the ones already there, compared as instants.
 *
 * Only the fields it would write: a summary written before it recorded the first message says
 * nothing about when a conversation started, and a start the migration backfilled is not a
 * disagreement with that silence. And as instants, because the platform reads its own column back as
 * `…T11:00:00.000Z` whatever it was written as (ADR 0184). Either mistake makes a row that is already
 * right look wrong on every pass — which, under a per-pass bound, is a repair that rewrites the same
 * two hundred rows every minute and never reaches the rest.
 */
function datedAlready(
    row: { sourceCreatedAt?: string | null; sourceUpdatedAt?: string | null },
    dates: { sourceCreatedAt?: string; sourceUpdatedAt?: string }
): boolean {
    const same = (stored: string | null | undefined, wanted: string | undefined): boolean =>
        wanted === undefined || (!!stored && Date.parse(stored) === Date.parse(wanted));
    return same(row.sourceCreatedAt, dates.sourceCreatedAt) && same(row.sourceUpdatedAt, dates.sourceUpdatedAt);
}

function numberAt(container: Container, key: string): number | undefined {
    const value = configOf(container)[key];
    return typeof value === "number" ? value : undefined;
}

/** The folders an account's settings untick, by upstream path (ADR 0155). */
function hiddenPaths(account: Container): Set<string> {
    const raw = configOf(account).hiddenFolders;
    return new Set(Array.isArray(raw) ? raw.filter((entry): entry is string => typeof entry === "string") : []);
}

/**
 * The folders shown even when they are empty: the three a mail client always has. An empty Inbox is
 * good news rather than a folder not worth drawing, and Drafts is where composing starts.
 */
const alwaysShown = new Set(["inbox", "drafts", "sent"]);

/**
 * Folders whose mail does not rejoin a conversation somewhere else (ADR 0164).
 *
 * A conversation is account-wide (ADR 0027), which is right for `Sent` and wrong for these two. A mail
 * deleted out of a conversation would otherwise be filed straight back into it a minute later, from
 * Trash, and it would not have left anywhere anybody looks. So mail in Trash and Junk is kept in
 * conversations of their own, in the folder.
 */
const isolatedRoles = new Set(["trash", "junk"]);

/**
 * The most drafts one pass reads from the server's drafts mailbox. A mailbox of drafts is small; this
 * is the bound for one that is not, and past it nothing is taken to be gone (see `syncDrafts`).
 */
const draftWindow = 500;

/** What a save into the server's drafts mailbox answers with: where the copy is, so it can be removed. */
export interface SavedDraft {
    saved: boolean;
    messageId?: string;
    upstream?: { path: string; uid: number | undefined };
}

/** Where a draft lives on the server, when it does: its `Message-ID`, the mailbox, and the current uid. */
interface UpstreamDraft {
    messageId: string;
    path: string;
    uid: number | undefined;
}

function upstreamOf(draft: Container): UpstreamDraft | undefined {
    const messageId = textAt(draft, "messageId");
    const upstream = configOf(draft).upstream as { path?: unknown; uid?: unknown } | null | undefined;
    if (!messageId || !upstream || typeof upstream.path !== "string") {
        return undefined;
    }
    return { messageId, path: upstream.path, uid: typeof upstream.uid === "number" ? upstream.uid : undefined };
}

/** The mailbox half of a `path:uid` key: everything before the last colon, since a path may hold one. */
function pathOfKey(key: string): string {
    return key.slice(0, key.lastIndexOf(":"));
}

/** The uids of the mail the index holds from mailbox `path`, in the index's order. */
function uidsMirroredFrom(messages: Map<string, Container>, path: string): number[] {
    return [...messages.keys()]
        .filter((key) => pathOfKey(key) === path)
        .map((key) => Number(key.slice(path.length + 1)))
        .filter((uid) => Number.isFinite(uid));
}

function stringsAt(container: Container, key: string): string[] {
    const value = configOf(container)[key];
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/** The fields `src/lib/draft.ts` reads, from a mail the server holds as a draft. */
function draftFieldsOf(message: MailMessage, path: string): Record<string, unknown> {
    return {
        mode: message.inReplyTo ? "reply" : "new",
        to: message.to.map((address) => address.address),
        cc: message.cc.map((address) => address.address),
        subject: message.subject,
        inReplyTo: message.inReplyTo ?? "",
        references: message.references,
        draft: true,
        messageId: message.messageId,
        upstream: { path, uid: message.uid }
    };
}

/**
 * The dates a link should carry: the ones of the mail it stands for.
 *
 * Both of them, so the row sits in the same place under "when it last changed" and "when it was
 * made" as the mail itself does. A message whose date could not be read leaves them unset rather
 * than dated now, which is what the platform would have done anyway.
 */
function linkDates(target: Container): { sourceCreatedAt?: string; sourceUpdatedAt?: string } {
    // A message says when it was sent in its own config; a conversation carries the first and the
    // last of its mail on the platform's own columns.
    const created = textAt(target, "date") || target.sourceCreatedAt || "";
    const updated = target.sourceUpdatedAt || created;
    return created ? { sourceCreatedAt: created, sourceUpdatedAt: updated } : {};
}

/** Whether two addresses are the same person, which for mail means ignoring case and any spacing. */
function sameAddress(one: string | undefined, other: string | undefined): boolean {
    const clean = (address: string | undefined): string => (address ?? "").trim().toLowerCase();
    return clean(one) !== "" && clean(one) === clean(other);
}

/** The right-hand side of the account's address, for a `Message-ID` minted here. */
function domainOf(address: string): string {
    return address.split("@")[1]?.trim() || "note.local";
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
    // The *first id in* the first entry, not the entry: a provider that hands over a `References` it
    // could not split leaves the whole list in one string, and keying a conversation by that opens a
    // conversation nothing else will ever land in ({@link messageIdsIn}).
    return messageIdsIn(message.references[0])[0] ?? messageIdsIn(message.inReplyTo)[0] ?? message.messageId;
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
 * What is already in this account, keyed the way a mail arriving has to ask about it.
 *
 * Built once per pass from the same listings each folder needed anyway, and *mutated* as the pass goes
 * — a mail that starts a conversation in `INBOX` is the conversation the reply lands in ten lines
 * later, and re-reading the folder to discover that would be a listing per message.
 */
interface AccountIndex {
    /** Conversations by thread key, wherever in the account they live. */
    threads: Map<string, Container>;
    /** Per folder, what it already links to — so a re-read window does not stack up second links. */
    links: Map<string, Set<string>>;
    /** Conversations in Trash and Junk, per folder: the ones {@link isolatedRoles} keeps out of `threads`. */
    isolated: Map<string, Map<string, Container>>;
    /**
     * Every mirrored message by the mailbox and uid it came *from*, `path:uid` (ADR 0027) — built on
     * the first call and kept, or never built at all.
     *
     * The key is the upstream identity rather than the container's parent, because a conversation is
     * account-wide: the reply filed by the server in `Sent` sits here inside the thread in `INBOX`.
     *
     * **A function, and that is the whole of what makes it affordable.** Only the flag pass needs it,
     * and only when a flag has actually moved; filing new mail needs the conversations above and
     * never this. It used to be built by listing the children of every thread in the account, which
     * with a mail per conversation (ADR 0027) is a listing per mail — so it is one paged scan of the
     * platform's messages instead, filtered to the conversations this account holds.
     */
    messages: () => Promise<Map<string, Container>>;
    /** Every conversation of this account, by id — Trash's and Junk's too. */
    conversations: Set<string>;
}

/**
 * A fingerprint of one window of read state.
 *
 * FNV-1a over `uid:0|1` pairs in uid order — not cryptography, and it does not need to be: what it
 * guards is whether to spend a listing, and the cost of a collision is one pass that fails to notice
 * a flag until the next thing changes. Empty for an empty answer, which is what a `CONDSTORE` server
 * gives and which must not be confused with "everything is unread".
 */
function digestOf(seen: Map<number, boolean>): string {
    if (seen.size === 0) {
        return "";
    }
    let hash = 0x811c9dc5;
    for (const uid of [...seen.keys()].sort((left, right) => left - right)) {
        for (const code of `${uid}:${seen.get(uid) ? 1 : 0},`) {
            hash = Math.imul(hash ^ code.charCodeAt(0), 0x01000193) >>> 0;
        }
    }
    return `${seen.size}:${hash.toString(16)}`;
}

/** The uids whose read state a pass asks about: up to {@link flagWindow} of them at or below `lastUid`, ascending. */
function flagWindowBelow(lastUid: number): number[] {
    // The window, as numbers: uids at or below the mark, newest first, and no container
    // listed to build it. A server with CONDSTORE ignores the list beyond using it as a
    // filter, so this is only really a bound on the servers that need one.
    const window: number[] = [];
    for (let uid = lastUid; uid > 0 && window.length < flagWindow; uid -= 1) {
        window.push(uid);
    }
    window.reverse();
    return window;
}

/** The upstream identity of one mirrored mail, as the index keys it. */
function uidKey(path: string, uid: number): string {
    return `${path}:${uid}`;
}

/** The conversations a mail arriving in `folder` may join: the account's, or Trash's and Junk's own. */
function conversationsFor(index: AccountIndex, folder: Container): Map<string, Container> {
    if (!isolatedRoles.has(textAt(folder, "role") ?? "")) {
        return index.threads;
    }
    let own = index.isolated.get(folder.id);
    if (!own) {
        own = new Map();
        index.isolated.set(folder.id, own);
    }
    return own;
}

/** Whether a stored mail is plain text decoded under an older {@link BODY_DECODED}, in a known conversation. */
function owesRedecode(message: Container, conversations: ReadonlySet<string>): boolean {
    return Boolean(
        message.parentId &&
        conversations.has(message.parentId) &&
        !message.deletedAt &&
        !textAt(message, "htmlBlobId") &&
        (numberAt(message, "bodyDecoded") ?? 0) < BODY_DECODED
    );
}

/** Mail by the mailbox it was read from, `""` for one with none recorded, each group in the order given. */
function groupByStoredPath(messages: Container[]): Map<string, Container[]> {
    const byPath = new Map<string, Container[]>();
    for (const message of messages) {
        const path = textAt(message, "path") ?? "";
        byPath.set(path, [...(byPath.get(path) ?? []), message]);
    }
    return byPath;
}

/**
 * Mail by the mailbox it was read from — `fallbackPath` for one with none recorded — leaving out mail
 * with no mailbox or no uid on the server; each group in the order given.
 */
function groupByUpstreamPath(messages: Container[], fallbackPath: string | undefined): Map<string, Container[]> {
    const byPath = new Map<string, Container[]>();
    for (const message of messages) {
        const path = textAt(message, "path") ?? fallbackPath;
        const uid = numberAt(message, "uid");
        if (!path || uid === undefined || uid <= 0) {
            continue;
        }
        byPath.set(path, [...(byPath.get(path) ?? []), message]);
    }
    return byPath;
}

/** The uid of every draft here that this side last saw at `path`. */
function upstreamUidsAt(drafts: Map<string, Container>, path: string): Set<number> {
    const known = new Set<number>();
    for (const draft of drafts.values()) {
        const upstream = upstreamOf(draft);
        if (upstream?.path === path && upstream.uid !== undefined) {
            known.add(upstream.uid);
        }
    }
    return known;
}

/** The newest copy of each draft by `Message-ID`; a copy with none is left out. */
function newestByMessageId(messages: MailMessage[]): Map<string, MailMessage> {
    // The newest copy of each: a draft saved twice between two passes briefly has two.
    const newest = new Map<string, MailMessage>();
    for (const message of messages) {
        const previous = newest.get(message.messageId);
        if (message.messageId && (!previous || message.uid > previous.uid)) {
            newest.set(message.messageId, message);
        }
    }
    return newest;
}

/** The folders by the mailbox path each mirrors; a folder with none is left out, a later one wins a tie. */
function foldersByPath(folders: Container[]): Map<string, Container> {
    const byPath = new Map<string, Container>();
    for (const folder of folders) {
        const path = textAt(folder, "path");
        if (path) {
            byPath.set(path, folder);
        }
    }
    return byPath;
}

/** What {@link MailMirror.mendAccount}'s walk of the folders found. */
interface MendingWalk {
    /** Conversations by key, in the scope they may be joined across — Trash and Junk keep theirs. */
    scopes: Map<string, Map<string, Container>>;
    broken: { thread: Container; folder: Container; scope: string }[];
    /** Every conversation of the account, for the dates below — the walk passes them anyway. */
    conversations: Container[];
    /** Links by what they point at: a message that moves takes its folder's rows with it. */
    links: Map<string, Container[]>;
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

    constructor(private readonly deps: MirrorDeps) {
        this.drafts = new DraftIndex(deps);
        this.unconfigured = new WarnOnce(deps.logger);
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
        const { account, settings } = await this.accountSettings(accountId);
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
            await this.tidyDrafts(draftsFolder, mirrored).catch((error: unknown) => {
                this.deps.logger.warn(`could not tidy the drafts folder of ${account.title}`, error);
            });
            await this.mendAccount(account, mirrored).catch((error: unknown) => {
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
            const index = (): Promise<AccountIndex> => (building ??= this.indexAccount(mirrored));

            const polled = await this.pollFolders(provider, account, mirrored, settings.recent, index);
            await this.syncFlags(provider, polled, index);
            await this.mendBodies(accountId, provider, index).catch((error: unknown) => {
                this.deps.logger.warn(`could not fetch the plain-text mail of ${account.title} again`, error);
            });
        } finally {
            await provider.close();
        }
    }

    /** The account's container and its settings, read with its secrets; not yet checked for being configured. */
    private async accountSettings(accountId: string): Promise<{ account: Container; settings: MailAccountSettings }> {
        const account = await this.deps.client.getContainer(accountId);
        const secrets = await this.deps.client.getSecrets(accountId);
        return { account, settings: readSettings(configOf(account), secrets) };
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
                    ? await this.syncDrafts(provider, folder, index)
                    : await this.syncFolder(provider, folder, recent, index, account);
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
     * Plain-text mail stored under an older decoding ({@link BODY_DECODED}), fetched from the server
     * again and written as it now decodes.
     *
     * Only mail without HTML: a body that had HTML was converted from the HTML, and its plain part was
     * never read. Which of the rest is actually damaged cannot be told from what is stored — a quoted
     * line that swallowed the unquoted line after it leaves no mark — so each is fetched once and its
     * text replaced. A replace writes only what differs, so a mail that was intact costs one fetch and
     * no change.
     *
     * Bounded at {@link REDECODED_PER_PASS} a pass. A mail the server no longer has at that uid is
     * marked done: there is nothing left to decode, and the next move of it is a new mirror of it.
     */
    private async mendBodies(
        accountId: string,
        provider: MailProvider,
        index: () => Promise<AccountIndex>
    ): Promise<void> {
        const account = await this.deps.client.getContainer(accountId);
        if ((numberAt(account, "bodiesMended") ?? 0) >= MENDED_BODIES) {
            return;
        }
        // Walked, not taken from the `path:uid` index: two mails can share a key there (a mailbox that
        // renumbered), and the one it drops would never be looked at while the account was marked done.
        const { conversations } = await index();
        const owed = await this.owingRedecode(conversations);
        const batch = owed.slice(0, REDECODED_PER_PASS);
        const byPath = groupByStoredPath(batch);
        const upstreamPaths = new Set((await provider.listFolders()).map((folder) => folder.path));
        const threads = new Set<string>();
        let unfinished = false;
        for (const [path, group] of byPath) {
            let fetched: MailMessage[] = [];
            if (upstreamPaths.has(path)) {
                try {
                    fetched = await provider.fetchUids(
                        path,
                        group.map((message) => numberAt(message, "uid") ?? 0)
                    );
                } catch (error) {
                    // Asked again next pass: a folder that answered its listing and not this is a
                    // server having a moment, not a mail that has gone.
                    this.deps.logger.warn(`could not fetch the plain-text mail in ${path} again`, error);
                    unfinished = true;
                    continue;
                }
            }
            const byUid = new Map(fetched.map((message) => [message.uid, message]));
            for (const message of group) {
                await this.redecode(message, byUid, threads);
            }
        }
        // A conversation's row carries its latest message's preview.
        await this.resummarise(threads);
        this.deps.logger.info(
            `fetched ${batch.length} plain-text mail(s) of ${account.title} again; ${owed.length - batch.length} to go`
        );
        if (!unfinished && owed.length <= batch.length) {
            const latest = await this.deps.client.getContainer(accountId);
            await this.deps.client.updateContainer(latest.id, {
                config: { ...configOf(latest), bodiesMended: MENDED_BODIES }
            });
        }
    }

    /** Every stored mail of these conversations that {@link owesRedecode}, in the platform's order. */
    private async owingRedecode(conversations: ReadonlySet<string>): Promise<Container[]> {
        const owed: Container[] = [];
        for await (const message of this.deps.client.iterateByType("mail-message", { limit: 500 })) {
            if (owesRedecode(message, conversations)) {
                owed.push(message);
            }
        }
        return owed;
    }

    /**
     * One plain-text mail of {@link mendBodies}: its text rewritten from the server's copy when that
     * is still the same mail, its preview kept current, and the message marked decoded either way.
     */
    private async redecode(message: Container, byUid: Map<number, MailMessage>, threads: Set<string>): Promise<void> {
        const upstream = byUid.get(numberAt(message, "uid") ?? 0);
        const same = upstream && upstream.messageId === textAt(message, "messageId") && !upstream.html;
        const preview = same ? previewOf(upstream.markdown) : undefined;
        if (same) {
            await this.deps.client.writeContent(message.id, upstream.markdown, "replace");
        }
        // Read again: the flag pass above may have written this message a moment ago, and
        // `config` is replaced whole.
        const current = await this.deps.client.getContainer(message.id);
        const moved = preview !== undefined && preview !== textAt(current, "preview");
        await this.deps.client.updateContainer(current.id, {
            config: { ...configOf(current), ...(moved ? { preview } : {}), bodyDecoded: BODY_DECODED }
        });
        if (moved && current.parentId) {
            threads.add(current.parentId);
        }
    }

    /**
     * Read state, inbound (ADR 0027).
     *
     * `markSeen` pushes ours up; this is the other direction, and without it a mail read in
     * Thunderbird stayed bold here for ever — the pass never revisits what is below the high-water
     * mark, so nothing ever asked the question again.
     *
     * The answer is one `FETCH ... (FLAGS)` per folder per pass, and how much it costs is the
     * server's choice rather than ours:
     *
     * - **With `CONDSTORE`** (RFC 7162, which every server worth mirroring has), `changedSince` the
     *   modseq stored on the folder answers with *only* what has moved. On a quiet mailbox that is an
     *   empty answer whatever the mailbox's size, and no container is listed at all.
     * - **Without it**, the newest {@link flagWindow} uids are asked about directly. That is the
     *   bound: an imported history of forty thousand mails is not re-checked every minute, and mail
     *   old enough to be outside the window is mail whose read state has settled.
     */
    private async syncFlags(
        provider: MailProvider,
        folders: Container[],
        index: () => Promise<AccountIndex>
    ): Promise<void> {
        for (const folder of folders) {
            const path = textAt(folder, "path");
            if (!path) {
                continue;
            }
            const current = await this.deps.client.getContainer(folder.id);
            const uidValidity = numberAt(current, "uidValidity");
            const storedModseq = textAt(current, "flagModseq");
            const lastUid = numberAt(current, "lastUid") ?? 0;
            if (lastUid === 0) {
                // Nothing has been mirrored out of this folder, so there is no read state to reconcile.
                continue;
            }

            let read;
            try {
                read = await provider.fetchFlags(path, flagWindowBelow(lastUid), storedModseq);
            } catch (error) {
                // A folder that will not answer about its flags is one folder's worth of stale bold,
                // not a failed pass.
                this.deps.logger.warn(`could not read the flags of ${path}`, error);
                continue;
            }

            // A mailbox that has been rebuilt has uids and a modseq that mean nothing any more. The
            // mark is dropped and re-learned; `syncFolder` has already done the same for its own.
            const usable = uidValidity === undefined || read.uidValidity === uidValidity;
            /**
             * What the answer *was* last time, in sixteen characters (ADR 0027).
             *
             * The `CONDSTORE` path answers with nothing when nothing has changed, and needs none of
             * this. A server without it answers with the whole window every pass, and comparing that
             * against the containers would mean listing them — which is exactly the cost the lazy
             * index removed. So the window is hashed, and a pass whose hash matches the stored one
             * knows that nothing has moved without looking at a single container.
             */
            const digest = digestOf(read.seen);
            const changed = digest !== textAt(current, "flagDigest");
            if (read.seen.size > 0 && usable && changed) {
                await this.applySeen(path, read.seen, index);
            }

            if (!usable) {
                continue;
            }
            const marks = {
                ...(read.modseq ? { flagModseq: read.modseq } : {}),
                ...(digest ? { flagDigest: digest } : {})
            };
            const stale = Object.entries(marks).some(([key, value]) => configOf(current)[key] !== value);
            if (stale) {
                // One write for both marks, and only when one of them has moved: this is a container
                // the service listens to, and a write per pass is a mirror triggering itself.
                await this.deps.client.updateContainer(current.id, { config: { ...configOf(current), ...marks } });
            }
        }
    }

    /**
     * The server's read state written onto each mirrored mail of `path` whose own differs, and the
     * conversations they are in counted again.
     */
    private async applySeen(
        path: string,
        seenByUid: Map<number, boolean>,
        index: () => Promise<AccountIndex>
    ): Promise<void> {
        const known = await (await index()).messages();
        /** The conversations whose rows have moved, so each is counted again once. */
        const touched = new Set<string>();
        for (const [uid, seen] of seenByUid) {
            const message = known.get(uidKey(path, uid));
            if (!message) {
                continue;
            }
            const config = configOf(message);
            if (config.seen === seen) {
                continue;
            }
            // Both directions. A mail marked unread again in another client is unread here,
            // which is the half a "mark it read here too" implementation quietly leaves out.
            await this.deps.client.updateContainer(message.id, { config: { ...config, seen } });
            if (message.parentId) {
                touched.add(message.parentId);
            }
        }
        await this.resummarise(touched);
    }

    /**
     * Everything already mirrored into this account, by conversation.
     *
     * One listing per folder, which is what each folder used to do for itself. The saving is not the
     * point; being able to answer "where is this conversation" across folders is.
     */
    private async indexAccount(folders: Container[]): Promise<AccountIndex> {
        const threads = new Map<string, Container>();
        const links = new Map<string, Set<string>>();
        const isolated = new Map<string, Map<string, Container>>();
        /** Every conversation of this account, by id: what tells its messages from another's. */
        const mine = new Set<string>();
        for (const folder of folders) {
            const linked = new Set<string>();
            const own = isolatedRoles.has(textAt(folder, "role") ?? "") ? new Map<string, Container>() : undefined;
            for await (const child of this.deps.client.iterateChildren(folder.id)) {
                if (child.type === "link") {
                    if (child.linkTo) {
                        linked.add(child.linkTo);
                    }
                    continue;
                }
                if (child.type !== "mail-thread") {
                    continue;
                }
                mine.add(child.id);
                const key = textAt(child, "threadKey");
                if (key) {
                    (own ?? threads).set(key, child);
                }
            }
            links.set(folder.id, linked);
            if (own) {
                isolated.set(folder.id, own);
            }
        }
        let building: Promise<Map<string, Container>> | undefined;
        return {
            threads,
            links,
            isolated,
            messages: () => (building ??= this.indexMessages(mine)),
            conversations: mine
        };
    }

    /**
     * Every mirrored message of this account, by the mailbox and uid it was read from.
     *
     * One paged scan of the platform's `mail-message` containers rather than a listing per
     * conversation. It is instance-wide, which is why it is filtered by the conversations found
     * above: two accounts each with an `INBOX` both hold a mail at uid 1, and keying them by path
     * alone would let one account's read state be written onto the other's mail.
     */
    private async indexMessages(threads: Set<string>): Promise<Map<string, Container>> {
        const messages = new Map<string, Container>();
        for await (const message of this.deps.client.iterateByType("mail-message", { limit: 500 })) {
            // A message in the trash is not a mirrored message. It matters in three places at once:
            // a flag must not be written onto one, emptying a mailbox must not re-delete one, and the
            // reconcile has to count it as absent — which is the whole of what makes a mail deleted
            // here and still on the server come back, as a one-way mirror says it should (§4.3).
            if (!message.parentId || !threads.has(message.parentId) || message.deletedAt) {
                continue;
            }
            const path = textAt(message, "path");
            const uid = numberAt(message, "uid");
            if (path && typeof uid === "number" && uid > 0) {
                messages.set(uidKey(path, uid), message);
            }
        }
        return messages;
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

    private async syncFolder(
        provider: MailProvider,
        folder: Container,
        recent: number,
        index: () => Promise<AccountIndex>,
        account: Container
    ): Promise<number | undefined> {
        const path = textAt(folder, "path");
        if (!path) {
            return undefined;
        }
        const lastUid = numberAt(folder, "lastUid");
        const uidValidity = numberAt(folder, "uidValidity");
        // The cursor is only offered when both halves are known. A mark stored before this plugin
        // recorded validity cannot be trusted against a server that may have been rebuilt since, and
        // re-reading one window of a folder is the cheap side of that doubt.
        const cursor = lastUid !== undefined && uidValidity !== undefined ? { uid: lastUid, uidValidity } : undefined;
        const read = await provider.fetchRecent(path, recent, cursor);
        const messages = read.messages;

        /*
         * Uids this read asked for by name and was not answered about.
         *
         * The mark then moves to the highest uid that *did* arrive, which is above them — so the hole
         * they leave is permanent and, until this line, completely silent: nothing failed, nothing was
         * logged, and the folder reads correctly either side of it. Holding the mark back instead is
         * worse than the hole, because a message the server will never render would freeze the folder
         * for good and no mail behind it would ever arrive. So it is said out loud and left to the
         * reconcile, which is the thing that can safely go back for it.
         */
        if (read.missed && read.missed.length > 0) {
            this.deps.logger.warn(
                `${path}: the server did not answer for uid ${read.missed.join(", ")}; the next reconcile will go back for it`
            );
        }

        // Written even when the folder yielded nothing, so that the *next* pass has a cursor and does
        // not re-read the window every minute. This is also what repairs a folder whose server was
        // rebuilt: the validity changes, the mark is ignored once, and the new one is stored here.
        // Re-read afterwards so that the mark written at the end of this pass is merged into the
        // config that now carries the new validity, rather than over the top of it.
        let current = folder;
        if (read.uidValidity !== uidValidity) {
            // A rebuilt mailbox invalidates every uid-shaped fact this folder carries, not only the
            // high-water mark: the import's floor points into a numbering that no longer exists, the
            // "nothing older here" mark was a statement about different mail, and the flag modseq
            // belongs to a mailbox that has gone. All three are dropped here, in the one place that
            // detects a rebuild, so nothing downstream has to detect it a second time.
            //
            // The high-water mark too. It used to be left for the end of this pass to overwrite, which
            // only happens when the pass files something: a mailbox rebuilt *empty* — a restarted
            // GreenMail, a server restored before its mail — kept the old mark under the new validity,
            // and every message below it in the new numbering was never read.
            current = await this.renumber(folder, read.uidValidity);
        }

        if (owedGapCheck(current)) {
            // Before anything is filed: the window this pass is about to take is the *top* of the
            // folder, and the hole is below it. One listing of uids per folder, once ever.
            // A folder with no validity recorded is a **first visit**, not a rebuilt mailbox — the
            // same distinction `importFolder` makes, and the difference between settling this on the
            // first pass and writing the mark on the second one of every account ever created.
            const rebuilt = uidValidity !== undefined && read.uidValidity !== uidValidity;
            await this.repairGaps(provider, account, current, path, rebuilt, index).catch((error: unknown) => {
                // A folder that will not answer is a folder checked on the next pass; it must not
                // be what stops new mail arriving.
                this.deps.logger.warn(`could not check ${path} for skipped mail`, error);
            });
            current = await this.deps.client.getContainer(folder.id);
        }

        if (messages.length === 0) {
            return read.exists;
        }

        // Where the mark starts from — and **zero when the validity changed**, because the uids in
        // hand are from a mailbox that began counting again. Comparing them against the old mark
        // would leave it stuck above every uid the server now has, so the folder would re-read its
        // whole window on every pass for ever and never advance.
        const baseline = read.uidValidity === uidValidity ? (lastUid ?? 0) : 0;
        // The one place the account's index is needed, and the reason it is a thunk: a folder with
        // nothing new asks for nothing, which on an imported mailbox is the difference between
        // listing forty thousand containers a minute and listing none.
        const known = await index();
        const highest = Math.max(baseline, await this.storeUntilRefused(folder, messages, path, account, known));

        if (highest > baseline) {
            await this.deps.client.updateContainer(current.id, {
                config: { ...configOf(current), lastUid: highest }
            });
        }
        return read.exists;
    }

    /**
     * The folder's uid-shaped marks dropped and `uidValidity` stored in their place, for a mailbox the
     * server has rebuilt; answers the folder as it now reads.
     */
    private async renumber(folder: Container, uidValidity: number): Promise<Container> {
        const kept = { ...configOf(folder) };
        for (const key of ["lastUid", "oldestUid", "historyComplete", "gapsChecked", "flagModseq", "flagDigest"]) {
            delete kept[key];
        }
        await this.deps.client.updateContainer(folder.id, {
            config: { ...kept, uidValidity }
        });
        return await this.deps.client.getContainer(folder.id);
    }

    /**
     * `messages` filed in order until one will not store, which is logged and ends the run; answers the
     * highest uid filed, 0 when none was.
     */
    private async storeUntilRefused(
        folder: Container,
        messages: MailMessage[],
        path: string,
        account: Container,
        index: AccountIndex
    ): Promise<number> {
        let highest = 0;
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
        return highest;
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
        const conversations = conversationsFor(index, folder);
        const existing = conversations.get(key);
        /**
         * The conversation this mail belongs to — the one that already exists somewhere in the
         * account, or the one this mail starts (ADR 0027).
         *
         * A new conversation takes **this** message's subject, which is the only subject there is
         * when it is the only message. A history import walking backwards will therefore sometimes
         * open a conversation named "Re: lunch" and fill the mail it answers in underneath; the
         * alternative is renaming a thread from under somebody every time an older mail arrives.
         */
        const thread = existing ?? (await this.openConversation(folder, message.subject, key));
        if (!existing) {
            conversations.set(key, thread);
        }
        const filed = existing
            ? await this.storeIntoThread(thread, message, path, account)
            : { container: await this.createMessage(thread, message, path, account, key), created: true };
        // Wherever the conversation lives, this folder gets a row for the mail (FILED_VERSION).
        await this.fileHere(folder, thread, filed.container, index);
        if (filed.created) {
            // The row this conversation draws, brought forward by the message just filed into it. The
            // updated container goes back into the index because the next mail of the same
            // conversation may well be three lines further down the same pass.
            conversations.set(key, await this.summarised(thread, filed.container));
        }
        return filed.container;
    }

    /**
     * The whole of an account's past, oldest-ward, paced (ADR 0027).
     *
     * The deliberate exception to "nothing bulk-loads", and the shape of the exception is what keeps
     * the risk register's line honest: it walks **backwards** from what is already here, a page every
     * couple of seconds, it can be stopped between pages, and it resumes from a cursor on the folder
     * rather than starting over. Nothing about the ordinary pass changes — that still takes a window
     * of what is new and no more.
     *
     * Every folder, because "import my mail" is not a question about `INBOX`. A folder that has
     * reached its first message is marked and skipped from then on, so a finished account costs one
     * listing of the tree and no upstream request at all.
     */
    async importHistory(accountId: string, job: JobControl): Promise<ImportReport> {
        const { account, settings } = await this.accountSettings(accountId);
        if (!settings.host || !settings.username) {
            return { stored: 0, folders: 0, complete: false, cancelled: false };
        }

        const folders = await this.foldersOwingHistory(account);
        if (folders.length === 0) {
            return { stored: 0, folders: 0, complete: true, cancelled: false };
        }

        const provider = this.deps.connect?.(settings) ?? new ImapMailProvider(settings);
        let stored = 0;
        let complete = true;
        try {
            // Only folders the server still has. A container outlives its mailbox — the forward pass
            // lists folders and simply stops reaching a deleted one — but the import walks containers,
            // and asking the server to select a mailbox that is gone fails on every import, for ever.
            // One listing per run, which is what the forward pass pays every minute anyway.
            const upstream = new Set(
                (await provider.listFolders()).filter((entry) => !entry.noSelect).map((entry) => entry.path)
            );
            for (const folder of folders) {
                if (job.cancelled) {
                    return { stored, folders: folders.length, complete: false, cancelled: true };
                }
                if (!upstream.has(textAt(folder, "path") ?? "")) {
                    continue;
                }
                try {
                    const done = await this.importFolder(provider, account, folder, job);
                    stored += done.stored;
                    complete &&= done.complete;
                } catch (error) {
                    // One mailbox that refuses — a permission, a folder deleted since it was listed —
                    // is not a reason to abandon the rest of somebody's mail.
                    this.deps.logger.warn(`could not import the history of ${folder.title}`, error);
                    complete = false;
                }
            }
        } finally {
            await provider.close();
        }
        return { stored, folders: folders.length, complete, cancelled: job.cancelled };
    }

    /** The account's folders whose history is still to be walked: neither unticked, nor drafts, nor finished. */
    private async foldersOwingHistory(account: Container): Promise<Container[]> {
        const folders: Container[] = [];
        const unwanted = hiddenPaths(account);
        for await (const child of this.deps.client.iterateChildren(account.id)) {
            const path = textAt(child, "path");
            // A folder the account unticked is not imported (ADR 0155). One hidden for being empty has
            // nothing to import, and the walk would learn that in a single listing and mark it done.
            if (child.type !== "mail-folder" || !path || unwanted.has(path)) {
                continue;
            }
            // **Never the drafts mailbox** (ADR 0164). Its messages are unsent mail, and `storeMessage`
            // would file each one as a received message in a conversation of its own — which is what
            // "my Drafts folder is full of ordinary mail" was, because the pass that turns drafts
            // mirrored as mail back into drafts runs once per account and an import runs after it.
            if (textAt(child, "role") === "drafts") {
                continue;
            }
            if (configOf(child).historyComplete !== true) {
                folders.push(child);
            }
        }
        return folders;
    }

    /**
     * One folder, from its oldest mirrored mail back to its first (ADR 0027).
     *
     * The listing is asked for **once** and walked from the end. `SEARCH ALL` answers with uids —
     * numbers, so even an enormous mailbox is a few hundred kilobytes — and every page after that is
     * an exact `UID FETCH` of the twenty-five below the cursor. The alternative, a search per page,
     * asks the expensive question a thousand times to answer the cheap one.
     *
     * `oldestUid` is the cursor and it is **the lowest uid asked for**, not the lowest one that came
     * back: mail is deleted, so a page can yield nothing at all, and a cursor taken from what arrived
     * would ask for the same empty window until somebody noticed the traffic.
     */
    private async importFolder(
        provider: MailProvider,
        account: Container,
        folder: Container,
        job: JobControl
    ): Promise<{ stored: number; complete: boolean }> {
        const path = textAt(folder, "path");
        if (!path) {
            return { stored: 0, complete: true };
        }
        await job.pace();
        const listing = await provider.listUids(path);
        if (listing.uids.length === 0) {
            await this.markComplete(folder);
            return { stored: 0, complete: true };
        }

        let current = await this.deps.client.getContainer(folder.id);
        const uidValidity = numberAt(current, "uidValidity");
        // A rebuilt mailbox has uids that mean nothing. The cursor goes with them.
        const rebuilt = uidValidity !== undefined && listing.uidValidity !== uidValidity;
        let cursor: number = rebuilt ? Number.NaN : (numberAt(current, "oldestUid") ?? Number.NaN);

        // The index is the account's, not the folder's — a mail being filed here may belong to a
        // conversation that started somewhere else — and it is built once for the whole import
        // rather than per page.
        const index = await this.accountIndex(account.id);

        if (Number.isNaN(cursor)) {
            // Where the import starts: below the oldest mail this folder already holds. Derived from
            // the tree rather than stored, because a folder mirrored before this existed has no
            // cursor and its window is exactly the thing not to fetch again.
            const mirrored = uidsMirroredFrom(await index.messages(), path);
            cursor = mirrored.length > 0 ? Math.min(...mirrored) : Number.POSITIVE_INFINITY;
        }

        let stored = 0;
        for (let page = 0; page < MAX_IMPORT_PAGES; page += 1) {
            if (job.cancelled) {
                return { stored, complete: false };
            }
            const below = listing.uids.filter((uid) => uid < cursor);
            if (below.length === 0) {
                await this.markComplete(current);
                return { stored, complete: true };
            }
            await job.pace();
            const wanted = below.slice(-importPage);
            const messages = await provider.fetchUids(path, wanted);
            // Unlike the forward pass there is no mark to hold back: a mail that will not
            // store is skipped, and the cursor moves past it, because the alternative is an
            // import that stops for ever on one malformed message from 2014.
            stored += await this.storeEach(current, messages, path, account, index);
            job.progress(messages.length);
            cursor = wanted[0]!;
            current = await this.storeCursor(current, cursor, rebuilt ? listing.uidValidity : undefined);
        }
        this.deps.logger.warn(`${path}: stopping after ${MAX_IMPORT_PAGES} pages of history`);
        return { stored, complete: false };
    }

    /**
     * An import's cursor written on the folder, with the mailbox's new `uidValidity` beside it when one
     * is given (a rebuilt mailbox); answers the folder as written.
     */
    private async storeCursor(
        folder: Container,
        oldestUid: number,
        uidValidity: number | undefined
    ): Promise<Container> {
        return await this.deps.client.updateContainer(folder.id, {
            config: {
                ...configOf(folder),
                oldestUid,
                ...(uidValidity !== undefined ? { uidValidity } : {})
            }
        });
    }

    /** The whole account's index, for a caller that has no pass around it. */
    private async accountIndex(accountId: string): Promise<AccountIndex> {
        const folders: Container[] = [];
        for await (const child of this.deps.client.iterateChildren(accountId)) {
            if (child.type === "mail-folder") {
                folders.push(child);
            }
        }
        return this.indexAccount(folders);
    }

    /**
     * Mail the folder should hold and does not, fetched once (ADR 0155).
     *
     * The set is exactly: uids the server has, **at or below the high-water mark** (above it is the
     * forward pass's window, which is arriving anyway), **above the oldest mail already here** (below
     * it is the history import's walk), and with no container. What that catches is a mail the mark
     * was moved over without it being stored — which the pass that took the *newest* part of a burst
     * did by design before ADR 0155, and which nothing since has ever gone back for. It is invisible
     * from inside the product: the folder is in order either side of the hole, and only the server
     * knows there is one.
     *
     * **Run from the ordinary pass, not from a history import.** It used to be part of `importFolder`,
     * which means it never happened at all for an account with the import turned off, and happened at
     * most once for everybody else — so a repair shipped after the fact reached nobody. It is a
     * statement about the forward pass's window and it belongs beside it.
     *
     * Bounded at {@link REPAIR_PAGES} pages a pass and resumable: the mark is written only when the
     * whole set has been walked, so a mailbox with a thousand holes in it is mended over several
     * minutes rather than in one pass that blocks every other folder behind it.
     */
    private async repairGaps(
        provider: MailProvider,
        account: Container,
        folder: Container,
        path: string,
        rebuilt: boolean,
        index: () => Promise<AccountIndex>
    ): Promise<void> {
        const mark = numberAt(folder, "lastUid");
        // A rebuilt mailbox's mark is about uids that no longer exist; the forward pass reads its
        // window again, and there is nothing to compare against. The mark is not written either: the
        // validity change has just dropped it, and the check is owed again once the new one exists.
        if (rebuilt) {
            return;
        }
        // Nothing has ever been read out of this folder, so there is no window anything could have
        // been skipped in — and settling it here is what keeps a pass that found nothing silent.
        if (mark === undefined) {
            await this.markGapsChecked(folder);
            return;
        }
        const known = await index();
        const have = new Set(uidsMirroredFrom(await known.messages(), path));
        if (have.size === 0) {
            // Nothing mirrored out of this folder, so there is no window to have skipped anything in.
            await this.markGapsChecked(folder);
            return;
        }
        const floor = Math.min(...have);
        const listing = await provider.listUids(path);
        if (listing.uidValidity !== numberAt(folder, "uidValidity")) {
            return;
        }
        const missing = listing.uids.filter((uid) => uid > floor && uid <= mark && !have.has(uid));
        if (missing.length === 0) {
            await this.markGapsChecked(folder);
            return;
        }

        this.deps.logger.info(`${path}: ${missing.length} mail(s) the folder should hold and does not`);
        let stored = 0;
        const take = missing.slice(0, REPAIR_PAGES * importPage);
        for (let start = 0; start < take.length; start += importPage) {
            const messages = await provider.fetchUids(path, take.slice(start, start + importPage));
            // Skipped rather than retried for ever: one malformed mail from 2014 must not be
            // what stops the folder ever being marked checked.
            stored += await this.storeEach(folder, messages, path, account, known);
        }
        this.deps.logger.info(`${path}: filled ${stored} of ${take.length}`);
        if (take.length === missing.length) {
            await this.markGapsChecked(folder);
        }
    }

    /** Each of `messages` filed in order, one that will not store logged and skipped; answers how many were filed. */
    private async storeEach(
        folder: Container,
        messages: MailMessage[],
        path: string,
        account: Container,
        index: AccountIndex
    ): Promise<number> {
        let stored = 0;
        for (const message of messages) {
            try {
                await this.storeMessage(folder, message, path, account, index);
                stored += 1;
            } catch (error) {
                this.deps.logger.warn(`could not store ${path}:${message.uid}`, error);
            }
        }
        return stored;
    }

    /** This folder has been looked at, under this reading of the check and at this moment. */
    private async markGapsChecked(folder: Container): Promise<void> {
        const current = await this.deps.client.getContainer(folder.id);
        await this.deps.client.updateContainer(current.id, {
            config: { ...configOf(current), gapsChecked: GAP_CHECK, gapsCheckedAt: new Date().toISOString() }
        });
    }

    /**
     * "There is nothing older here."
     *
     * Written on the folder so a finished import costs nothing to repeat. It is dropped by the same
     * check that drops the cursor — a mailbox whose `UIDVALIDITY` has changed is one whose history
     * has to be walked again.
     *
     */
    private async markComplete(folder: Container): Promise<void> {
        if (configOf(folder).historyComplete === true) {
            return;
        }
        await this.deps.client.updateContainer(folder.id, {
            config: { ...configOf(folder), historyComplete: true }
        });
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
     * has. What a search click, a draft save and a Delete all go through, for the reason two passes do.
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
     * Whether the person a call runs for owns the account (ADR 0164).
     *
     * The owner is read from the platform rather than from anything the caller sent, and a call that
     * names nobody is not the owner: the safe reading of a caller this cannot identify.
     */
    private async isOwner(accountId: string, userId: string | undefined): Promise<boolean> {
        if (!userId) {
            return false;
        }
        return (await this.deps.client.getContainer(accountId)).ownerId === userId;
    }

    /** A connection to the account's server, or nothing for an account that is not configured yet. */
    private async providerFor(
        accountId: string
    ): Promise<{ provider: MailProvider; settings: ReturnType<typeof readSettings> } | undefined> {
        const { settings } = await this.accountSettings(accountId);
        if (!settings.host || !settings.username) {
            return undefined;
        }
        return { provider: this.deps.connect?.(settings) ?? new ImapMailProvider(settings), settings };
    }

    /**
     * Messages taken out of the tree, and the conversations they leave behind put right: counted again,
     * or removed when nothing is left in them.
     *
     * Only ever after the server has let go of them (see {@link moveMail}). A conversation that still
     * holds a draft is kept, because the draft is somebody's unfinished answer and not the server's.
     */
    async removeMessages(messages: Container[]): Promise<void> {
        const threads = new Set<string>();
        for (const message of messages) {
            await this.deps.client.deleteContainer(message.id);
            if (message.parentId) {
                threads.add(message.parentId);
            }
        }
        for (const threadId of threads) {
            const thread = await this.deps.client.getContainer(threadId).catch(() => undefined);
            if (thread?.type !== "mail-thread" || thread.deletedAt) {
                continue;
            }
            const children: Container[] = [];
            for await (const child of this.deps.client.iterateChildren(threadId)) {
                children.push(child);
            }
            if (children.some((child) => child.type === "mail-message" || child.type === "mail-draft")) {
                const summary = summarise(children);
                await this.deps.client.updateContainer(threadId, {
                    config: withSummary(thread, summary),
                    ...threadDates(summary)
                });
            } else {
                await this.deps.client.deleteContainer(threadId);
            }
        }
    }

    /**
     * Delete, Junk and Not junk (ADR 0164): the mail moved on the server, then taken out of the tree here.
     *
     * **The server first, and only what it took is removed here.** A mail gone from this list and still
     * in the Inbox on the phone is the one state nothing would ever correct. The mail then arrives in its
     * new folder with the next pass, filed there the way the server filed it — in a conversation of that
     * folder's own, for Trash and Junk.
     *
     * Delete in Trash, or in an account whose server has no Trash, deletes for good. Not junk moves only
     * what is in Junk, back to the Inbox.
     *
     * **Deleting for good is the account owner's alone** (ADR 0164). Every call runs on the owner's IMAP
     * credential whoever asked for it, and a mail expunged upstream is past every trash there is — the
     * server's and this platform's. So `actingUserId`, the person the platform named in the envelope,
     * has to be the account's owner for that branch, and the whole call is refused before anything
     * moves when it is not. Moving to Trash, Junk and back stays open to whoever may edit the account.
     */
    async moveMail(
        accountId: string,
        messages: Container[],
        to: "trash" | "junk" | "inbox",
        fallbackPath?: string,
        actingUserId?: string
    ): Promise<number> {
        return this.exclusive(accountId, async () => {
            const mayExpunge = await this.isOwner(accountId, actingUserId);
            const reached = await this.providerFor(accountId);
            if (!reached) {
                throw new Error("This account is not configured");
            }
            const { provider } = reached;
            try {
                const folders = await provider.listFolders();
                const pathOf = (role: string) => folders.find((folder) => folder.specialUse === role)?.path;
                const junk = pathOf("junk");
                const destination = to === "inbox" ? (pathOf("inbox") ?? "INBOX") : pathOf(to);
                if (to === "junk" && !destination) {
                    throw new Error("This account has no Junk folder");
                }

                const byPath = groupByUpstreamPath(messages, fallbackPath);

                if (
                    to === "trash" &&
                    !mayExpunge &&
                    [...byPath.keys()].some((path) => !destination || path === destination)
                ) {
                    throw new Error(onlyTheOwnerExpunges);
                }

                const moved: Container[] = [];
                for (const [path, group] of byPath) {
                    const uids = group.map((message) => numberAt(message, "uid") ?? 0);
                    if (to === "trash" && (!destination || path === destination)) {
                        await provider.deleteMessages(path, uids);
                    } else if (!destination || path === destination || (to === "inbox" && path !== junk)) {
                        continue;
                    } else {
                        await provider.moveMessages(path, uids, destination);
                    }
                    moved.push(...group);
                }
                await this.removeMessages(moved);
                return moved.length;
            } finally {
                await provider.close();
            }
        });
    }

    /**
     * Empty Trash, or Junk (ADR 0164): every mail in the mailbox deleted for good, there and here.
     *
     * The account owner's alone, for the reason {@link moveMail} gives for deleting one mail for good
     * (ADR 0164).
     */
    async emptyMailbox(accountId: string, folder: Container, actingUserId?: string): Promise<number> {
        const path = textAt(folder, "path");
        if (!path || !isolatedRoles.has(textAt(folder, "role") ?? "")) {
            throw new Error("Only Trash and Junk can be emptied");
        }
        if (!(await this.isOwner(accountId, actingUserId))) {
            throw new Error(onlyTheOwnerExpunges);
        }
        return this.exclusive(accountId, async () => {
            const reached = await this.providerFor(accountId);
            if (!reached) {
                throw new Error("This account is not configured");
            }
            try {
                await reached.provider.emptyFolder(path);
            } finally {
                await reached.provider.close();
            }
            // Every mail read from this mailbox, wherever it was filed — a folder emptied before Trash
            // kept conversations of its own may still have mail from it in a conversation elsewhere.
            const index = await this.accountIndex(accountId);
            const messages = [...(await index.messages()).entries()]
                .filter(([key]) => pathOfKey(key) === path)
                .map(([, message]) => message);
            await this.removeMessages(messages);
            const links: Container[] = [];
            for await (const child of this.deps.client.iterateChildren(folder.id)) {
                if (child.type === "link") {
                    links.push(child);
                }
            }
            for (const link of links) {
                await this.deps.client.deleteContainer(link.id);
            }
            return messages.length;
        });
    }

    /**
     * The server's drafts mailbox, in both directions (ADR 0164).
     *
     * A draft saved in another client is a message in this mailbox, and mirroring it as mail made it a
     * received message nobody could edit or send. It becomes a `mail-draft` here instead — in the
     * conversation it answers when that is mirrored, in this folder when it starts one — and drafts
     * written here are saved into the same mailbox by {@link saveDraft}, so the two are one set.
     *
     * **A draft is its `Message-ID`, not its uid.** IMAP cannot change a message, so every client saves
     * a draft by appending a new copy and removing the old one: the uid changes on every save and the
     * `Message-ID` stays. A copy under a uid this side does not know is somebody's newer save of a draft
     * already here, or a new draft; a draft whose uid and `Message-ID` have both left the mailbox was sent
     * or thrown away elsewhere, and goes here too.
     *
     * **The newer save wins, silently** (mirrors are last-write-wins). A save made here records its uid
     * under the account's lock, so a pass never reads this side's own save back as somebody else's.
     */
    private async syncDrafts(
        provider: MailProvider,
        folder: Container,
        index: () => Promise<AccountIndex>
    ): Promise<number | undefined> {
        const path = textAt(folder, "path");
        if (!path) {
            return undefined;
        }
        await this.forgetMirroredDrafts(folder, path, index);

        const listing = await provider.listUids(path);
        const present = new Set(listing.uids);
        const local = await this.localDrafts(folder);
        const known = upstreamUidsAt(local, path);
        const unknown = listing.uids.filter((uid) => !known.has(uid));
        const newest = newestByMessageId(await provider.fetchUids(path, unknown.slice(-draftWindow)));

        for (const message of newest.values()) {
            const existing = local.get(message.messageId);
            try {
                if (!existing) {
                    local.set(message.messageId, await this.createDraft(folder, message, path, index));
                    continue;
                }
                const upstream = upstreamOf(existing);
                // This side's own save, still there and newer than the copy in hand: that copy is the one
                // the save is removing, not an edit made somewhere else.
                if (
                    upstream?.path === path &&
                    upstream.uid !== undefined &&
                    present.has(upstream.uid) &&
                    upstream.uid > message.uid
                ) {
                    continue;
                }
                await this.updateDraft(existing, message, path);
            } catch (error) {
                this.deps.logger.warn(`could not mirror the draft ${path}:${message.uid}`, error);
            }
        }

        // Past the window, a draft not read this pass may only not have been reached, and nothing is
        // taken to be gone on the strength of a partial reading.
        if (unknown.length <= draftWindow) {
            await this.dropVanishedDrafts(local, path, present, newest);
        }
        return listing.uids.length;
    }

    /**
     * Each draft here last seen at `path` that is neither in `newest` nor still listed under its uid:
     * its upstream forgotten, then the draft deleted.
     */
    private async dropVanishedDrafts(
        local: Map<string, Container>,
        path: string,
        present: Set<number>,
        newest: Map<string, MailMessage>
    ): Promise<void> {
        for (const draft of local.values()) {
            const upstream = upstreamOf(draft);
            if (!upstream || upstream.path !== path || newest.has(upstream.messageId)) {
                continue;
            }
            if (upstream.uid !== undefined && present.has(upstream.uid)) {
                continue;
            }
            // Forgotten before it is removed, so that the deletion does not ask the server to take
            // out a draft it has just said is not there.
            await this.deps.client.updateContainer(draft.id, { config: { ...configOf(draft), upstream: null } });
            await this.deps.client.deleteContainer(draft.id);
        }
    }

    /**
     * Everything in the drafts folder that is not an unsent mail, put back where it belongs.
     *
     * The folder holds drafts and links to drafts, and nothing else (ADR 0027, 0164). Three ways it
     * came to hold ordinary mail, all of them historical and none of them self-correcting:
     *
     * - Before ADR 0164 the drafts mailbox was polled like any other, so every draft was mirrored as
     *   a **received message**. `forgetMirroredDrafts` takes those out, but it runs **once** per
     *   account and a history import or a search click runs after it and files them again.
     * - A draft mirrored that way **starts a conversation**, and a conversation is homed where its
     *   first mail landed (ADR 0027) — in Drafts. The real reply that arrives tomorrow joins it, so
     *   removing the draft-message leaves the conversation standing in Drafts with live mail in it,
     *   which is what "the drafts folder still contains non-draft mails" is.
     * - And a draft mirrored as mail that joined a conversation **elsewhere** left a link here, which
     *   goes on drawing the row it points at long after the draft itself was sent.
     *
     * So this runs every pass rather than once: a repair guarded by a flag is a repair that happens
     * before the thing that undoes it. It costs one listing of a folder that holds a handful of rows,
     * and writes nothing at all when there is nothing wrong — which is the steady state.
     */
    private async tidyDrafts(folder: Container, folders: Container[]): Promise<void> {
        const path = textAt(folder, "path");
        const children: Container[] = [];
        for await (const child of this.deps.client.iterateChildren(folder.id)) {
            children.push(child);
        }

        /** What is reachable from this folder and is a message: directly, through a link, in a thread. */
        const reachable: Container[] = [];
        const threads: Container[] = [];
        for (const child of children) {
            if (child.type === "mail-message") {
                reachable.push(child);
            } else if (child.type === "mail-thread") {
                threads.push(child);
                for await (const inThread of this.deps.client.iterateChildren(child.id)) {
                    if (inThread.type === "mail-message") {
                        reachable.push(inThread);
                    }
                }
            } else if (child.type === "link" && child.linkTo) {
                const target = await this.deps.client.getContainer(child.linkTo).catch(() => undefined);
                if (target?.type === "mail-message" && !target.deletedAt) {
                    reachable.push(target);
                }
            }
        }

        // Mail read out of the drafts mailbox is not mail. It goes, wherever in the account it was
        // filed, and the conversations it leaves behind are counted again or removed
        // (`removeMessages`) — the drafts pass then brings each one back as the draft it is.
        const mirroredDrafts = path ? reachable.filter((message) => textAt(message, "path") === path) : [];
        if (mirroredDrafts.length > 0) {
            this.deps.logger.info(`${path}: taking ${mirroredDrafts.length} draft(s) mirrored as mail out again`);
            await this.removeMessages(mirroredDrafts);
        }

        // A link is this folder's record of an unsent mail filed elsewhere. One pointing at anything
        // else — a message, a container that has gone, a draft that was sent — is a row for something
        // that is not in Drafts, and only the pointer is removed: the target stays where it is.
        for (const child of children) {
            if (child.type !== "link") {
                continue;
            }
            const target = child.linkTo
                ? await this.deps.client.getContainer(child.linkTo).catch(() => undefined)
                : undefined;
            if (target?.type === "mail-draft" && !target.deletedAt) {
                continue;
            }
            await this.deps.client.deleteContainer(child.id).catch((error: unknown) => {
                this.deps.logger.warn(`could not remove the stale link ${child.id} from Drafts`, error);
            });
        }

        for (const thread of threads) {
            await this.rehome(thread, folder, folders);
        }
    }

    /**
     * A conversation standing in the drafts folder, moved to the folder its mail actually came from.
     *
     * Where it *started*, which is the rule a conversation is homed by (ADR 0027): the mailbox the
     * oldest message still in it was read from. The link that folder already holds to one of those
     * messages is dropped on the way, or the move would put the conversation's own row beside a
     * pointer to the same exchange.
     *
     * An empty one is removed. One holding nothing but a draft is left exactly where it is: there is
     * no mail in it to say where it belongs, and somebody's unfinished answer is not something to
     * guess with.
     */
    private async rehome(thread: Container, from: Container, folders: Container[]): Promise<void> {
        const current = await this.deps.client.getContainer(thread.id).catch(() => undefined);
        if (!current || current.deletedAt || current.parentId !== from.id) {
            return;
        }
        const children: Container[] = [];
        for await (const child of this.deps.client.iterateChildren(thread.id)) {
            children.push(child);
        }
        const messages = children.filter((child) => child.type === "mail-message");
        if (messages.length === 0) {
            if (!children.some((child) => child.type === "mail-draft")) {
                await this.deps.client.deleteContainer(thread.id);
            }
            return;
        }
        const oldest = messages.reduce((left, right) =>
            (Date.parse(textAt(left, "date") ?? "") || 0) <= (Date.parse(textAt(right, "date") ?? "") || 0)
                ? left
                : right
        );
        const home = folders.find(
            (candidate) => candidate.id !== from.id && textAt(candidate, "path") === textAt(oldest, "path")
        );
        if (!home) {
            this.deps.logger.warn(`${thread.title} is in Drafts and its mail names no folder here`);
            return;
        }
        this.deps.logger.info(`moving the conversation ${thread.title} out of Drafts into ${home.title}`);
        await this.deps.client.moveContainer(thread.id, { parentId: home.id });
        if (isFiled(current)) {
            // Its links are its rows (FILED_VERSION), in whichever folder each mail arrived in.
            return;
        }
        const own = new Set(messages.map((message) => message.id));
        for await (const child of this.deps.client.iterateChildren(home.id)) {
            if (child.type === "link" && child.linkTo && own.has(child.linkTo)) {
                await this.deps.client.deleteContainer(child.id);
            }
        }
    }

    /**
     * What a fixed mirror can no longer produce, mended in the mail that is already here.
     *
     * Two repairs, one walk of the account, each under a version of its own:
     *
     * - **Conversations filed under a mangled key** ({@link MENDED_KEYS}). A conversation is keyed by
     *   the first id of a mail's `References`, and until {@link messageIdsIn} existed a header whose
     *   ids were separated by commas rather than spaces could not be split — the whole list became
     *   "the first id". Every such mail opened a conversation of its own under a key no other mail
     *   would ever produce, so a chain split at whichever reply first carried two references. The
     *   mangled key **contains** the id it should have been, so each of these can be put back
     *   without going to the server for a single header.
     * - **Links dated by the mirror rather than by their mail** ({@link MENDED_LINK_DATES}). See
     *   {@link linkDates}: a folder read newest-first is read by the rows' own dates, and a pointer
     *   to a mail from 2019 carrying the afternoon it was imported sorts as today.
     *
     * **Once per account, not every pass**, because nothing makes either any more — unlike the
     * drafts tidy, which repairs something the product itself keeps doing. The walk costs one
     * listing per folder, which is exactly what an ordinary pass is built not to do.
     */
    private async mendAccount(account: Container, folders: Container[]): Promise<void> {
        const keysOwed = (numberAt(account, "threadKeysMended") ?? 0) < MENDED_KEYS;
        const datesOwed = (numberAt(account, "linkDatesMended") ?? 0) < MENDED_LINK_DATES;
        const threadsOwed = (numberAt(account, "threadDatesMended") ?? 0) < MENDED_THREAD_DATES;
        const filedOwed = (numberAt(account, "mailFiledMended") ?? 0) < MENDED_FILED;
        if (!keysOwed && !datesOwed && !threadsOwed && !filedOwed) {
            return;
        }

        const { scopes, broken, conversations, links } = await this.walkForMending(folders);

        if (keysOwed) {
            await this.mendKeys(account, broken, scopes, links);
        }

        /*
         * The conversations first, and the links only once they are done — a link takes its dates
         * from what it points at, and one pass spending both budgets is a pass spending the minute's
         * six hundred writes on repairs while mail is arriving.
         */
        const threaded = threadsOwed ? await this.mendThreadDates(conversations) : false;
        const dated = datesOwed && (threaded || !threadsOwed) ? await this.mendLinkDates(links) : false;
        // Last, and only once the dates are settled, for the same reason the links wait for the
        // conversations: one repair's budget per pass.
        const settled = (!threadsOwed || threaded) && (!datesOwed || dated);
        const filed = filedOwed && settled ? await this.mendFiled(conversations, folders, links) : false;
        const current = await this.deps.client.getContainer(account.id);
        await this.deps.client.updateContainer(current.id, {
            config: {
                ...configOf(current),
                ...(keysOwed ? { threadKeysMended: MENDED_KEYS } : {}),
                ...(threaded ? { threadDatesMended: MENDED_THREAD_DATES } : {}),
                // Only when the whole of it was walked: a pass that stopped at its bound leaves the
                // mark where it was, and the next one carries on with what is left.
                ...(dated ? { linkDatesMended: MENDED_LINK_DATES } : {}),
                ...(filed ? { mailFiledMended: MENDED_FILED } : {})
            }
        });
    }

    /**
     * One walk of the account's folders for {@link mendAccount}: its conversations by key per scope,
     * those filed under a key nothing can match, all of them for the date repairs, and the links by
     * what they point at.
     */
    private async walkForMending(folders: Container[]): Promise<MendingWalk> {
        /** Conversations by key, in the scope they may be joined across — Trash and Junk keep theirs. */
        const scopes = new Map<string, Map<string, Container>>();
        const broken: { thread: Container; folder: Container; scope: string }[] = [];
        /** Every conversation of the account, for the dates below — the walk passes them anyway. */
        const conversations: Container[] = [];
        /** Links by what they point at: a message that moves takes its folder's rows with it. */
        const links = new Map<string, Container[]>();
        for (const folder of folders) {
            const scope = isolatedRoles.has(textAt(folder, "role") ?? "") ? folder.id : "";
            const known = scopes.get(scope) ?? new Map<string, Container>();
            scopes.set(scope, known);
            for await (const child of this.deps.client.iterateChildren(folder.id)) {
                if (child.type === "link" && child.linkTo) {
                    links.set(child.linkTo, [...(links.get(child.linkTo) ?? []), child]);
                    continue;
                }
                if (child.type !== "mail-thread") {
                    continue;
                }
                const key = textAt(child, "threadKey");
                if (!key) {
                    continue;
                }
                conversations.push(child);
                if (messageIdsIn(key).length > 1) {
                    broken.push({ thread: child, folder, scope });
                } else if (!known.has(key)) {
                    known.set(key, child);
                }
            }
        }
        return { scopes, broken, conversations, links };
    }

    /**
     * Puts each conversation filed under a mangled key back under the key it should have had: joined
     * to the conversation already there, or re-keyed where it stands ({@link MENDED_KEYS}).
     */
    private async mendKeys(
        account: Container,
        broken: MendingWalk["broken"],
        scopes: MendingWalk["scopes"],
        links: MendingWalk["links"]
    ): Promise<void> {
        if (broken.length > 0) {
            this.deps.logger.info(`${account.title}: ${broken.length} conversation(s) under a key nothing can match`);
        }
        for (const { thread, folder, scope } of broken) {
            const key = messageIdsIn(textAt(thread, "threadKey"))[0];
            if (!key) {
                continue;
            }
            const known = scopes.get(scope) ?? new Map<string, Container>();
            const target = known.get(key);
            if (!target || target.id === thread.id) {
                // Nothing here to join it to: re-keyed where it stands, so that the answer to it
                // — and the older half of it, if the import is still walking backwards — lands
                // in it.
                known.set(key, await this.rekey(thread, key));
                continue;
            }
            await this.joinConversation(thread, target, folder, key, links).catch((error: unknown) => {
                this.deps.logger.warn(`could not join ${thread.title} to the conversation it belongs to`, error);
            });
        }
    }

    /**
     * Every mail given its row in the folder it arrived in, and whether that was all of them
     * ({@link MENDED_FILED}).
     *
     * A conversation mirrored before {@link FILED_VERSION} has links only for the mail that arrived
     * somewhere other than where the conversation lives. This lists each such conversation once,
     * links whatever of its mail has no row in its own folder, and marks the conversation filed —
     * which is what takes the conversation's own row out of the list, now that its mail has rows.
     *
     * Bounded at {@link MENDED_PER_PASS} writes, and resumable by the mark on each conversation: one
     * already filed is passed over without a request, so each pass starts where the last one stopped.
     */
    private async mendFiled(
        conversations: Container[],
        folders: Container[],
        links: Map<string, Container[]>
    ): Promise<boolean> {
        const byPath = foldersByPath(folders);
        let written = 0;
        let mended = 0;
        for (const thread of conversations) {
            if (isFiled(thread)) {
                continue;
            }
            if (written >= MENDED_PER_PASS) {
                this.deps.logger.info(`filed the mail of ${mended} conversation(s); more to do on the next pass`);
                return false;
            }
            // Read again: joining a split conversation above may have emptied and removed it.
            const current = await this.deps.client.getContainer(thread.id).catch(() => undefined);
            if (!current || current.deletedAt || isFiled(current)) {
                continue;
            }
            written += await this.fileConversation(current, byPath, links);
            mended += 1;
        }
        if (mended > 0) {
            this.deps.logger.info(`filed the mail of ${mended} conversation(s) in the folders it arrived in`);
        }
        return true;
    }

    /**
     * One conversation of {@link mendFiled}: a row in its own folder for each of its mail that has none,
     * then the conversation marked filed. Answers the writes made, the mark included.
     */
    private async fileConversation(
        current: Container,
        byPath: Map<string, Container>,
        links: Map<string, Container[]>
    ): Promise<number> {
        let written = 0;
        for await (const child of this.deps.client.iterateChildren(current.id)) {
            if (child.type !== "mail-message") {
                continue;
            }
            // A mail read from a mailbox this account no longer mirrors has no folder to be a row
            // of; the conversation is still filed, because there is nothing more to do for it.
            const folder = byPath.get(textAt(child, "path") ?? "");
            const held = links.get(child.id) ?? [];
            if (!folder || held.some((link) => link.parentId === folder.id)) {
                continue;
            }
            const link = await this.rowFor(folder, child, current.id);
            links.set(child.id, [...held, link]);
            written += 1;
        }
        await this.deps.client.updateContainer(current.id, {
            config: { ...configOf(current), filed: FILED_VERSION }
        });
        return written + 1;
    }

    /**
     * Every conversation dated by the mail in it, and whether that was all of them.
     *
     * The dates come off the row that is already in hand: a conversation's summary says when its
     * first and last message were sent (ADR 0027), which is exactly what {@link threadDates} writes.
     * So the common case costs no reads at all — a write per conversation whose dates disagree with
     * its own summary, and nothing for one that has been filed since ADR 0184.
     *
     * A conversation with no summary is listed, because there is nowhere else its dates could come
     * from, and that is what the bound is for.
     */
    private async mendThreadDates(conversations: Container[]): Promise<boolean> {
        let looked = 0;
        let dated = 0;
        let failed = false;
        for (const thread of conversations) {
            if (looked >= MENDED_PER_PASS) {
                this.deps.logger.info(`dated ${dated} conversation(s); more to do on the next pass`);
                return false;
            }
            const stored = readSummary(thread);
            let summary = stored;
            if (!summary) {
                looked += 1;
                const children: Container[] = [];
                for await (const child of this.deps.client.iterateChildren(thread.id)) {
                    children.push(child);
                }
                summary = summarise(children);
            }
            const dates = threadDates(summary);
            if (!dates.sourceUpdatedAt || datedAlready(thread, dates)) {
                continue;
            }
            looked += 1;
            /*
             * **The dates alone where the summary is already stored**, and that is not an
             * optimisation: this row was read at the top of the pass, the repairs above it re-key
             * conversations as they go, and writing a `config` taken from the copy in hand would put
             * the mangled key back (`containers.update` replaces `config` wholesale). A conversation
             * with no summary is re-read for exactly that reason.
             */
            const written = stored
                ? dates
                : await this.deps.client.getContainer(thread.id).then(
                      (current) => ({ config: withSummary(current, summary), ...dates }),
                      () => undefined
                  );
            if (!written) {
                continue;
            }
            const wrote = await this.deps.client.updateContainer(thread.id, written).then(
                () => true,
                (error: unknown) => {
                    // A refused write — the minute's budget, most likely — is work still owed, and
                    // the mark is what remembers that.
                    this.deps.logger.warn(`could not date the conversation ${thread.id} by its mail`, error);
                    return false;
                }
            );
            failed ||= !wrote;
            dated += wrote ? 1 : 0;
        }
        if (dated > 0) {
            this.deps.logger.info(`dated ${dated} conversation(s) by the mail in them`);
        }
        return !failed;
    }

    /**
     * Every link given the dates of the mail it stands for, and whether that was all of them.
     *
     * One read per target and a write per link, bounded at {@link MENDED_PER_PASS} targets so that a
     * mailbox with thousands of pointers in it is dated over a few passes rather than in one that
     * holds the account's turn for a minute.
     *
     * **Only a link with no dates is looked at**, and that is what lets the bound make progress. A
     * link that has them was given them from a message, and a message's date does not move. Counting
     * those as well — which is what this did — walked the same first two hundred targets every pass,
     * found them all dated, stopped at the bound, and never reached the undated links behind them.
     */
    private async mendLinkDates(links: Map<string, Container[]>): Promise<boolean> {
        let looked = 0;
        let dated = 0;
        let failed = false;
        for (const [targetId, all] of links) {
            const pointers = all.filter((link) => !link.sourceCreatedAt || !link.sourceUpdatedAt);
            if (pointers.length === 0) {
                continue;
            }
            if (looked >= MENDED_PER_PASS) {
                this.deps.logger.info(`dated ${dated} link(s); more to do on the next pass`);
                return false;
            }
            looked += 1;
            const target = await this.deps.client.getContainer(targetId).catch(() => undefined);
            if (!target || target.deletedAt) {
                continue;
            }
            const dates = linkDates(target);
            if (!dates.sourceCreatedAt) {
                continue;
            }
            for (const link of pointers) {
                if (datedAlready(link, dates)) {
                    continue;
                }
                const wrote = await this.deps.client.updateContainer(link.id, dates).then(
                    () => true,
                    (error: unknown) => {
                        this.deps.logger.warn(`could not date the link ${link.id} by its mail`, error);
                        return false;
                    }
                );
                failed ||= !wrote;
                dated += wrote ? 1 : 0;
            }
        }
        if (dated > 0) {
            this.deps.logger.info(`dated ${dated} link(s) by the mail they point at`);
        }
        return !failed;
    }

    /** A conversation and its mail, under the key the conversation should always have had. */
    private async rekey(thread: Container, key: string): Promise<Container> {
        for await (const child of this.deps.client.iterateChildren(thread.id)) {
            if (child.type !== "mail-message" && child.type !== "mail-draft") {
                continue;
            }
            await this.deps.client.updateContainer(child.id, { config: { ...configOf(child), threadKey: key } });
        }
        const current = await this.deps.client.getContainer(thread.id);
        return this.deps.client.updateContainer(thread.id, { config: { ...configOf(current), threadKey: key } });
    }

    /**
     * Everything in one conversation moved into another, and the emptied one removed.
     *
     * The folder the emptied conversation stood in keeps a row for the mail it held, as a link — the
     * same record ADR 0027 leaves when a reply arrives in `INBOX` for an exchange that started in
     * `Sent`. Without it, mending a split would take a folder's mail out of it.
     *
     * A message the target already holds — the same mailbox and uid, which is the only thing that
     * makes two containers the same mail — is dropped rather than moved, so a conversation cannot
     * come out of this with the same mail in it twice.
     */
    private async joinConversation(
        thread: Container,
        target: Container,
        folder: Container,
        key: string,
        links: Map<string, Container[]>
    ): Promise<void> {
        const held = await this.mailHeldBy(target);
        // Collected before anything moves: this level is being taken apart as it is read.
        const children: Container[] = [];
        for await (const child of this.deps.client.iterateChildren(thread.id)) {
            children.push(child);
        }

        this.deps.logger.info(`joining ${thread.title} into the conversation keyed ${key}`);
        const moved: Container[] = [];
        for (const child of children) {
            if (child.type === "mail-message" && held.has(`${textAt(child, "path")}:${numberAt(child, "uid")}`)) {
                await this.deps.client.deleteContainer(child.id);
                continue;
            }
            await this.deps.client.moveContainer(child.id, { parentId: target.id });
            if (child.type === "mail-message" || child.type === "mail-draft") {
                await this.deps.client.updateContainer(child.id, { config: { ...configOf(child), threadKey: key } });
                moved.push(child);
            }
        }

        await this.relink(moved, target, folder, links);

        await this.deps.client.deleteContainer(thread.id);
        await this.resummarise([target.id]);
    }

    /** The mail a conversation already holds, by the mailbox and uid each was read from (`path:uid`). */
    private async mailHeldBy(target: Container): Promise<Set<string>> {
        const held = new Set<string>();
        for await (const child of this.deps.client.iterateChildren(target.id)) {
            if (child.type === "mail-message") {
                held.add(`${textAt(child, "path")}:${numberAt(child, "uid")}`);
            }
        }
        return held;
    }

    /**
     * The links of mail just moved into `target` pointed at it as their conversation, and a row in
     * `folder` for each moved mail that had none.
     */
    private async relink(
        moved: Container[],
        target: Container,
        folder: Container,
        links: Map<string, Container[]>
    ): Promise<void> {
        for (const message of moved) {
            for (const link of links.get(message.id) ?? []) {
                const current = await this.deps.client.getContainer(link.id).catch(() => undefined);
                if (current) {
                    await this.deps.client.updateContainer(link.id, {
                        config: { ...configOf(current), conversation: target.id }
                    });
                }
            }
            // The folder this conversation stood in still holds the mail, and now holds it elsewhere —
            // and a row for it even when that is where the target lives, because every mail is a row
            // of its folder (FILED_VERSION). Dated by the mail, as every link is (`linkDates`).
            if ((links.get(message.id) ?? []).length === 0) {
                links.set(message.id, [await this.rowFor(folder, message, target.id)]);
            }
        }
    }

    /** Every draft the drafts folder lists — its own, and the ones it links to — by `Message-ID`. */
    private async localDrafts(folder: Container): Promise<Map<string, Container>> {
        const children: Container[] = [];
        for await (const child of this.deps.client.iterateChildren(folder.id)) {
            children.push(child);
        }
        const found = new Map<string, Container>();
        for (const child of children) {
            const draft =
                child.type === "link" && child.linkTo
                    ? await this.deps.client.getContainer(child.linkTo).catch(() => undefined)
                    : child;
            if (child.type === "link" && draft?.deletedAt) {
                // A link to a draft that was sent or thrown away. The platform trashes these with the
                // draft, and until the tree's settle stopped restoring them a second later every one
                // stayed behind in Drafts — so they are swept here, where the targets are read anyway.
                await this.deps.client.deleteContainer(child.id).catch((error: unknown) => {
                    this.deps.logger.warn(`could not remove the link ${child.id} to a deleted draft`, error);
                });
                continue;
            }
            const messageId = draft?.type === "mail-draft" && !draft.deletedAt ? textAt(draft, "messageId") : undefined;
            if (draft && messageId) {
                found.set(messageId, draft);
            }
        }
        return found;
    }

    /** A draft the server has and this side does not: filed where a reply written here would be. */
    private async createDraft(
        folder: Container,
        message: MailMessage,
        path: string,
        index: () => Promise<AccountIndex>
    ): Promise<Container> {
        const answers = message.inReplyTo !== undefined || message.references.length > 0;
        const indexed = answers ? (await index()).threads.get(threadKeyOf(message)) : undefined;
        // The index is built once a pass, and a conversation in it may have gone since: the pass that
        // turns drafts mirrored as mail into drafts deletes the threads it empties, and those are
        // exactly the conversations these drafts answer. Creating inside one is a 409.
        const thread =
            indexed && !(await this.deps.client.getContainer(indexed.id).catch(() => undefined))?.deletedAt
                ? indexed
                : undefined;
        const draft = await this.deps.client.createContainer({
            type: "mail-draft",
            parentId: thread?.id ?? folder.id,
            title: message.subject || "Draft",
            config: { ...draftFieldsOf(message, path), answering: null, attachmentIds: [] }
        });
        await this.deps.client.writeContent(draft.id, message.markdown, "replace");
        if (thread) {
            // Linked now rather than when the event arrives: the next pass finds drafts through the
            // folder's links, and one it cannot find is one it would create a second time.
            await this.drafts.follow({ containerId: draft.id, change: "created" });
        }
        return this.draftAttachments(draft, message);
    }

    /** Somebody's newer save of a draft that is already here. Theirs is the newer, so theirs is kept. */
    private async updateDraft(draft: Container, message: MailMessage, path: string): Promise<Container> {
        const current = await this.deps.client.getContainer(draft.id);
        const updated = await this.deps.client.updateContainer(draft.id, {
            title: message.subject || "Draft",
            config: { ...configOf(current), ...draftFieldsOf(message, path) }
        });
        await this.deps.client.writeContent(draft.id, message.markdown, "replace");
        return this.draftAttachments(updated, message);
    }

    /** A draft's attachments, as files under it and in the list the composer sends with it. */
    private async draftAttachments(draft: Container, message: MailMessage): Promise<Container> {
        if (message.attachments.length === 0) {
            return draft;
        }
        await this.storeAttachments(draft, message);
        const files: string[] = [];
        for await (const child of this.deps.client.iterateChildren(draft.id)) {
            if (child.type === "file") {
                files.push(child.id);
            }
        }
        const current = await this.deps.client.getContainer(draft.id);
        return this.deps.client.updateContainer(draft.id, { config: { ...configOf(current), attachmentIds: files } });
    }

    /**
     * Drafts an earlier version mirrored as received mail, taken out once (ADR 0164). The same pass then
     * reads the mailbox again and brings each one back as the draft it is.
     *
     * The folder's read marks go with them, so the flag pass stops asking about mail that is no longer
     * mirrored as mail.
     */
    private async forgetMirroredDrafts(
        folder: Container,
        path: string,
        index: () => Promise<AccountIndex>
    ): Promise<void> {
        const current = await this.deps.client.getContainer(folder.id);
        if (configOf(current).draftsAsDrafts === true) {
            return;
        }
        const mirrored = [...(await (await index()).messages()).entries()]
            .filter(([key]) => pathOfKey(key) === path)
            .map(([, message]) => message);
        if (mirrored.length > 0) {
            this.deps.logger.info(
                `${path}: ${mirrored.length} draft(s) were mirrored as mail; mirroring them as drafts`
            );
            await this.removeMessages(mirrored);
        }
        const kept = { ...configOf(current) };
        for (const key of ["lastUid", "flagModseq", "flagDigest", "oldestUid", "historyComplete", "gapsChecked"]) {
            delete kept[key];
        }
        await this.deps.client.updateContainer(current.id, { config: { ...kept, draftsAsDrafts: true } });
    }

    /**
     * A draft written here, saved into the server's drafts mailbox (ADR 0164) — what makes it the same
     * draft in every other client.
     *
     * `markdown` is the composer's: the body is the draft's CRDT, which this service does not hold and
     * the browser that has just typed it does. The headers are read here, from the container.
     *
     * Under the account's lock, with the uid recorded before the lock is let go, so a pass can never read
     * this save back as an edit from somewhere else. Nothing happens for an account whose server has no
     * drafts mailbox: creating a mailbox on somebody's server is not a side effect of typing.
     */
    async saveDraft(accountId: string, draftId: string, markdown: string, fromName = ""): Promise<SavedDraft> {
        return this.exclusive(accountId, async () => {
            const folder = await this.drafts.upstreamFolder(accountId);
            const path = folder ? textAt(folder, "path") : undefined;
            const draft = await this.deps.client.getContainer(draftId);
            if (!path || draft.type !== "mail-draft" || draft.deletedAt) {
                return { saved: false };
            }
            const reached = await this.providerFor(accountId);
            if (!reached) {
                return { saved: false };
            }
            const { provider, settings } = reached;
            const messageId =
                textAt(draft, "messageId") ?? `<${randomUUID()}@${domainOf(settings.address || settings.username)}>`;
            try {
                const saved = await provider.saveDraft(path, {
                    messageId,
                    to: stringsAt(draft, "to"),
                    cc: stringsAt(draft, "cc"),
                    subject: textAt(draft, "subject") ?? draft.title,
                    markdown,
                    inReplyTo: textAt(draft, "inReplyTo") || undefined,
                    references: stringsAt(draft, "references"),
                    fromName
                });
                // Read again: the headers may have been written while the save was on the wire.
                const current = await this.deps.client.getContainer(draftId);
                if (current.deletedAt) {
                    // Thrown away while it was being saved, so the copy just made is the one left over.
                    await provider.removeDraft(path, messageId);
                    return { saved: false };
                }
                await this.deps.client.updateContainer(draftId, {
                    config: { ...configOf(current), messageId, upstream: { path, uid: saved.uid } }
                });
                // Handed back, not only written. `ctx.containers.get` answers a plugin out of the
                // shell's own store (ADR 0135), which the push has not necessarily reached yet — so a
                // composer merging its headers onto what it reads there can write this pointer back
                // out of the container moments after it was put in, and the sent mail then had no
                // upstream copy to take away. The composer keeps what this answers with and merges it
                // into every write of its own.
                return { saved: true, messageId, upstream: { path, uid: saved.uid } };
            } finally {
                await provider.close();
            }
        });
    }

    /**
     * A draft sent or thrown away here: every copy of it taken out of the server's drafts mailbox.
     *
     * **The `Message-ID` is what identifies the copy, and the mailbox is a fallback chain.** The
     * pointer {@link saveDraft} records is the direct answer; when it is missing — a container whose
     * config was written over by a composer reading a stale row, a draft saved by a version before it
     * existed — the account's own drafts mailbox is asked instead, because that is the only mailbox
     * this plugin ever appends a draft to. Without the fallback a draft with an id and no pointer was
     * left upstream for ever, which is what "sending does not delete the draft" was.
     */
    async discardDraft(draft: Container): Promise<void> {
        const messageId = textAt(draft, "messageId");
        if (!messageId) {
            return;
        }
        const account = await this.drafts.accountOf(draft);
        if (!account) {
            return;
        }
        const path = upstreamOf(draft)?.path ?? textAt((await this.drafts.upstreamFolder(account.id)) ?? draft, "path");
        if (!path) {
            return;
        }
        await this.exclusive(account.id, async () => {
            const reached = await this.providerFor(account.id);
            if (!reached) {
                return;
            }
            try {
                await reached.provider.removeDraft(path, messageId);
            } finally {
                await reached.provider.close();
            }
        });
    }

    /**
     * The same removal, on a connection the caller already holds.
     *
     * What {@link discardDraft} does when the account is **already** open and locked — sending, where
     * the draft that has just become a mail has to stop being a draft upstream in the same breath.
     * Taking a second connection for it would mean a second IMAP login on the path a person is
     * waiting on, and waiting for the account's lock from inside the lock would deadlock.
     */
    async removeDraftWith(provider: MailProvider, accountId: string, draft: Container): Promise<boolean> {
        const messageId = textAt(draft, "messageId");
        const path = upstreamOf(draft)?.path ?? textAt((await this.drafts.upstreamFolder(accountId)) ?? draft, "path");
        if (!messageId || !path) {
            return false;
        }
        await provider.removeDraft(path, messageId);
        return true;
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
            const index = await this.accountIndex(accountId);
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
    ): Promise<{ container: Container; created: boolean }> {
        for await (const child of this.deps.client.iterateChildren(thread.id)) {
            if (textAt(child, "messageId") === message.messageId) {
                await this.storeAttachments(child, message);
                // Not created, and the caller needs to know: counting this into the conversation's
                // row would add one to it on every re-read of a folder's window.
                return { container: child, created: false };
            }
        }
        return { container: await this.createMessage(thread, message, path, account), created: true };
    }

    /**
     * This folder's row for one mail the server put in it: a link to the message (ADR 0027).
     *
     * The link points at the **message**, not at the conversation holding it, because the folder is a
     * record of what the server put in it: a `Sent` folder whose rows were conversations would show
     * you the last thing the *other* person said under the heading "Sent". Opening one still lands in
     * the conversation — the reader walks up — so nothing is lost by pointing at the smaller thing.
     *
     * **Also when the conversation lives in this folder** ({@link FILED_VERSION}). It used to be
     * nothing then, on the grounds that the conversation's own row was already here — but that row
     * is one row for the whole exchange, so the second mail you sent in a thread you had started was
     * not in `Sent` at all, and the row that was drew the other person's latest answer.
     *
     * **And the conversation is written on the link**, in the link's own config. A row drawn from one
     * of these is opened as its conversation and *referenced* as its conversation (ADR 0027), and
     * without this the list would have to read the message's parent to find out which — one request
     * per link row, on every listing, which is the cost this whole shape exists to avoid.
     */
    private async fileHere(folder: Container, home: Container, target: Container, index: AccountIndex): Promise<void> {
        const linked = index.links.get(folder.id) ?? new Set<string>();
        if (linked.has(target.id)) {
            return;
        }
        await this.rowFor(folder, target, home.id);
        linked.add(target.id);
        index.links.set(folder.id, linked);
    }

    /** The link that gives `mail` its row in `folder`, naming `conversationId` and dated by the mail. */
    private async rowFor(folder: Container, mail: Container, conversationId: string): Promise<Container> {
        // No title: a link's title is its target's (§2.3), and a copy taken now is a copy that goes
        // stale the first time the subject is corrected. The **dates** are copied, because those the
        // platform cannot take from a target: a row is ordered by its own `sourceUpdatedAt`, and a
        // link left without one is dated the moment the mirror wrote it — so a folder ordered newest
        // first put every link to a mail from 2019 at the top on the afternoon of the import
        // (ADR 0184).
        return await this.deps.client.createContainer({
            type: "link",
            parentId: folder.id,
            title: "",
            linkTo: mail.id,
            config: { conversation: conversationId },
            ...linkDates(mail)
        });
    }

    /**
     * A conversation, opened where its first mail landed.
     *
     * Which since ADR 0027 is not necessarily where the *next* one will arrive: you send a mail, the
     * server files the copy in `Sent`, and the answer lands in `INBOX`. The conversation belongs
     * where it started, and `INBOX` gets a link to the reply.
     */
    private async openConversation(folder: Container, title: string, key: string): Promise<Container> {
        return await this.deps.client.createContainer({
            type: "mail-thread",
            parentId: folder.id,
            title,
            // Filed from its first mail: everything that lands in it from now on is linked where it
            // arrived, so there is nothing of an older reading for `mendAccount` to mend in it.
            config: { threadKey: key, filed: FILED_VERSION }
        });
    }

    /**
     * The conversation's stored row, with one more message counted into it (ADR 0027).
     *
     * Counted forward rather than recomputed, because the message is in hand and listing the
     * conversation to discover what was just written into it is the cost this whole mechanism exists
     * to avoid. Answers with the thread as it now stands, so a caller holding it in an index is not
     * left with the copy from before.
     *
     * A failure is logged and swallowed: the summary is derived state, a reader that finds it stale
     * shows yesterday's sender on one row, and a mail that arrived is worth more than a tidy row.
     */
    private async summarised(thread: Container, message: Container): Promise<Container> {
        try {
            const summary = withMessage(readSummary(thread), message);
            return await this.deps.client.updateContainer(thread.id, {
                config: withSummary(thread, summary),
                ...threadDates(summary)
            });
        } catch (error) {
            this.deps.logger.warn(`could not summarise ${thread.title}`, error);
            return thread;
        }
    }

    /**
     * Conversations whose rows have changed in a way that cannot be counted forward.
     *
     * A flag read back from the server is the case: a mail becoming read does not mean the
     * conversation has nothing unread left in it, and one becoming unread again has to make the row
     * bold. Both need the whole conversation counted, so this lists it — once per conversation that
     * actually moved, which with `CONDSTORE` is a handful per pass and on a quiet mailbox is none.
     */
    private async resummarise(threadIds: Iterable<string>): Promise<void> {
        for (const threadId of threadIds) {
            try {
                const thread = await this.deps.client.getContainer(threadId);
                if (thread.type !== "mail-thread") {
                    continue;
                }
                const children: Container[] = [];
                for await (const child of this.deps.client.iterateChildren(threadId)) {
                    children.push(child);
                }
                const summary = summarise(children);
                // The dates as well as the count: a conversation is *ordered* by these (ADR 0184),
                // and a recount that left them behind is a row that has moved in the list without
                // moving in the folder.
                await this.deps.client.updateContainer(threadId, {
                    config: withSummary(thread, summary),
                    ...threadDates(summary)
                });
            } catch (error) {
                this.deps.logger.warn(`could not count the conversation ${threadId}`, error);
            }
        }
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
            threadKey: threadKey ?? threadKeyOf(message),
            bodyDecoded: BODY_DECODED
        };

        const container = await this.deps.client.createContainer({
            type: "mail-message",
            parentId: parent.id,
            title: message.subject,
            config: config as unknown as Record<string, unknown>,
            // When it was sent, on the platform's own column (ADR 0184). There is no second date: a
            // mail is not edited after it leaves, so `shownUpdatedAt` falls through to this one and a
            // mailbox imported this afternoon is dated by its mail rather than by the import.
            ...(message.date ? { sourceCreatedAt: message.date } : {})
        });

        // The body goes through the platform, which writes it into the container's `document@1`
        // document as a full peer (ADR 0010). This is why a mirrored mail is searchable the moment it
        // lands and readable by the agent without this plugin running.
        await this.deps.client.writeContent(container.id, message.markdown, "replace");
        await this.storeHtml(container, message);
        await this.storeAttachments(container, message);
        await this.announce(container, message, path, account);
        // Whoever it was from or to is somebody the composer can offer now, not after the next walk.
        noteMessage(account.id, container);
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
        // **Not for a mail this account sent.** "A mail arrived" is the event, and the copy of your
        // own message that the server files in `Sent` is not one — nor is the copy that comes back to
        // your Inbox when you write to yourself, or address a list you are on. Sent from Outlook and
        // mirrored here a minute later, it read as news and was announced as news.
        if (sameAddress(message.from?.address, textAt(account, "address"))) {
            return;
        }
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
                title: attachment.filename,
                // An attachment is as old as the mail it came in. Without this, a search for files
                // from March finds none of the ones that arrived in March.
                ...(message.date ? { sourceCreatedAt: message.date } : {})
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
