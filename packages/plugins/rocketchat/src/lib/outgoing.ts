import { convert } from "./outbound";
import { draftConfig, readDraft, readSending, type DraftSending } from "./draft";
import { embeddedIds, quoteLink, unembedQuotes } from "./quote";
import type { UploadPolicy } from "./config";
import { exportEmbeds, type Outbound } from "@note/editor-document";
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
 * **The window prepares and the service sends** (`service/courier.ts`). What happens after the hand-over
 * is written on the draft by the service (`DraftSending`), which is what makes it survive a reload, a
 * closed window and a restart, and appear the same in every window. This module is the window's copy
 * of it — what the conversation draws — and the one place a request is made from, whether by Send, by
 * Retry, or by the network coming back.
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

/** Whether this draft is on its way out of this window, in this room. */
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

/** Holds a draft as on its way out of this room — unless it was deleted or has already become a message. */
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

/** Lets go of a draft that is no longer on its way out of this room. */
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

/** Drafts this window is preparing, so a second Retry, or the network returning, does not start another. */
const inFlight = new Set<string>();

/** Whether this window is still preparing a draft — rendering its pictures — before it is handed over. */
export function preparing(draftId: string): boolean {
    return inFlight.has(draftId);
}

export interface DeliveryTarget {
    roomId: string;
    threadId: string;
    /** For quotes — see `asQuotes`. */
    siteUrl?: string;
    policy: UploadPolicy;
}

/**
 * A failure written onto the draft, so every window draws it and the draft is not lost behind it —
 * **only when the service never accepted the request**. Once it has, the draft carries the request
 * and its seal, and the service is the one that says what happened; writing over that would take the
 * request away from the courier that is delivering it.
 */
async function persistFailure(ctx: ContainerContext, entry: Outgoing): Promise<void> {
    try {
        const current = await ctx.containers.get(entry.draft.id);
        const held = (((current.config as Record<string, unknown> | null) ?? {}).sending ?? {}) as Record<
            string,
            unknown
        >;
        if (typeof held.seal === "string" || (Array.isArray(held.messageIds) && held.messageIds.length > 0)) {
            return;
        }
        await ctx.containers.update(entry.draft.id, { config: draftConfig(readDraft(current), entry.sending) });
    } catch (error) {
        // The row is right in this window either way; another window will catch up on the next change.
        ctx.log.debug("could not record that a draft was not sent", { error: String(error) });
    }
}

/** The service's `send` request for a prepared draft: the RocketChat markdown, thread, attachments and draft. */
function sendPayload(outbound: Outbound, target: DeliveryTarget, entry: Outgoing): Record<string, unknown> {
    return {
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
    };
}

/**
 * Prepares one draft — its embeds rendered and stored, its text translated — and **hands it to the
 * service**, which answers at once and does the sending (ADR 0025 §5, `service/courier.ts`).
 *
 * That is the whole of this window's part. The posting, a retry when RocketChat is down, and the
 * hand-over to the mirrored message happen in the service whether or not this window is still open,
 * and the service writes how it is going onto the draft, which is what every window draws
 * (`refreshOutgoing`). A window closed while it is still *preparing* has asked for nothing: the draft
 * is a draft again, with nothing lost, rather than a row saying the window stopped.
 *
 * Never throws — a request that could not be made ends as a row that says so and offers to try again.
 */
export async function deliver(ctx: ContainerContext, target: DeliveryTarget, entry: Outgoing): Promise<void> {
    if (inFlight.has(entry.draft.id)) {
        return;
    }
    inFlight.add(entry.draft.id);
    const sending: DraftSending = { ...entry.sending, state: "sending", error: undefined, offline: undefined };
    patch(target.roomId, entry.draft.id, { sending });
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
            payload: sendPayload(outbound, target, entry)
        })) as { queued?: boolean } | null;
        if (answer?.queued) {
            // The desktop app holds the request and will hand it over when there is a network (ADR 0042).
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
            await persistFailure(ctx, failed);
        }
    } finally {
        inFlight.delete(entry.draft.id);
    }
}

/**
 * **"Delete" on a message that did not go**: the draft is thrown away, here and everywhere.
 *
 * A draft that is already gone is the outcome that was wanted, so a refusal for that reason is not
 * one. The row goes either way: whatever the service does with a draft it can no longer read is
 * nothing (`courier.ts` reads it again before every attempt).
 */
export async function discard(ctx: ContainerContext, roomId: string, entry: Outgoing): Promise<void> {
    try {
        await ctx.containers.remove(entry.draft.id);
    } catch (error) {
        ctx.log.debug("could not delete a draft that was not sent", { error: String(error) });
    }
    outgoingGone(entry.draft.id);
    dropOutgoing(roomId, entry.draft.id);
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
