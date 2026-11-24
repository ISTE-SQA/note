import type { ContainerContext } from "@note/plugin-api";
import { computed, onBeforeUnmount, shallowRef, watch, type ComputedRef, type Ref } from "vue";
import { describe, type Row, type RowSource } from "./rows";

/**
 * **The words of the mail itself**, for a folder's search box (reported 2026-11-24: the box should be
 * a general search, not only an address search).
 *
 * The listing filter (`filterFields` in the manifest) matches what a row shows — subject, people,
 * preview — as a substring, on the platform and on the desktop copy alike, and it is complete and in
 * date order. What it cannot reach is the rest of a mail's text: that is in the full-text index, which
 * this asks, scoped to the folder. Its hits come after the listing's rows and are the mails it did not
 * already list, ranked as the index ranks them.
 */

/** Words shorter than this are mostly prefixes still being typed, which the index matches as nothing. */
const MIN_LENGTH = 3;
/** After the listing's own 200 ms, so the cheap answer is on screen before the index is asked. */
const DEBOUNCE_MS = 350;
const LIMIT = 30;

/**
 * The folder's mails whose text says `query`, as rows. Each is drawn as a mail filed here would be: the
 * message, opening in its conversation (`reference`), as a row standing for a mail the folder points at.
 */
export async function textMatches(
    ctx: Pick<ContainerContext, "containers">,
    source: RowSource,
    folderId: string,
    query: string,
    signal: AbortSignal
): Promise<Row[]> {
    const hits = await ctx.containers.search(query, {
        types: ["mail-message"],
        container: folderId,
        limit: LIMIT,
        signal
    });
    if (hits.length === 0 || signal.aborted) {
        return [];
    }
    const messages = await ctx.containers.many(hits.map((hit) => hit.id));
    const rows: Row[] = [];
    for (const hit of hits) {
        const message = messages.get(hit.id);
        const row = message && (await describe(source, message));
        if (!message || !row) {
            continue;
        }
        // Held in a conversation, as every mail is now: opened there, at this mail. One the folder
        // holds itself is its own row already.
        const inThread = message.parentId !== null && message.parentId !== folderId;
        rows.push(inThread ? { ...row, reference: message.parentId!, linked: true } : row);
    }
    return rows;
}

/**
 * {@link textMatches} for the box as it is typed into: debounced, the previous question abandoned on
 * every keystroke, and nothing at all for a needle too short to be a word. Answers the rows the
 * listing (`listed`) does not already hold, so a mail is never in the list twice.
 */
export function useTextMatches(options: {
    ctx: Pick<ContainerContext, "containers">;
    source: RowSource;
    folderId: Ref<string>;
    query: Ref<string>;
    listed: Ref<readonly Row[]>;
}): ComputedRef<Row[]> {
    const found = shallowRef<Row[]>([]);
    let pending: ReturnType<typeof setTimeout> | undefined;
    let asking: AbortController | undefined;
    const stop = (): void => {
        clearTimeout(pending);
        asking?.abort();
    };
    watch([options.query, options.folderId], ([query, folderId]) => {
        stop();
        found.value = [];
        const needle = query.trim();
        if (needle.length < MIN_LENGTH) {
            return;
        }
        pending = setTimeout(() => {
            const mine = new AbortController();
            asking = mine;
            textMatches(options.ctx, options.source, folderId, needle, mine.signal)
                .then((rows) => {
                    if (!mine.signal.aborted) {
                        found.value = rows;
                    }
                })
                // best-effort: the listing above is the search's complete answer for what the rows
                // show, and an index that cannot be asked adds nothing rather than an error
                .catch(() => undefined);
        }, DEBOUNCE_MS);
    });
    onBeforeUnmount(stop);
    return computed(() => {
        const listed = new Set(options.listed.value.map((row) => row.container.id));
        return found.value.filter((row) => !listed.has(row.container.id));
    });
}
