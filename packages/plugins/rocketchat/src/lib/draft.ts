import { everyChild } from "@note/plugin-api";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";

/**
 * An unsent chat message is **a container** (§7.7).
 *
 * The composer used to keep what you had typed in `ctx.view.ref`, which is memory: it survived a pane
 * being split and nothing else, so closing the tab threw the message away and no other machine ever
 * knew it existed. It also meant a draft was not a thing — it could hold no embed, appear in no tree,
 * and be written by nobody but the person at the keyboard.
 *
 * A `rocketchat-draft` fixes all four at once. It has a `document@1` body like a message does, so the
 * composer is the real editor over a real document; it is filed in the room the message is going to;
 * and because it is an ordinary container, **the agent can write one** — which is the whole of what
 * §8 permits it to do here, sending being a button a person presses and nothing else.
 *
 * A thread's draft is a separate container from the room's, keyed by `threadId`: a reply in a thread
 * and a line in the channel are two different unsent messages that are routinely on screen at once.
 *
 * **One key, several drafts.** Nothing here is unique — two windows, a person and the agent, or one
 * person with a second thing to say — and for a long time the box pretended otherwise: it bound to
 * the first match and the rest were invisible, so a tree full of drafts all opened the same one and
 * the agent's second attempt was unreachable. The composer now lists them ({@link listDrafts}) and
 * steps between them, which is why nothing in here tries to enforce a count.
 */

export interface DraftFields {
    /** RocketChat's id for the message this answers, when the draft belongs to a thread panel. */
    threadId: string;
}

/**
 * A draft that has been sent and is not yet a message (ADR 0025).
 *
 * Written on the draft rather than held in a window, so every window of this person draws the same
 * row, and a window opened later — or the one reopened after the laptop was shut mid-send — finds it.
 * **The service writes it** once it has the request (`service/courier.ts`); a window writes it only to
 * say a request it could not even make failed.
 */
export interface DraftSending {
    /** When Send was pressed. The row's time. */
    at: string;
    /** `queued` is the desktop app holding the request until there is a network (ADR 0042). */
    state: "sending" | "queued" | "failed";
    /** Why it has not gone: final when `failed`, passing when `retryAt` says another attempt is due. */
    error?: string;
    /** When the service tries again, after a failure that passes — the network, RocketChat down. */
    retryAt?: string;
    /** The failure was the network going, so coming back is the moment to try again. */
    offline?: boolean;
    /** The upstream messages it became, written by the service once RocketChat has them. */
    messageIds?: string[];
    /**
     * The message container it became, written by the service once it has handed the draft over and
     * just before it deletes it. A draft that says this is **done**, whatever brings it back into a
     * listing afterwards — see `finished` in `outgoing.ts`.
     */
    adoptedAs?: string;
    /** What RocketChat was sent, written by the service beside {@link messageIds}. */
    sent?: string;
}

/** The send recorded on a draft — queued, sending or failed — or undefined when there is none. */
export function readSending(container: Container): DraftSending | undefined {
    const raw = ((container.config as Record<string, unknown> | null) ?? {}).sending as
        | Record<string, unknown>
        | undefined;
    if (!raw || typeof raw.at !== "string") {
        return undefined;
    }
    const state = raw.state === "queued" || raw.state === "failed" ? raw.state : "sending";
    return {
        at: raw.at,
        state,
        ...(typeof raw.error === "string" ? { error: raw.error } : {}),
        ...(typeof raw.retryAt === "string" ? { retryAt: raw.retryAt } : {}),
        ...(raw.offline === true ? { offline: true } : {}),
        ...(typeof raw.adoptedAs === "string" && raw.adoptedAs ? { adoptedAs: raw.adoptedAs } : {}),
        ...(typeof raw.sent === "string" ? { sent: raw.sent } : {}),
        messageIds: Array.isArray(raw.messageIds)
            ? raw.messageIds.filter((id): id is string => typeof id === "string")
            : []
    };
}

