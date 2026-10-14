import { convert } from "./outbound";
import { draftConfig, readDraft, readSending, type DraftSending } from "./draft";
import { embeddedIds, quoteLink, unembedQuotes } from "./quote";
import type { UploadPolicy } from "./config";
import { exportEmbeds } from "@note/editor-document";
import { findEmbeds } from "@note/editor-model";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { shallowRef, triggerRef } from "vue";

/**
 * Messages that have been sent and are not messages yet (ADR 0025).
 *
 * Pressing Send used to hold the box shut while every embed was rendered, uploaded and posted, and
 * only then clear it — seconds for a message with a table in it, with nothing in the conversation to
 * say anything had happened. Now the draft *is* the message from the moment Send is pressed: the box
 * empties, the conversation draws the draft at the bottom with what was written in it, and the work
 * happens behind that row. When RocketChat has it, the service turns the draft into the mirrored
 * message and the row becomes an ordinary one.
 *
 * The state is on the draft (`DraftSending`), which is what makes it survive a reload and appear in
 * every window. This module is the window's copy of it: what the conversation draws, and the one
 * place a delivery is started from, whether by Send, by Retry, or by the network coming back.
 */

export interface Outgoing {
    draft: Container;
    /** What was written, as written. Drawn as the row's body, and what the service writes into the message. */
    body: string;
    threadId: string;
    sending: DraftSending;
}

/** roomId → draftId → what is outgoing there. */
const rooms = shallowRef(new Map<string, Map<string, Outgoing>>());

/** Oldest first, which is the order they were sent in and the order they are drawn in. */
export function outgoingIn(roomId: string): Outgoing[] {
    const held = rooms.value.get(roomId);
    return held ? [...held.values()].sort((left, right) => left.sending.at.localeCompare(right.sending.at)) : [];
}

/**
 * **Whether a sent draft has already become its message**, and so must never be drawn as one on its
 * way again.
 *
 * A pending row is drawn under everything and hides the message it names (`becoming` in
 * `Conversation.vue`), which is right for the few seconds between RocketChat having a message and Note
 * having filed it — and exactly wrong for a draft that comes back after that: the message then leaves
 * its place and is drawn as the newest thing in the room, under its own day divider, until the draft
 * goes again. That happened (2026-10-08): a draft written offline had two nodes in the tree document,
 * and every settle of the tree restored it from one and deleted it from the other, on every machine at
 * once. That fault is fixed where it was (`ContainerTree`), and this is the rule that makes the room
 * right whatever the next one is, by asking the two facts the hand-over leaves behind:
 *
 * - the draft says which message it became (`adoptedAs`), which the service writes just before it
 *   deletes it; or
 * - the message it names is in the room carrying what was written (`written`), which the service
 *   writes onto the message before either.
 *
 * `adopted` is the upstream ids of the messages in sight that carry `written`.
 */
export function finished(entry: Outgoing, adopted: ReadonlySet<string>): boolean {
    const first = entry.sending.messageIds?.[0];
    return entry.sending.adoptedAs !== undefined || (first !== undefined && adopted.has(first));
}

export function isOutgoing(roomId: string, draftId: string): boolean {
    return rooms.value.get(roomId)?.has(draftId) ?? false;
}

/**
 * Drafts this window has seen deleted, which no listing may bring back.
 *
 * A deletion is announced once, and it is the only thing that ever takes a row away. The composer
 * lists the room's drafts on every change under it and adopts each sent one it does not hold — and a
 * listing that left before the service deleted a draft can come back after the deletion has been
 * handled, with the draft still in it. Adopted then, the row stayed for good: drawn under every later
 * message, because sent drafts follow the transcript, at its own older time, and with the message it
 * had become hidden behind it. Sending several in quick succession is what makes a listing overlap a
 * deletion. Ids are never reused, so remembering them is never wrong.
 */
const gone = new Set<string>();

/**
 * A container under the room was deleted: if it was a draft, it can never be on its way again.
 * Recorded the moment the deletion is heard; taking a held row off screen is `dropOutgoing`'s, which
 * the conversation calls once the message the draft became has been drawn.
 */
export function outgoingGone(draftId: string): void {
    gone.add(draftId);
}

export function putOutgoing(roomId: string, entry: Outgoing): void {
    if (gone.has(entry.draft.id) || entry.sending.adoptedAs !== undefined) {
        return;
    }
    const held = rooms.value.get(roomId) ?? new Map<string, Outgoing>();
    held.set(entry.draft.id, entry);
    rooms.value.set(roomId, held);
    triggerRef(rooms);
}

function patch(roomId: string, draftId: string, change: Partial<Outgoing>): Outgoing | undefined {
    const held = rooms.value.get(roomId);
    const entry = held?.get(draftId);
    if (!held || !entry) {
        return undefined;
    }
    const next = { ...entry, ...change };
    held.set(draftId, next);
    triggerRef(rooms);
    return next;
}

export function dropOutgoing(roomId: string, draftId: string): void {
    if (rooms.value.get(roomId)?.delete(draftId)) {
        triggerRef(rooms);
    }
}

