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
 * It is cached, because the walk is one request per folder and per thread. Five minutes: long enough
 * that typing a name does not re-read the mailbox, short enough that somebody who has just arrived in
 * the inbox is findable while you are still thinking about them.
 */

export interface Correspondent {
    address: string;
    name: string;
    /** How this address was met, in words: "12 messages", "written to". */
    detail: string;
    /** The most recent message it appeared on, ISO — what "most recently seen" is sorted on. */
    lastSeen: string;
}

interface Book {
    builtAt: number;
    /** Whether the walk stopped at its cap, so the caller can say so rather than imply completeness. */
    capped: boolean;
    entries: Correspondent[];
}

const ttlMs = 5 * 60 * 1000;
/** A bound on one walk. A mailbox larger than this answers from its most recent thirty thousand. */
const maxMessages = 30_000;

const books = new Map<string, Book>();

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

    const found = new Map<string, Correspondent & { count: number; wrote: boolean }>();
    let seen = 0;
    let capped = false;

    const note = (raw: string, at: string, incoming: boolean): void => {
        const parsed = parseAddress(raw);
        if (!parsed || own.has(parsed.address)) {
            return;
        }
        const existing = found.get(parsed.address);
        if (!existing) {
            found.set(parsed.address, {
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
    };

    const readMessage = (message: Container): void => {
        const at = text(message, "date");
        note(`${text(message, "fromName")} <${text(message, "from")}>`, at, true);
        for (const address of [...list(message, "to"), ...list(message, "cc")]) {
            note(address, at, false);
        }
    };

    for await (const folder of client.iterateChildren(account.id)) {
        if (folder.type !== "mail-folder" || capped) {
            continue;
        }
        for await (const child of client.iterateChildren(folder.id)) {
            if (seen >= maxMessages) {
                capped = true;
                break;
            }
            if (child.type === "mail-message") {
                seen++;
                readMessage(child);
                continue;
            }
            if (child.type !== "mail-thread") {
                continue;
            }
            for await (const message of client.iterateChildren(child.id)) {
                if (seen >= maxMessages) {
                    capped = true;
                    break;
                }
                if (message.type === "mail-message") {
                    seen++;
                    readMessage(message);
                }
            }
        }
    }

    const entries = [...found.values()]
        .map(({ count, wrote, ...rest }) => ({
            ...rest,
            detail: `${count} message${count === 1 ? "" : "s"}${wrote ? "" : " · written to"}`
        }))
        .sort((left, right) => right.lastSeen.localeCompare(left.lastSeen));

    return { builtAt: Date.now(), capped, entries };
}

async function bookFor(client: PluginServiceClient, account: Container): Promise<Book> {
    const cached = books.get(account.id);
    if (cached && Date.now() - cached.builtAt < ttlMs) {
        return cached;
    }
    const book = await build(client, account);
    books.set(account.id, book);
    return book;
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
    const matching = needle
        ? book.entries.filter((entry) => entry.address.includes(needle) || entry.name.toLowerCase().includes(needle))
        : book.entries;
    return { contacts: matching.slice(0, limit), capped: book.capped };
}