/** A draft's own fields: the thread it answers in, empty for the room itself. */
export function readDraft(container: Container): DraftFields {
    const raw = (container.config as Record<string, unknown> | null) ?? {};
    return { threadId: typeof raw.threadId === "string" ? raw.threadId : "" };
}

/** What a draft's config is written as: its fields, the `draft` marker, and the send when there is one. */
export function draftConfig(fields: DraftFields, sending?: DraftSending): Record<string, unknown> {
    return {
        threadId: fields.threadId,
        /** What the tree and anything listing the room read to draw this as unsent. */
        draft: true,
        ...(sending ? { sending } : {})
    };
}

/**
 * Every unsent message for one composer: this room's, or this thread's, in the order they were
 * started.
 *
 * **All of them, because more than one is ordinary.** Two windows, a person and the agent, or one
 * person who started a second thing to say before finishing the first — the composer draws the row of
 * arrows over this list and binds to whichever of them is chosen, so a listing that answered with one
 * would be the box deciding that the others do not exist. The first is what a box with nothing else
 * to go on offers, which keeps the old behaviour for the only case there used to be: a draft the
 * agent left yesterday is picked up rather than buried under one made by a stray click.
 *
 * **Paged to the end** (`everyChild`), and that is not tidiness. A room's children are its whole
 * mirrored transcript, drafts included and appended after it, so the single page of 200 this used to
 * take stopped short of the draft in any room with a longer history than that: the box came up inert,
 * the agent's draft was never offered, and every click on the placeholder made one more draft that
 * the next listing could not see either.
 *
 * **Asked for by type**, so the server pages through the drafts and not the transcript around them. It
 * used to be the whole transcript — 1.1 MB for a room of 1,500 messages, on every open of that room,
 * which was most of what opening a room cost. `everyChild` still filters, for a server older than the
 * `type` parameter.
 */
export async function listDrafts(ctx: ContainerContext, roomId: string, threadId: string): Promise<Container[]> {
    const children = await everyChild(ctx.containers, roomId, { type: "rocketchat-draft" });
    return children.filter((child) => readDraft(child).threadId === threadId);
}

/** A new one, titled so that the tree row says what it is about rather than "Untitled". */
export async function createDraft(ctx: ContainerContext, roomId: string, threadId: string): Promise<Container> {
    return ctx.containers.create({
        type: "rocketchat-draft",
        parentId: roomId,
        title: threadId ? "Draft reply" : "Draft message",
        config: draftConfig({ threadId })
    });
}

/**
 * Removes a draft nobody wrote in, and answers whether it went.
 *
 * The composer makes one the moment somebody engages with it and calls this whenever it lets one go:
 * when the room is closed, and — since the box can hold several — when the arrows move to another
 * draft or the + button starts one more. So a room that was opened, looked at and left behind gains
 * nothing, and neither does a box that was stepped through. **Only on the way out**, which is the
 * whole of why it is not a watcher on the document: a draft being emptied by the person typing in it
 * is somebody clearing the box to start again, and deleting it under their caret would take the
 * editor away mid-sentence. A draft with **children** stays whatever its text says: a container
 * embedded in a message is rendered into a file underneath it, and "no text" is not "nothing in it".
 */
export async function dropEmptyDraft(ctx: ContainerContext, draft: Container, text: string): Promise<boolean> {
    if (text.trim()) {
        return false;
    }
    try {
        // An app's form, or one the agent drafted (`command`, `answers`), is something somebody wrote
        // (ADR 0231), text or not — read fresh, because the service and the agent write them after the
        // box attached.
        const fresh = await ctx.containers.get(draft.id);
        const config = (fresh.config as Record<string, unknown> | null) ?? {};
        if (config.form || config.command || config.answers) {
            return false;
        }
        const children = await ctx.containers.children(draft.id, { limit: 1 });
        if (children.items.length > 0) {
            return false;
        }
        await ctx.containers.remove(draft.id);
        return true;
    } catch {
        // One empty container in a tree is a smaller problem than guessing wrong about a message
        // somebody did write.
        return false;
    }
}
