import type { PluginServiceClient } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";

/**
 * Who has written to this mailbox, and who it has written to (§7.9).
 *
 * There is no contacts store and there should not be one. A mail address earns its place in an address
 * book by having been used, and every use is already here: the mirror writes `from`, `fromName`, `to`
 * and `cc` onto every message container it makes, so the book is a walk over what is already mirrored.
 * Nothing is stored, nothing needs migrating, and an account removed takes its correspondents with it.
 *
 * **The walk is scoped to one account** — folders, then threads, then messages — rather than reaching
 * for `listByType`, which would be every mailbox in the instance including other people's. A service
 * is authorised by container type and has no user to be, so the only honest scope is the subtree the
 * caller named and the platform checked.
 *
 * It is cached, because the walk is one request per folder and per thread — thousands of them in a
 * real mailbox, which was minutes. That is what made the composer's To line look like no autocomplete
 * at all: the book expired every five minutes, the first letter typed after that started a walk, every
 * further letter started another, and the suggestions arrived after the address had been typed out in
 * full. Now one walk runs at a time per account, threads are read eight at once, an old book is
 * answered from while the next one is walked behind it, and the mirror adds each message it files
 * ({@link noteMessage}) so the book is current without being walked at all.
 */

export interface Correspondent {
    address: string;
    name: string;
    /** How this address was met, in words: "12 messages", "written to". */
    detail: string;
    /** The most recent message it appeared on, ISO — what "most recently seen" is sorted on. */
    lastSeen: string;
}

interface Seen extends Correspondent {
    count: number;
    wrote: boolean;
}

interface Book {
    builtAt: number;
    /** Whether the walk stopped at its cap, so the caller can say so rather than imply completeness. */
    capped: boolean;
    own: Set<string>;
    found: Map<string, Seen>;
    /** `found`, sorted most recent first — rebuilt only after something was added. */
    sorted?: Correspondent[];
}

/**
 * How long a book is answered from before it is walked again **in the background**.
 *
 * The mirror adds to a book as it files each message (see {@link noteMessage}), so a book does not go
 * stale the way it did when five minutes was the only thing keeping it current. The re-walk is for what
 * the mirror does not see: a message deleted upstream, one moved between accounts.
 */
const ttlMs = 60 * 60 * 1000;
/** A bound on one walk. A mailbox larger than this answers from the first thirty thousand it walks, folder by folder. */
const maxMessages = 30_000;
/** Threads read at once. A walk of a real mailbox is thousands of them, one listing each. */
const walkConcurrency = 8;

const books = new Map<string, Book>();
/** Walks in flight, so a person typing five letters into a cold composer starts one walk, not five. */
const building = new Map<string, Promise<Book>>();
/** Messages the mirror filed while a walk was running, so the book that walk makes has them too. */
const filing = new Map<string, Container[]>();

function text(container: Container, key: string): string {
    const config = (container.config as Record<string, unknown> | null) ?? {};
    return typeof config[key] === "string" ? (config[key] as string) : "";
}

