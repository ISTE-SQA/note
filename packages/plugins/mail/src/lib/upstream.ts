import type { ContainerContext, ContainerSearchHit, ContainerSearchRequest } from "@note/plugin-api";
import { targetOf, type MailTarget } from "./navigators";
import type { Container } from "@note/protocol";
import { readMessage, type MessageInfo } from "./config";

/**
 * Searching the mail server itself, past what has been mirrored (ADR 0062).
 *
 * The mirror keeps the most recent `recent` per folder on purpose — a mirror never has a sync-all path —
 * so the platform's index holds a window and the rest of somebody's mail is upstream. IMAP has had a
 * server-side `SEARCH` since 1988 that finds it in one round trip per mailbox, and this is how the
 * panel reaches it: `ctx.containers.searchUpstream` goes to the platform, which forwards to this
 * plugin's own service, which is the only thing holding the password (ADR 0010).
 *
 * A hit that comes back is **not a container**. It has never been mirrored, so it has no id in this
 * instance and no place in the tree — which is why clicking one is a second call rather than an open.
 */

/**
 * What a hit carries so that clicking it can fetch the mail behind it.
 *
 * Nested under `upstream` rather than being the locator outright, because `reveal` gets hits from two
 * places: the index, whose hits are containers with no locator at all, and this. One shape to test
 * for beats guessing from the absence of fields.
 */
export interface UpstreamLocator {
    upstream: {
        /** Handed back to the service untouched. For mail: a mailbox and a uid. */
        locator: unknown;
        upstreamId: string;
        /** The mailbox, for the breadcrumb. Not a container path — see {@link toHit}. */
        mailbox: string;
        /**
         * Who sent it and when, for the row (ADR 0059).
         *
         * Carried here because there is nowhere else: a `ContainerSearchHit` has a title, a path and a
         * snippet, and this mail **has no container in this instance** for the row to read a sender
         * out of. Without them an upstream result drew an empty circle and no name beside local ones
         * that had both — the same search, two shapes, for a reason nobody looking at it could see.
         */
        by?: string;
        /**
         * The sender's **address**, where the server gave one, and never shown.
         *
         * The face is a pure function of it (`lib/avatar.ts`), so a row that had only a name drew a
         * different colour and different initials from the ones the same mail wears in the mailbox —
         * `B` on pink beside `BF` on green, for one person, in one list. With the address the two
         * agree by construction rather than by luck.
         */
        byId?: string;
        at?: string;
    };
}

/** Whether a locator names a hit that came from the mail server's own search rather than the mirror. */
export function isUpstream(locator: unknown): locator is UpstreamLocator {
    return typeof locator === "object" && locator !== null && "upstream" in locator;
}

/**
 * The sender of an upstream hit, in the **same shape a mirrored mail has** — which is the whole of
 * what makes a search result and the mailbox draw one person the same way.
 *
 * They did not. The hit carried a single string, the display name where the server had one, and it
 * went into `from`, the field that means *the address*: `initialsOf` then read "Bob Fischer" as an
 * address and took `B` off its local part, and `avatarColours` hashed the name rather than the
 * address and landed on another hue. One person, two circles, side by side in one list.
 *
 * Here rather than in the row because it is a pure function of two fields and the row is not
 * testable: this is the seam the test in `test/upstream.test.ts` holds.
 */
export function senderOf(upstream: UpstreamLocator["upstream"] | undefined): MessageInfo | undefined {
    const name = upstream?.by ?? "";
    const address = upstream?.byId ?? "";
    if (!name && !address) {
        return undefined;
    }
    return {
        from: address || name,
        // Not the address twice: `initialsOf` prefers the name, and a name that is really an address
        // gives it the first letter of a mailbox instead of the first letter of a person — which is
        // what a mirrored mail with no display name looks like, and so is what this must look like.
        fromName: name === address ? "" : name,
        to: [],
        cc: [],
        date: upstream?.at ?? ""
    } as unknown as MessageInfo;
}

/** One upstream answer, as a row the shell can draw. */
function toHit(
    hit: {
        id: string;
        title: string;
        snippet: string;
        by?: string;
        byId?: string;
        at?: string;
        locator?: unknown;
    },
    containerId: string
): ContainerSearchHit {
    const mailbox = String(hit.id).split(":")[0] ?? "";
    return {
        // Prefixed, because this list also holds hits from the index and the two id spaces are
        // unrelated: a uid of `12` and a container of `12` must not collapse into one row.
        id: `upstream:${hit.id}`,
        /**
         * The container the panel is attached to.
         *
         * There is nothing else honest to put here — this mail has no container yet — and it is the
         * right fallback besides: a `reveal` that cannot mirror ends with the shell opening the
         * mailbox, which is where the mail is.
         */
        containerId,
        type: "mail-message",
        title: hit.title,
        snippet: hit.snippet,
        /**
         * The mailbox it is in **upstream**, drawn as a breadcrumb.
         *
         * The `id` here is not a container id and is never used as one: `SearchHitRow` compares it
         * against `relativeTo` to trim the shared prefix and otherwise renders titles. Using the
         * account's real id would make the row trim *itself* away and show no mailbox at all.
         */
        ...(mailbox ? { path: [{ id: `upstream:${mailbox}`, title: mailbox, type: "mail-folder" }] } : {}),
        locator: {
            upstream: {
                locator: hit.locator,
                upstreamId: hit.id,
                mailbox,
                ...(hit.by ? { by: hit.by } : {}),
                ...(hit.byId ? { byId: hit.byId } : {}),
                ...(hit.at ? { at: hit.at } : {})
            }
        } satisfies UpstreamLocator
    };
}

