import { escapeSnippet, readMirrorInput, readSearchInput } from "@note/plugin-sdk-server";
import type { Container, PluginRpcEnvelope } from "@note/protocol";
import type { MailContext } from "./context.js";
import { ImapMailProvider } from "./imap.js";
import { readSettings } from "./provider.js";

/**
 * Searching the mail server past what has been mirrored, and mirroring one hit on demand (ADR 0062) —
 * the `search` and `mirror` handlers, and the account (or folder) a call on the panel resolves to.
 *
 * A module of its own because the two are one protocol: a hit's locator is exactly what the mirror
 * reads back, and both resolve their account from the tree in the same way.
 */

/**
 * The account behind whatever the search was called on, and the mailbox to narrow to when there is one.
 *
 * The panel is per container (ADR 0059), so `Ctrl+F` in a folder and `Ctrl+F` in an account are two
 * different questions and both arrive here. A folder narrows the search to its own mailbox; anything
 * else searches the account. Resolved from the tree rather than from anything in the payload, which is
 * what stops a crafted call from searching somebody else's mailbox.
 */
async function accountFor(
    context: MailContext,
    containerId: string,
    containerType: string
): Promise<{ account: Container; folderPath?: string }> {
    const container = await context.client.getContainer(containerId);
    if (containerType === "mail-account") {
        return { account: container };
    }
    if (containerType === "mail-folder") {
        const config = (container.config as Record<string, unknown> | null) ?? {};
        const path = typeof config.path === "string" ? config.path : undefined;
        if (!container.parentId) {
            throw new Error("That folder is not in an account");
        }
        const account = await context.client.getContainer(container.parentId);
        // A folder inside a folder: the account is further up, and the search is still the account's
        // to authorise. Walking rather than assuming keeps a nested mailbox working.
        if (account.type !== "mail-account") {
            const { account: outer } = await accountFor(context, account.id, account.type);
            return { account: outer, ...(path && { folderPath: path }) };
        }
        return { account, ...(path && { folderPath: path }) };
    }
    throw new Error("Only a mail account or a folder can be searched upstream");
}

/**
 * A snippet from the subject, with the words marked where they appear in it.
 *
 * The whole of what an envelope-only search can quote — see the handler. `escapeSnippet` first,
 * because a subject is somebody else's text and `<mark>` is the only markup a snippet may carry.
 */
function markSubject(subject: string, query: string): string {
    const safe = escapeSnippet(subject);
    const needle = query.trim();
    if (!needle) {
        return safe;
    }
    const at = safe.toLowerCase().indexOf(escapeSnippet(needle).toLowerCase());
    if (at < 0) {
        // The match was in the body, which this did not fetch. An empty snippet is honest; the
        // subject repeated as if it were the match is not.
        return "";
    }
    const length = escapeSnippet(needle).length;
    return `${safe.slice(0, at)}<mark>${safe.slice(at, at + length)}</mark>${safe.slice(at + length)}`;
}

/**
 * `SEARCH` on the mail server, past what has been mirrored (ADR 0062).
 *
 * The half of "search my mail" the platform's index cannot answer: the mirror keeps the most
 * recent `recent` per folder on purpose, so a mail from March is upstream and nowhere else.
 *
 * Called on an **account** or on a **folder** — the panel is per container, so which one it is
 * decides how wide the search goes. A folder narrows it to that mailbox; an account walks the
 * useful ones in a useful order and stops when it has enough (`imap.ts`).
 *
 * No body comes back, deliberately. A snippet is built from the subject where the words are in
 * it, and left empty where they are not: fetching the source of every candidate to quote from
 * is what turns one search into megabytes over somebody else's connection. The body arrives
 * when the mail is mirrored, and from then on it is in the index like everything else.
 */
export async function searchUpstream(context: MailContext, envelope: PluginRpcEnvelope): Promise<unknown> {
    const input = readSearchInput(envelope);
    const { account, folderPath } = await accountFor(context, envelope.containerId, envelope.containerType);
    const secrets = await context.client.getSecrets(account.id);
    const settings = readSettings((account.config as Record<string, unknown>) ?? {}, secrets);
    const provider = new ImapMailProvider(settings);
    provider.log = (message, error) => context.logger.warn(message, error);
    try {
        const found = await provider.search(input.q, {
            limit: input.limit,
            ...(folderPath ? { folder: folderPath } : {})
        });
        return {
            hits: found.map((hit) => ({
                // Mailbox and uid: the pair that identifies a message on an IMAP server, and
                // the pair the mirror needs handed back to fetch it.
                id: `${hit.path}:${hit.uid}`,
                title: hit.subject,
                snippet: markSubject(hit.subject, input.q),
                by: hit.from,
                // The address, so the row draws the same face the mailbox draws. See
                // `upstreamHitSchema.byId`.
                ...(hit.fromAddress ? { byId: hit.fromAddress } : {}),
                at: hit.date,
                /**
                 * The `Message-ID` rides along so the client can tell that one of these is a
                 * mail it already holds (ADR 0062's `already`). It costs nothing — the
                 * envelope this hit was built from carries it — and it is the only identifier
                 * the two sides share: a mirrored mail's container knows its `Message-ID` and
                 * does not know which mailbox it was found in. The mirror reads `path` and
                 * `uid` and ignores this.
                 */
                locator: { path: hit.path, uid: hit.uid, messageId: hit.messageId }
            })),
            // The walk stops when it has enough, so a full page always means "and probably
            // more" rather than "that is all there is".
            truncated: found.length >= input.limit
        };
    } finally {
        await provider.close();
    }
}

/**
 * Mirror-on-demand: one message, fetched and filed because somebody clicked it (ADR 0062).
 *
 * Through the same writer the poll uses (`MailMirror.storeOne`), so a mail filed by clicking a
 * search result is the same container as the same mail filed by the timer — threaded into the
 * conversation it belongs to, linked from the folder it arrived in, attachments and all.
 *
 * Idempotent: a hit for a mail that is already here resolves to the container that already
 * exists rather than making a second one.
 */
export async function mirrorOne(context: MailContext, envelope: PluginRpcEnvelope): Promise<{ containerId?: string }> {
    const input = readMirrorInput(envelope);
    const locator = (input.locator ?? {}) as { path?: unknown; uid?: unknown };
    const path = typeof locator.path === "string" ? locator.path : undefined;
    const uid = typeof locator.uid === "number" ? locator.uid : undefined;
    if (!path || uid === undefined) {
        throw new Error("A mail can only be mirrored by mailbox and uid");
    }
    const { account } = await accountFor(context, envelope.containerId, envelope.containerType);
    const containerId = await context.mirror().storeOne(account.id, path, uid);
    // Absent means it has gone upstream since the search — deleted, moved, or a mailbox whose
    // validity was reset. The platform turns that into "no longer available", which is what
    // the person who clicked needs to be told.
    return containerId ? { containerId } : {};
}
