/**
 * Which message texts a transcript already has, and which of them it may not trust yet.
 *
 * A message's text is read once and kept, because a mirrored message is not a document anybody is
 * typing into — but "once" was taken literally, and three things made the kept copy wrong for good:
 *
 * - **An edit.** The mirror rewrites the text and stamps `editedAt`, and a cache keyed only by id
 *   drew "edited" beside the words from before the edit until the room was left.
 * - **A create racing its own text.** The mirror makes the container and writes its body a moment
 *   later (`storeMessage`). A reload that landed in between read an empty body, and it was
 *   remembered as a message with nothing in it. The platform announces the write when it settles
 *   (ADR 0135), and {@link settledBodies} is what the transcript does with that.
 * - **A failed read.** Every message asked for was recorded as empty, so one timeout put a page of
 *   confidently blank messages on screen that nothing would ever ask about again.
 *
 * So an answer that may still be about to change is kept **with the text it is waiting to stop
 * being** (`awaiting`), and asked again until either the text moves or {@link SETTLE_MS} has passed.
 * A failed read records nothing at all. Only a successful answer counts as an answer.
 */

/** How long after a create or an edit an unchanged answer is still suspected of being early. */
export const SETTLE_MS = 30_000;

export interface BodyEntry {
    text: string;
    /** The `editedAt` this text was read against. A different one on the row means it is out of date. */
    editedAt: string;
    /** When the version being waited for began: the container's creation, or when the edit was seen. */
    since: number;
    /**
     * The text that, if it comes back again, means the write has not landed yet — `""` after a create,
     * the pre-edit words after an edit. Absent once the answer has moved and can be believed.
     */
    awaiting?: string;
}

export interface BodyRow {
    id: string;
    editedAt: string;
    /** The container's `createdAt`, which is when the mirror's write of its text was about to happen. */
    createdAt: string;
    /**
     * False when the mirror said the message has no words (`MessageInfo.hasText`). Such a row is never
     * asked about: it has no content document, so the desktop and Android copies cannot answer a batch
     * that names it, and one screenshot on a page sent every text on it over the network.
     */
    hasText?: boolean;
}

/** Whether this row's text has to be asked for (again). */
function wants(row: BodyRow, entry: BodyEntry | undefined, now: number): boolean {
    if (row.hasText === false) {
        return false;
    }
    if (!entry || entry.editedAt !== row.editedAt) {
        return true;
    }
    return entry.awaiting !== undefined && now - entry.since < SETTLE_MS;
}

/** The ids among `rows` whose text is missing, out of date, or not yet believable. */
export function wantedBodies(
    rows: readonly BodyRow[],
    cache: ReadonlyMap<string, BodyEntry>,
    now: number
): BodyRow[] {
    return rows.filter((row) => wants(row, cache.get(row.id), now));
}

/**
 * The cache after an answer for `asked`.
 *
 * `answer` undefined is a read that **failed**, and changes nothing: the rows stay wanted, and the
 * next reload asks for them again. An id missing from a successful answer — unreadable, or a read the
 * server gave up on — is kept waiting like an empty create, so it is retried within the window and
 * not beyond it.
 */
export function recordBodies(
    asked: readonly BodyRow[],
    cache: ReadonlyMap<string, BodyEntry>,
    answer: ReadonlyMap<string, string> | undefined,
    now: number
): Map<string, BodyEntry> {
    const next = new Map(cache);
    if (!answer) {
        return next;
    }
    for (const row of asked) {
        const previous = cache.get(row.id);
        const text = answer.get(row.id);
        let since: number;
        let awaiting: string | undefined;
        if (previous && previous.editedAt === row.editedAt) {
            // Asking again about the same version: still waiting for what it was waiting for.
            since = previous.since;
            awaiting = previous.awaiting;
        } else if (previous) {
            // An edit: the words from before it are the answer that proves nothing.
            since = now;
            awaiting = previous.text;
        } else {
            // First sight. An old message's empty body is final at once; a new one's is not yet.
            const created = Date.parse(row.createdAt);
            since = text === undefined || Number.isNaN(created) ? now : created;
            awaiting = "";
        }
        next.set(row.id, {
            text: text ?? previous?.text ?? "",
            editedAt: row.editedAt,
            since,
            ...(awaiting !== undefined && (text === undefined || text === awaiting) ? { awaiting } : {})
        });
    }
    return next;
}

/** Whether any of `rows` is still waiting inside its window — what keeps a retry scheduled. */
export function unsettled(rows: readonly BodyRow[], cache: ReadonlyMap<string, BodyEntry>, now: number): boolean {
    return rows.some((row) => {
        const entry = cache.get(row.id);
        return entry !== undefined && entry.editedAt === row.editedAt && wants(row, entry, now);
    });
}

/**
 * The cache after texts the platform **said had changed** were read again (ADR 0135).
 *
 * Believed at once, with nothing awaited: the announcement comes after the write has settled, so the
 * answer is the text as it now is — whatever it was before, and however recently the message was
 * made. An id missing from the answer keeps what it had.
 */
export function settledBodies(
    asked: readonly BodyRow[],
    cache: ReadonlyMap<string, BodyEntry>,
    answer: ReadonlyMap<string, string>,
    now: number
): Map<string, BodyEntry> {
    const next = new Map(cache);
    for (const row of asked) {
        const text = answer.get(row.id);
        if (text !== undefined) {
            next.set(row.id, { text, editedAt: row.editedAt, since: now });
        }
    }
    return next;
}
