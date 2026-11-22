import { api } from "@/state/auth";
import { ApiRequestError } from "@/lib/api";
import { logger } from "@/lib/logger";
import { openMark } from "@/lib/open-trace";
import { cache, containersById } from "@/state/containers/cache";
import type { Container } from "@note/protocol";
import { getCurrentScope, onScopeDispose, ref, toValue, watch, type MaybeRefOrGetter, type Ref } from "vue";

/**
 * A container **by id**, outside any listing: fetched, looked up in a batch without a 404, asked
 * whether it is there at all, kept live while something on screen draws it, and walked up to its root.
 *
 * A module of its own because it is the other way rows arrive (the listings are
 * `state/containers/levels.ts`): one id at a time, gathered into one batch per moment, with its own
 * memory of what this account turned out not to be able to read.
 */

/**
 * Returns a container, fetching it if the tree has not reached it yet. Plugins and capability calls
 * name containers the sidebar may never have listed, and a 403 or 404 from here is how the server's
 * ACL answers "you may not touch that" — it is not caught, on purpose.
 */
export async function ensureContainer(id: string): Promise<Container> {
    const known = containersById.get(id);
    if (known) {
        return known;
    }
    const fetched = await api.getContainer(id);
    // A deleted row is **readable** on purpose (see `cache`), and it is not a container anybody can be
    // handed: `cache` refuses to store it, so returning it would produce callers holding something the
    // rest of the shell denies all knowledge of.
    if (fetched.deletedAt) {
        throw new Error("That container has been deleted");
    }
    cache(fetched);
    return fetched;
}

/**
 * A container, or nothing — **asked in a way that does not raise a 404**.
 *
 * The platform answers "you may not read this" and "this does not exist" identically and with a 404,
 * on purpose, and every ordinary `GET` for a container that turns out not to be ours is a red line in
 * the console. The walk up from something shared, an embed of a page not shared with the reader, and a
 * tab opening either are ordinary states, so they ask the **batch** route (ADR 0059), where "not yours"
 * is an id missing from a map.
 */
export async function findContainer(id: string): Promise<Container | undefined> {
    const known = containersById.get(id);
    if (known) {
        return known;
    }
    return (await lookUp(id)).row;
}

/**
 * The same lookup, keeping the one answer {@link findContainer} throws away: a container that **is
 * there and is in the trash**.
 *
 * Those are not the same thing and only one of them is a refusal. The platform answers "not yours"
 * and "no such thing" identically and with nothing (ADR 0059), and a caller that cannot tell them
 * from "in the trash" has to say the vaguest of the three about all of them — which is how an embed
 * came to say *"This is not shared with you"* about a picture in the reader's own trash, for the
 * half second between an undo putting the text back and the settle restoring the container.
 *
 * Knowing it is safe here and nowhere else: the row only reaches this window if the reader may read
 * it, so there is nothing to disclose by saying what it says. A container this reader may not see is
 * still simply absent.
 */
async function lookUp(id: string): Promise<{ row?: Container; trashed: boolean }> {
    let found: Container | undefined;
    try {
        found = await gatheredLookUp(id);
    } catch {
        // The desktop copy keys stored answers by URL, and a batch URL naming this id beside others is
        // one it has never seen; the single-container route is what a copied container answers to.
        try {
            found = await api.getContainer(id);
        } catch (error) {
            logger.debug("could not look up a container", id, error);
            return { trashed: false };
        }
    }
    if (!found) {
        return { trashed: false };
    }
    if (found.deletedAt) {
        // Deliberately not cached: the store holds what a reader can be shown, and the trash is not
        // that. This is an answer about the lookup, not a row to draw.
        return { trashed: true };
    }
    cache(found);
    return { row: found, trashed: false };
}

/**
 * **One batch for every lookup asked in the same moment** (2026-10-23), and one lookup per id in flight.
 *
 * {@link findContainer} and {@link containerAvailable} each asked the batch route about one id, so a
 * screen of embeds was a request per embed. An export from the phone showed 25 of them leave together
 * as the app came back to the front: each took 2–3 ms in the app's core and a second in the WebView,
 * which has six connections to an origin and queued the rest. The ids asked for before the next
 * macrotask now go as one request, in chunks of the route's limit (`getContainers`).
 *
 * A failed request fails every lookup in it. Each caller then falls back to the single-container
 * route on its own, as before. A desktop or phone copy answers a batch only when it holds every id in
 * it (ADR 0135), so one id it lacks sends the whole batch to the server. That is still one request,
 * where it used to be one per id.
 */
const lookingUp = new Map<string, Promise<Container | undefined>>();
let gathering: { ids: Set<string>; answer: Promise<Map<string, Container>> } | undefined;

function gatheredLookUp(id: string): Promise<Container | undefined> {
    const running = lookingUp.get(id);
    if (running) {
        return running;
    }
    if (!gathering) {
        const ids = new Set<string>();
        const answer = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => {
            gathering = undefined;
            openMark("containers looked up", { ids: ids.size });
            return api.getContainers([...ids]);
        });
        gathering = { ids, answer };
    }
    gathering.ids.add(id);
    const lookup = gathering.answer
        .then((answer) => answer.get(id))
        .finally(() => {
            if (lookingUp.get(id) === lookup) {
                lookingUp.delete(id);
            }
        });
    lookingUp.set(id, lookup);
    return lookup;
}

/** Whether an error is the platform refusing a container, as opposed to failing to answer. */
function isRefusal(error: unknown): boolean {
    return error instanceof ApiRequestError
        ? error.status === 404 || error.status === 403
        : error instanceof Error && /deleted/.test(error.message);
}

