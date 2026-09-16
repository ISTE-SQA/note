import { logger } from "@/lib/logger";

/**
 * Reads drawn from the desktop copy at once and corrected from the server behind them (ADR 0173).
 *
 * ADR 0172 gave the sidebar this shape by hand: ask copy-first, draw what comes back, ask again
 * without the header, adopt that. The store could do it by hand because the store *is* the state — it
 * applies the second answer itself. A plugin cannot: it is handed a promise, and a promise resolves
 * once. So the second answer is handed to it, through an `onUpdate` the caller passes, and the whole
 * of what is delicate about that lives here rather than in five views.
 *
 * **The delicate part is the loop.** A plugin's answer to "something changed" is to read again —
 * RocketChat's conversation does exactly that, debounced, on every nudge — and if reading again were
 * to reach the copy again, a copy that is behind would produce the same difference, the same
 * `onUpdate`, and the same re-read, for as long as it stayed behind. So a read the **server** has
 * answered is remembered for a little while, and the same read asked again inside that window goes
 * straight to the server. The re-read after an update is therefore the server's, cannot differ from
 * the server, and the loop has no second round.
 *
 * The window is short on purpose. It is there to cover the re-read a nudge provokes, not to be a
 * cache: a room opened again a minute later should paint from the disk like the first one did.
 */
const trustTheCopyAgainAfter = 30_000;

/** Reads the server has answered, by key, with the time it did — pruned as it is written. */
const servedByTheServer = new Map<string, number>();

/** A backstop against a window that has read thousands of distinct levels; the oldest go first. */
const remembered = 500;

function markServed(key: string, now: number): void {
    // Deleted before it is set, because `Map.set` on a key that is already there leaves it where it
    // was — and the pruning below walks the map oldest first.
    servedByTheServer.delete(key);
    servedByTheServer.set(key, now);
    for (const [each, when] of servedByTheServer) {
        if (servedByTheServer.size <= remembered && now - when < trustTheCopyAgainAfter) {
            break;
        }
        servedByTheServer.delete(each);
    }
}

function servedRecently(key: string, now: number): boolean {
    const when = servedByTheServer.get(key);
    return when !== undefined && now - when < trustTheCopyAgainAfter;
}

/** For tests, and for a sign-out: nothing here belongs to the next account. */
export function forgetWhatTheServerAnswered(): void {
    servedByTheServer.clear();
}

export interface CopyFirstRead<T> {
    /** Names this exact question — the route and every parameter that changes the answer. */
    key: string;
    /** Asks it, copy-first or not, and says which the answer was. */
    ask(copyFirst: boolean): Promise<{ value: T; fromCopy: boolean }>;
    /** Handed the server's answer, and only when it differs from the copy's. */
    onUpdate?: ((value: T) => void) | undefined;
    /** Whether the two answers say the same thing, so an unchanged level wakes nobody. */
    same(copy: T, server: T): boolean;
}

/**
 * Asks for the copy's answer, hands it back, and asks the server behind it.
 *
 * With no `onUpdate` this is the plain read it always was — a caller that cannot take a second answer
 * must not be given a first one that may be behind.
 *
 * **The server's half is silent.** No spinner, because what it would spin over is already drawn, and
 * no toast, because a server that cannot be reached is the case the copy exists for. The rule is
 * ADR 0172's, and it is the same rule here.
 */
export async function copyFirst<T>(read: CopyFirstRead<T>): Promise<T> {
    const now = Date.now();
    if (!read.onUpdate || servedRecently(read.key, now)) {
        const plain = await read.ask(false);
        markServed(read.key, Date.now());
        return plain.value;
    }

    const first = await read.ask(true);
    if (!first.fromCopy) {
        // A browser, an older desktop app, or a question the copy could not answer in full: this *is*
        // the server's answer, and there is nothing to correct it with.
        markServed(read.key, Date.now());
        return first.value;
    }

    const onUpdate = read.onUpdate;
    void (async () => {
        try {
            const second = await read.ask(false);
            markServed(read.key, Date.now());
            if (!read.same(first.value, second.value)) {
                onUpdate(second.value);
            }
        } catch (error) {
            // Not reported: the copy's answer is on screen, and this is the half that was always
            // allowed to fail.
            logger.debug("the server did not answer a read the copy had already answered", read.key, error);
        }
    })();
    return first.value;
}