/**
 * The draft as the server now describes it — the service writing the upstream ids onto it, another
 * window marking it failed. The body is kept: it is what was written, and the row already has it.
 */
export function refreshOutgoing(roomId: string, draft: Container): void {
    const sending = readSending(draft);
    if (!sending || draft.deletedAt) {
        dropOutgoing(roomId, draft.id);
        return;
    }
    patch(roomId, draft.id, { draft, sending });
}

/** Deliveries this window is running, so a second Retry, or the network returning, does not start another. */
const inFlight = new Set<string>();

/**
 * Whether a row can be trusted to still be on its way.
 *
 * A delivery lives in the window that started it. A draft that says `sending` with no window here
 * running it, nothing posted, and a minute gone is one whose window was closed mid-send; it is shown
 * as not sent, so that somebody can send it, rather than as a spinner that never ends.
 */
export function stalled(entry: Outgoing, now: number): boolean {
    return (
        entry.sending.state === "sending" &&
        !inFlight.has(entry.draft.id) &&
        (entry.sending.messageIds?.length ?? 0) === 0 &&
        now - Date.parse(entry.sending.at) > 60_000
    );
}

export interface DeliveryTarget {
    roomId: string;
    threadId: string;
    /** For quotes — see `asQuotes`. */
    siteUrl?: string;
    policy: UploadPolicy;
}

async function persist(ctx: ContainerContext, entry: Outgoing): Promise<void> {
    try {
        // Merged over what the draft says now, never over what this window last read: the service
        // writes the upstream ids onto it once RocketChat has the message, and a failure recorded here
        // afterwards — the read-back timing out, say — must not erase the one fact that stops a retry
        // from posting it a second time.
        const current = await ctx.containers.get(entry.draft.id);
        const held = readSending(current);
        const messageIds = held?.messageIds?.length ? held.messageIds : (entry.sending.messageIds ?? []);
        await ctx.containers.update(entry.draft.id, {
            config: draftConfig(readDraft(current), { ...entry.sending, messageIds })
        });
    } catch (error) {
        // The row is right in this window either way; another window will catch up on the next change.
        ctx.log.debug("could not record a draft's sending state", { error: String(error) });
    }
}

/**
 * Sends one draft: its embeds rendered, its text translated, and the service asked to post it and
 * turn the draft into the message.
 *
 * Never throws — every failure ends as a row that says so and offers to try again. The draft is not
 * deleted here on success: the service does that once the message exists, and the deletion is what
 * takes the row away, so there is never a moment with neither the row nor the message on screen.
 */
export async function deliver(ctx: ContainerContext, target: DeliveryTarget, entry: Outgoing): Promise<void> {
    if (inFlight.has(entry.draft.id)) {
        return;
    }
    inFlight.add(entry.draft.id);
    /*
     * **Nothing this window writes about a send may be queued behind it.**
     *
     * With no server, the send below is queued in the desktop app's outbox, and so is every write to
     * the draft — in the order they were made. A "queued" written *after* the send was answered is
     * therefore delivered after the send, and by then the service has written the upstream ids onto
     * the draft: the late write replaced them with none, the row went back to waiting on a message
     * RocketChat already had, and the one fact that stops a retry from posting it twice was gone.
     *
     * So the state is decided before the send and written ahead of it: "queued" when there is no
     * server to be seen, "sending" otherwise. When the send is queued anyway — the network went in
     * between — the row says so in this window only; the draft goes on saying "sending", which the
     * service answers once it is delivered.
     */
    const expectQueue = ctx.core.reachability.value !== "online";
    const sending: DraftSending = {
        ...entry.sending,
        state: expectQueue ? "queued" : "sending",
        error: undefined,
        offline: undefined
    };
    const current = patch(target.roomId, entry.draft.id, { sending }) ?? { ...entry, sending };
    await persist(ctx, current);
    try {
        const quoted = await asQuotes(ctx, target.siteUrl, entry.body);
        const outbound = await exportEmbeds(ctx, quoted, {
            // Against the room rather than the draft: the draft is about to become the message, and
            // the picture is the record of what RocketChat was sent. The platform deduplicates by
            // digest, so it exists once however many times it is sent.
            storeIn: target.roomId,
            accepts: target.policy.allow,
            rejects: target.policy.deny
        });
        const answer = (await ctx.rpc({
            containerId: target.roomId,
            action: "send",
            payload: {
                markdown: convert(outbound.text).trim(),
                ...(target.threadId ? { threadId: target.threadId } : {}),
                ...(outbound.attachments.length > 0
                    ? {
                          attachments: outbound.attachments.map((attachment) => ({
                              blobId: attachment.blobId,
                              containerId: attachment.containerId,
                              filename: attachment.filename,
                              contentType: attachment.contentType
                          }))
                      }
                    : {}),
                draftId: entry.draft.id,
                written: entry.body
            }
        })) as { queued?: boolean } | null;
        if (answer?.queued) {
            // The desktop app has it and will send it when there is a network (ADR 0042). Not written
            // to the draft: see above.
            patch(target.roomId, entry.draft.id, { sending: { ...sending, state: "queued" } });
        }
    } catch (error) {
        const failed = patch(target.roomId, entry.draft.id, {
            sending: {
                ...sending,
                state: "failed",
                error: error instanceof Error ? error.message : String(error),
                ...(ctx.core.reachability.value === "online" ? {} : { offline: true })
            }
        });
        if (failed) {
            await persist(ctx, failed);
        }
    } finally {
        inFlight.delete(entry.draft.id);
    }
}