/**
 * Asks the account's own server, and turns what it says into rows.
 *
 * The signal is passed on, which is not a nicety: the panel debounces and aborts, and without it a
 * fast typist opens an IMAP search per keystroke against somebody else's mail server.
 */
export async function searchUpstream(
    ctx: ContainerContext,
    request: ContainerSearchRequest
): Promise<{ hits: ContainerSearchHit[]; truncated?: boolean; source?: string }> {
    /**
     * **The scope, not the view's container** (ADR 0059).
     *
     * The panel asks about the open folder before it asks about the account, and the door takes a
     * container id already — the service reads the mailbox out of it (`service/main.ts`), so this is
     * one IMAP `SEARCH` in one mailbox rather than a walk of every mailbox the account has. The same
     * mail found by both is one row: an upstream hit's id is its mailbox and uid, and the panel keeps
     * whichever section is nearer.
     */
    const searched = request.scope || ctx.containerId;
    const [answer, mirrored] = await Promise.all([
        ctx.containers.searchUpstream(searched, request.query, {
            limit: request.limit,
            signal: request.signal
        }),
        alreadyMirrored(ctx, request)
    ]);
    return {
        hits: answer.hits
            .filter((hit) => {
                const id = ((hit.locator ?? {}) as { messageId?: unknown }).messageId;
                return typeof id !== "string" || !mirrored.has(id);
            })
            .map((hit) => toHit(hit, searched)),
        truncated: answer.truncated,
        // What the notes about this server call it. The system's name rather than the host: the
        // reader is inside this account already and needs to know a result came from somewhere else,
        // not what that somewhere is called in DNS.
        source: "the mail server"
    };
}

/**
 * The `Message-ID`s the index has **already** returned for this query.
 *
 * An IMAP search answers about the mailbox, not about Note: the mail it finds includes everything the
 * mirror has already copied here, which is most of what anybody searches for. Without this the same
 * mail is listed twice, and stays listed as a thing to import after it has been imported — importing
 * it changes nothing the next IMAP search can see.
 *
 * `Message-ID` rather than mailbox-and-uid, because it is the one identifier both sides have: a
 * mirrored mail's container carries it, and does not carry the mailbox it was found in. Matching on
 * the uid alone would be wrong across folders, where the same number means two different mails.
 */
async function alreadyMirrored(ctx: ContainerContext, request: ContainerSearchRequest): Promise<Set<string>> {
    const ids = request.already.filter((hit) => hit.type === "mail-message").map((hit) => hit.containerId);
    if (ids.length === 0) {
        return new Set();
    }
    const containers = await ctx.containers.many([...new Set(ids)]).catch(() => new Map<string, Container>());
    const known = new Set<string>();
    for (const container of containers.values()) {
        const messageId = readMessage(container).messageId;
        if (messageId) {
            known.add(messageId);
        }
    }
    return known;
}

/**
 * Clicking an upstream hit: fetch the mail, file it, and show it where it now lives (ADR 0062).
 *
 * Three steps, and the third is the one that is easy to leave out. Mirroring gives a container id, and
 * opening it in a tab would put a mail on screen with no folder around it and no conversation above
 * it — which is the exact failure `openCapture` exists to prevent (ADR 0028), arrived at from
 * inside the client rather than from the palette. So the ancestry of what was just written is walked
 * and handed to the same navigator a local hit uses.
 *
 * `false` when the mail has gone upstream since the search — deleted, moved, a mailbox whose validity
 * was reset. The shell then falls back to opening the container the hit named, which is the mailbox.
 */
export async function revealUpstream(
    ctx: ContainerContext,
    locator: UpstreamLocator,
    reveal: (target: MailTarget) => boolean | Promise<boolean>
): Promise<boolean> {
    let containerId: string;
    try {
        containerId = await ctx.containers.mirror(
            ctx.containerId,
            locator.upstream.locator,
            locator.upstream.upstreamId
        );
    } catch {
        return false;
    }

    const target = targetOf({
        containerId,
        type: "mail-message",
        title: "",
        path: await ancestry(ctx, containerId)
    });
    if (!target) {
        return false;
    }
    return reveal(target);
}

/**
 * The ancestry of a container that has just been written, root first.
 *
 * One `get` per level, which is at most three: a mail sits in a folder, or in a thread in a folder.
 * The alternative is a search hit's `path`, and this mail was not in the index when the search ran —
 * it did not exist here at all.
 */
async function ancestry(
    ctx: ContainerContext,
    containerId: string
): Promise<{ id: string; title: string; type: string }[]> {
    const path: { id: string; title: string; type: string }[] = [];
    let current = containerId;
    for (let depth = 0; depth < 6; depth += 1) {
        const container = await ctx.containers.get(current).catch(() => undefined);
        if (!container?.parentId) {
            break;
        }
        const parent = await ctx.containers.get(container.parentId).catch(() => undefined);
        if (!parent) {
            break;
        }
        path.unshift({ id: parent.id, title: parent.title, type: parent.type });
        if (parent.type === "mail-account") {
            break;
        }
        current = parent.id;
    }
    return path;
}
