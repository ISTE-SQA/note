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
 */

export interface DraftFields {
    /** RocketChat's id for the message this answers, when the draft belongs to a thread panel. */
    threadId: string;
}

export function readDraft(container: Container): DraftFields {
    const raw = (container.config as Record<string, unknown> | null) ?? {};
    return { threadId: typeof raw.threadId === "string" ? raw.threadId : "" };
}

export function draftConfig(fields: DraftFields): Record<string, unknown> {
    return {
        threadId: fields.threadId,
        /** What the tree and anything listing the room read to draw this as unsent. */
        draft: true
    };
}

/**
 * The draft for one composer: this room's, or this thread's.
 *
 * The **oldest** match rather than the newest, so that a draft the agent left yesterday is the one
 * offered rather than being buried under one made by a stray click. More than one is possible — two
 * tabs, a person and the agent — and the rest stay in the tree until they are opened.
 */
export async function findDraft(
    ctx: ContainerContext,
    roomId: string,
    threadId: string
): Promise<Container | undefined> {
    const page = await ctx.containers.children(roomId, { limit: 200 });
    return page.items.find((child) => child.type === "rocketchat-draft" && readDraft(child).threadId === threadId);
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
 * The composer makes one the moment somebody engages with it and calls this when the room is closed,
 * so a room that was opened, looked at and left behind gains nothing. A draft with **children** stays
 * whatever its text says: a container embedded in a message is rendered into a file underneath it,
 * and "no text" is not "nothing in it".
 */
export async function dropEmptyDraft(ctx: ContainerContext, draft: Container, text: string): Promise<boolean> {
    if (text.trim()) {
        return false;
    }
    try {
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