/** When this window last asked the service to finish each draft's hand-over. */
const handOversAsked = new Map<string, number>();

/** How long a draft whose message is in the room is left to the service before a window steps in. */
const HAND_OVER_GRACE = 20_000;

/** How long between two asks for the same draft, should the first not take. */
const HAND_OVER_AGAIN = 60_000;

/**
 * Whether a sent draft's hand-over has stalled: RocketChat named its message, the mirror has filed
 * that message (`mirrored`: upstream ids of the messages in sight that do **not** carry what was
 * written), and the service has not turned the draft into it.
 *
 * The service tries for a while after the send and then stops, and a restart stops it at once. Until
 * somebody finishes it the draft is drawn under every later message at its own time, with the message
 * it became hidden behind it — a reply from the morning sitting under the evening's (2026-10-13).
 * `HAND_OVER_GRACE` after the draft last changed leaves the ordinary case, where the service's own
 * hand-over follows the mirror within seconds, entirely to the service.
 */
export function handOverStalled(entry: Outgoing, mirrored: ReadonlySet<string>, now: number): boolean {
    const first = entry.sending.messageIds?.[0];
    if (!first || entry.sending.adoptedAs !== undefined || !mirrored.has(first) || inFlight.has(entry.draft.id)) {
        return false;
    }
    const changed = Date.parse(entry.draft.updatedAt) || Date.parse(entry.sending.at) || 0;
    const asked = handOversAsked.get(entry.draft.id) ?? 0;
    return now - changed >= HAND_OVER_GRACE && now - asked >= HAND_OVER_AGAIN;
}

/**
 * Asks the service to finish turning a sent draft into its message.
 *
 * The same `send` action, which for a draft RocketChat already has is only the tidying and never a
 * second post (`sendDraft`). What RocketChat was sent is on the draft (`DraftSending.sent`); what was
 * written is the row's body.
 */
export async function finishHandOver(ctx: ContainerContext, roomId: string, entry: Outgoing): Promise<void> {
    if (inFlight.has(entry.draft.id)) {
        return;
    }
    inFlight.add(entry.draft.id);
    handOversAsked.set(entry.draft.id, Date.now());
    try {
        await ctx.rpc({
            containerId: roomId,
            action: "send",
            payload: {
                ...(entry.threadId ? { threadId: entry.threadId } : {}),
                draftId: entry.draft.id,
                written: entry.body
            }
        });
    } catch (error) {
        ctx.log.debug("could not finish handing a sent draft over", { error: String(error) });
    } finally {
        inFlight.delete(entry.draft.id);
    }
}

/**
 * The embedded **messages** in what is about to be sent, turned back into RocketChat quotes.
 *
 * Every other kind of embed is left for the renderer: a table or a diagram has nothing to be in a
 * chat message but a picture (D13). A message has — it is one of *theirs*, and the link form is what
 * every client on that server draws as a quotation with the author and the time on it.
 *
 * Containers are asked about one at a time and only when there is an embed at all, which is at most a
 * handful per message; a failure to read one leaves it as an embed for the renderer.
 */
export async function asQuotes(ctx: ContainerContext, siteUrl: string | undefined, body: string): Promise<string> {
    const ids = embeddedIds(body);
    if (ids.length === 0 || !siteUrl) {
        return body;
    }
    const links = new Map<string, string>();
    for (const containerId of ids) {
        const container = await ctx.containers.get(containerId).catch(() => undefined);
        const config = (container?.config as Record<string, unknown> | null) ?? {};
        const messageId = typeof config.messageId === "string" ? config.messageId : "";
        if (container?.type === "rocketchat-message" && messageId) {
            links.set(containerId, quoteLink(siteUrl, messageId));
        }
    }
    return unembedQuotes(body, (containerId) => links.get(containerId));
}

/**
 * What an edit of a message sent from Note says to RocketChat (ADR 0025).
 *
 * An edit rewrites text and cannot attach anything, so the pictures that went with the message stay
 * as they were upstream. What must not happen is the embed's own syntax arriving as words: an embedded
 * message becomes its quote as it does on a send, a reference becomes the title it stands for, and an
 * embed is left out — its picture is already in the room.
 */
export async function textForEdit(ctx: ContainerContext, siteUrl: string | undefined, body: string): Promise<string> {
    const quoted = await asQuotes(ctx, siteUrl, body);
    let text = quoted;
    for (const embed of [...findEmbeds(quoted)].reverse()) {
        const title =
            embed.ref.mode === "embed"
                ? ""
                : ((await ctx.containers.get(embed.ref.containerId).catch(() => undefined))?.title ?? "");
        text = `${text.slice(0, embed.from)}${title}${text.slice(embed.to)}`;
    }
    return text.replace(/\n{3,}/g, "\n\n").trim();
}