function list(container: Container, key: string): string[] {
    const config = (container.config as Record<string, unknown> | null) ?? {};
    const value = config[key];
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/**
 * An address as it appears in a header, split into the two halves that matter.
 *
 * Mail headers carry `Anna Weiss <anna@example.org>` about as often as they carry the address alone,
 * and the mirror stores whatever was there. Reading both here means the book has a name to show for
 * every address that has ever been written with one, without the mirror having to normalise anything.
 */
function parseAddress(raw: string): { address: string; name: string } | undefined {
    const value = raw.trim();
    const angled = /^(.*)<([^<>]+)>$/.exec(value);
    const address = (angled ? angled[2] : value).trim().toLowerCase();
    if (!address.includes("@")) {
        return undefined;
    }
    const name = angled ? angled[1].trim().replace(/^"|"$/g, "") : "";
    return { address, name };
}

/**
 * Builds the book for one account by walking what has been mirrored under it.
 *
 * `ownAddress` is left out of the result — an address book whose first entry is you is a list with a
 * mistake at the top of it, and inviting yourself to your own appointment is not a thing anybody means.
 */
async function build(client: PluginServiceClient, account: Container): Promise<Book> {
    const own = new Set(
        [text(account, "address"), text(account, "username")]
            .map((value) => value.trim().toLowerCase())
            .filter((value) => value.includes("@"))
    );
    const book: Book = { builtAt: Date.now(), capped: false, own, found: new Map() };
    let seen = 0;

    const take = (message: Container): boolean => {
        if (seen >= maxMessages) {
            book.capped = true;
            return false;
        }
        seen++;
        readMessage(book, message);
        return true;
    };

    for await (const folder of client.iterateChildren(account.id, { limit: 500 })) {
        if (folder.type !== "mail-folder" || book.capped) {
            continue;
        }
        const threads: string[] = [];
        for await (const child of client.iterateChildren(folder.id, { limit: 500 })) {
            if (child.type === "mail-message") {
                if (!take(child)) {
                    break;
                }
            } else if (child.type === "mail-thread") {
                threads.push(child.id);
            }
        }
        // One listing per thread is what makes a walk slow, and they are independent of each other.
        let next = 0;
        const worker = async (): Promise<void> => {
            while (next < threads.length && !book.capped) {
                const thread = threads[next++]!;
                for await (const message of client.iterateChildren(thread, { limit: 500 })) {
                    if (message.type === "mail-message" && !take(message)) {
                        break;
                    }
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(walkConcurrency, threads.length) }, worker));
    }
    return book;
}

/** Adds one message's addresses to a book. */
function readMessage(book: Book, message: Container): void {
    const at = text(message, "date");
    note(book, `${text(message, "fromName")} <${text(message, "from")}>`, at, true);
    for (const address of [...list(message, "to"), ...list(message, "cc")]) {
        note(book, address, at, false);
    }
}

function note(book: Book, raw: string, at: string, incoming: boolean): void {
    const parsed = parseAddress(raw);
    if (!parsed || book.own.has(parsed.address)) {
        return;
    }
    book.sorted = undefined;
    const existing = book.found.get(parsed.address);
    if (!existing) {
        book.found.set(parsed.address, {
            address: parsed.address,
            name: parsed.name,
            detail: "",
            lastSeen: at,
            count: 1,
            wrote: incoming
        });
        return;
    }
    existing.count++;
    existing.wrote ||= incoming;
    // The name from the most recent mail wins: people change how they sign their mail, and the
    // current spelling is the one to show.
    if (parsed.name && at >= existing.lastSeen) {
        existing.name = parsed.name;
    }
    if (at > existing.lastSeen) {
        existing.lastSeen = at;
    }
}

function entriesOf(book: Book): Correspondent[] {
    book.sorted ??= [...book.found.values()]
        .map(({ count, wrote, ...rest }) => ({
            ...rest,
            detail: `${count} message${count === 1 ? "" : "s"}${wrote ? "" : " · written to"}`
        }))
        .sort((left, right) => right.lastSeen.localeCompare(left.lastSeen));
    return book.sorted;
}

/**
 * A message the mirror has just filed, added to its account's book if there is one.
 *
 * What keeps a book current between walks: a reply that arrived a minute ago is somebody you can
 * write back to now, not in an hour. An account nobody has asked about has no book and gains none.
 */
export function noteMessage(accountId: string, message: Container): void {
    const book = books.get(accountId);
    if (book) {
        readMessage(book, message);
    }
    filing.get(accountId)?.push(message);
}

function walk(client: PluginServiceClient, account: Container): Promise<Book> {
    let running = building.get(account.id);
    if (!running) {
        const filedMeanwhile: Container[] = [];
        filing.set(account.id, filedMeanwhile);
        running = build(client, account)
            .then((book) => {
                // What the mirror filed while the walk ran may be behind where it had got to; adding
                // it again at worst counts one message twice.
                for (const message of filedMeanwhile) {
                    readMessage(book, message);
                }
                books.set(account.id, book);
                return book;
            })
            .finally(() => {
                building.delete(account.id);
                filing.delete(account.id);
            });
        building.set(account.id, running);
    }
    return running;
}

/**
 * The book for an account: the one held, even if it is old — walked again behind the answer — or,
 * the first time, the walk everybody asking waits on together.
 */
async function bookFor(client: PluginServiceClient, account: Container): Promise<Book> {
    const cached = books.get(account.id);
    if (cached) {
        if (Date.now() - cached.builtAt >= ttlMs) {
            void walk(client, account).catch(() => undefined);
        }
        return cached;
    }
    return walk(client, account);
}

/**
 * The answer to `contacts.search` for one account.
 *
 * An empty query is "whoever you have heard from lately", which is what a picker shows before anything
 * is typed. A query matches on both halves, because people search for "anna" as readily as for
 * "@example.org".
 */
export async function searchContacts(
    client: PluginServiceClient,
    account: Container,
    query: string,
    limit: number
): Promise<{ contacts: Correspondent[]; capped: boolean }> {
    const book = await bookFor(client, account);
    const needle = query.trim().toLowerCase();
    const entries = entriesOf(book);
    const matching = needle
        ? entries.filter((entry) => entry.address.includes(needle) || entry.name.toLowerCase().includes(needle))
        : entries;
    return { contacts: matching.slice(0, limit), capped: book.capped };
}