/**
 * Whether an embed has anything to draw: `true`, `false` — or it throws, when nobody could say.
 *
 * Read by hosts that *act* on "unavailable" — an invitation falls back to its `.ics`, an event card
 * closes itself — so it may only be said of a container that is really not there for this reader. A
 * network failure or a 500 is not an answer and is let through.
 */
export async function containerAvailable(id: string): Promise<boolean> {
    if (containersById.has(id)) {
        return true;
    }
    let found: Container | undefined;
    try {
        found = await gatheredLookUp(id);
    } catch {
        try {
            found = await ensureContainer(id);
        } catch (error) {
            if (isRefusal(error)) {
                return false;
            }
            throw error;
        }
    }
    if (!found || found.deletedAt) {
        return false;
    }
    cache(found);
    return true;
}

/** Whether a container is one this reader has: still being decided, yes, or no. */
/**
 * What a lookup for a container on screen can answer.
 *
 * `trashed` is separate from `absent` because only one of them is about permission: see
 * {@link lookUp}. What a caller should *draw* for it differs — a tab opened on one says it has been
 * deleted, an embed of one waits, because the commonest reason a page still names a container in the
 * trash is that it is on its way back out of it.
 */
export type ContainerPresence = "loading" | "present" | "trashed" | "absent";

/**
 * Ids something on screen is waiting to see, with how many things are waiting.
 *
 * The push normally drops a row this window has never heard of whose level nobody has opened. A row
 * somebody is *drawing a placeholder for* is the exception: `/table` in a document creates a container
 * and writes its embed in one keystroke, and in a second window the text can arrive before the row,
 * so the card asks, is told "not there", and has to be able to change its mind when the row lands.
 */
export const awaited = new Map<string, number>();

function awaitRow(id: string): void {
    awaited.set(id, (awaited.get(id) ?? 0) + 1);
}

function releaseRow(id: string): void {
    const count = (awaited.get(id) ?? 0) - 1;
    if (count > 0) {
        awaited.set(id, count);
    } else {
        awaited.delete(id);
    }
}

/**
 * {@link findContainer}'s answer, kept live for as long as something is drawing it.
 *
 * Asked once per id, and then left to the map: present the moment the row lands (whether this lookup
 * or a pushed frame put it there), absent when the lookup finds nothing, and back to absent if the
 * container is deleted while on screen.
 *
 * **Call it in `setup()`**, like any composable: the watcher belongs to the calling component's scope.
 */
export function containerPresence(id: MaybeRefOrGetter<string>): Readonly<Ref<ContainerPresence>> {
    const presence = ref<ContainerPresence>("loading");
    let asked: string | undefined;
    /** What the lookup said, once it has said anything: `absent` or `trashed`. */
    let answered: ContainerPresence | undefined;

    watch(
        [() => toValue(id), () => containersById.get(toValue(id))],
        ([target, row]) => {
            if (row) {
                presence.value = "present";
                return;
            }
            if (asked === target) {
                if (answered) {
                    presence.value = answered;
                }
                return;
            }
            if (asked !== undefined) {
                releaseRow(asked);
            }
            asked = target;
            answered = undefined;
            awaitRow(target);
            presence.value = "loading";
            void lookUp(target).then((found) => {
                if (asked !== target) {
                    return;
                }
                answered = found.trashed ? "trashed" : "absent";
                if (!found.row && !containersById.has(target)) {
                    presence.value = answered;
                }
            });
        },
        { immediate: true }
    );
    if (getCurrentScope()) {
        onScopeDispose(() => {
            if (asked !== undefined) {
                releaseRow(asked);
            }
        });
    }

    return presence;
}

/**
 * The same question about many containers: the store first, then **one** batch for whatever is left.
 *
 * The lookup covers the whole set before anything is fetched, so a set of thirty is one request when
 * the cache is cold rather than thirty (ADR 0059). An id the reader may not see is missing from the
 * answer. A failed request throws: a plugin takes an id left out as "not yours", and a network that
 * dropped has not said that about anything.
 */
export async function findContainers(ids: readonly string[]): Promise<Map<string, Container>> {
    const answer = new Map<string, Container>();
    const missing: string[] = [];
    for (const id of ids) {
        const known = containersById.get(id);
        if (known) {
            answer.set(id, known);
        } else {
            missing.push(id);
        }
    }
    if (missing.length > 0) {
        // Whole or not at all from a desktop copy (ADR 0135): an id it does not hold sends the batch to
        // the server, so a missing id here is the server's "not yours" and never the copy's silence.
        const fetched = await api.getContainers(missing);
        for (const [id, container] of fetched) {
            if (!container.deletedAt) {
                cache(container);
                answer.set(id, container);
            }
        }
    }
    return answer;
}

/**
 * Where a container sits, from the root down to its parent.
 *
 * A request per level at most once per ancestor for the whole tab: each fetch lands in
 * `containersById`, so the second embed from the same folder resolves without the network. Stops on
 * the first ancestor it may not read rather than failing — "… / Handover" is a better answer than none,
 * and never names a folder the reader has no access to.
 */
export async function loadAncestors(id: string, limit = 8): Promise<Container[]> {
    const chain: Container[] = [];
    const seen = new Set<string>([id]);
    let next = containersById.get(id)?.parentId ?? null;
    while (next && chain.length < limit && !seen.has(next) && !outOfReach.has(next)) {
        seen.add(next);
        const parent = await findContainer(next);
        if (!parent) {
            // Remembered, not merely given up on: the parent of a shared folder is the sharer's own
            // root, and without this every switch to a tab inside a share asked about it again.
            outOfReach.add(next);
            break;
        }
        chain.unshift(parent);
        next = parent.parentId;
    }
    return chain;
}

/**
 * Ancestors this account turned out not to be able to read — the container a share hangs under.
 * Cleared whenever the roots are reloaded, which is sign-in and every reconnect.
 */
export const outOfReach = new Set<string>();
