import type { ContainerContext } from "@note/plugin-api";

/**
 * An account's correspondents, held in the window so the composer can complete an address as fast as
 * it is typed.
 *
 * The service answers `contacts` from a book it walks out of the mirrored mailbox (`service/
 * contacts.ts`). Asking it once per keystroke was a round trip per letter — on a phone, slower than the
 * typing — so the composer asks once for the most recent {@link bookSize} and searches that itself.
 * Kept per account for the life of the page, and asked again after {@link keepMs}, which is often
 * enough to pick up somebody who wrote this morning.
 */
export interface BookEntry {
    address: string;
    name: string;
    detail?: string;
}

export interface Book {
    entries: BookEntry[];
    /** The service had more than it sent, so a query with too few answers here is worth asking it. */
    capped: boolean;
}

/** How many suggestions a field shows. */
export const suggestionCount = 8;
/** How much of the book is fetched: the most recently seen first, so the cut falls on the oldest. */
export const bookSize = 500;
const keepMs = 10 * 60 * 1000;

const books = new Map<string, { at: number; book: Promise<Book> }>();

/** The account's contacts, as its service answers them, kept for a while so each picker does not ask again. */
export function addressBook(ctx: Pick<ContainerContext, "rpc">, accountId: string): Promise<Book> {
    const held = books.get(accountId);
    if (held && Date.now() - held.at < keepMs) {
        return held.book;
    }
    const book = (async (): Promise<Book> => {
        const answer = (await ctx.rpc({
            containerId: accountId,
            action: "contacts",
            payload: { query: "", limit: bookSize },
            permission: "view"
        })) as { contacts?: BookEntry[] } | undefined;
        const entries = answer?.contacts ?? [];
        return { entries, capped: entries.length >= bookSize };
    })();
    books.set(accountId, { at: Date.now(), book });
    // A failure is not kept: the next letter typed asks again rather than inheriting it.
    book.catch(() => books.get(accountId)?.book === book && books.delete(accountId));
    return book;
}

/** For tests, and nothing else. */
export function forgetAddressBooks(): void {
    books.clear();
}

/**
 * The entries a query finds, best first.
 *
 * An address or a name that **starts** with what was typed comes before one that merely contains it —
 * "an" should offer Anna before Susanne — and within each, the book's own order, which is most recently
 * seen first. A name matches on any of its words, so "mei" finds "Anna Meier".
 */
export function searchBook(entries: BookEntry[], query: string, limit: number): BookEntry[] {
    const needle = query.trim().toLowerCase();
    if (!needle) {
        return entries.slice(0, limit);
    }
    const starts: BookEntry[] = [];
    const contains: BookEntry[] = [];
    for (const entry of entries) {
        const address = entry.address.toLowerCase();
        const name = entry.name.toLowerCase();
        if (
            address.startsWith(needle) ||
            name.startsWith(needle) ||
            name.split(/\s+/).some((word) => word.startsWith(needle))
        ) {
            starts.push(entry);
        } else if (address.includes(needle) || name.includes(needle)) {
            contains.push(entry);
        }
        if (starts.length >= limit) {
            break;
        }
    }
    return [...starts, ...contains].slice(0, limit);
}
