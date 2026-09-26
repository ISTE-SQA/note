import { logger, platform } from "./context.js";
import { shallowRef, triggerRef } from "vue";

/**
 * What a message's **document** says, for the transcript to render (ADR 0009).
 *
 * A message is written into a document when it settles, and from then on that page is the thing worth
 * rendering rather than the row it was written from. They start identical and come apart the moment
 * anything happens to the page: a markdown table imported into a real table container, an embed, a
 * correction somebody made to their own copy. The conversation should show what the page says, or
 * "open it in a tab" and "read it here" are two different documents with one name.
 *
 * Read with `ctx.containers.contents` — one request for a whole conversation, which is what that
 * door exists for — and cached here rather than in a component, because the panel and a chat open
 * in a tab are two views of one transcript and must not each hold their own copy.
 *
 * A body that has not arrived is *absent*, not empty: the caller falls back to the message's own text,
 * so a conversation renders immediately and sharpens a moment later instead of flashing blank.
 */

const bodies = shallowRef(new Map<string, string>());

/** What the document holding this message says, if it has been read. */
export function messageBody(containerId: string | null | undefined): string | undefined {
    return containerId ? bodies.value.get(containerId) : undefined;
}

/**
 * Reads the documents of a conversation, skipping the ones already held.
 *
 * Ids the server leaves out — a document deleted since the message was written — are simply not in
 * the map, and the transcript goes on showing what was said.
 */
export async function loadMessageBodies(containerIds: readonly (string | null | undefined)[]): Promise<void> {
    const wanted = [...new Set(containerIds.filter((id): id is string => Boolean(id) && !bodies.value.has(id!)))];
    if (wanted.length === 0) {
        return;
    }
    watchForChanges();
    try {
        record(await platform().containers.contents(wanted));
    } catch (error) {
        logger.debug("could not read the documents behind a conversation", error);
    }
}

/** Held bodies whose document has changed since, read again together. */
const stale = new Set<string>();
let rereadTimer: ReturnType<typeof setTimeout> | undefined;
let watching = false;

/**
 * **A held body is read again when its document changes** (ADR 0135).
 *
 * A body already held is one {@link loadMessageBodies} does not ask for again, so without this a page
 * edited after the conversation was drawn — a table imported, a correction — stayed as it was until a
 * reload. The platform says when a document's text has moved (`change: "content"`), once it settles;
 * one listener for the whole module, because the cache is the module's.
 */
function watchForChanges(): void {
    if (watching) {
        return;
    }
    watching = true;
    platform().containers.onChanged((event) => {
        if (event.change !== "content" || !bodies.value.has(event.containerId)) {
            return;
        }
        stale.add(event.containerId);
        clearTimeout(rereadTimer);
        rereadTimer = setTimeout(() => void rereadStale(), 100);
    });
}

async function rereadStale(): Promise<void> {
    const ids = [...stale];
    stale.clear();
    try {
        record(await platform().containers.contents(ids));
    } catch (error) {
        logger.debug("could not read a changed document again", error);
    }
}

function record(texts: Map<string, string>): void {
    for (const [id, text] of texts) {
        bodies.value.set(id, text);
    }
    triggerRef(bodies);
}

/**
 * Records what a document says now, without a round trip.
 *
 * For the window that just changed one — importing a table rewrites the page, and it knows the result
 * because it made it. Waiting for a re-read would show the pipes for as long as the CRDT flush takes.
 */
export function setMessageBody(containerId: string, text: string): void {
    bodies.value.set(containerId, text);
    triggerRef(bodies);
}
