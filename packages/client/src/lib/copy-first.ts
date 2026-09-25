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
 *
 * **Inside the window the server is still not waited for.** What it answered last is held, and a read
 * asked again is answered with that at once and asked of the server behind it — so the re-read after
 * an update is the server's answer (the loop still has no second round: the held answer *is* the one
 * the update carried), and a room or folder somebody flicks back to within half a minute paints as
 * fast as it did the first time. It used to wait on the network there, which on a slow connection was
 * the one click in a desktop app that felt like a web page.
 */
const trustTheCopyAgainAfter = 30_000;

/** Reads the server has answered, by key, with the time it did — pruned as it is written. */
const servedByTheServer = new Map<string, number>();

/**
 * What the server answered last, by the exact question — pruned with {@link servedByTheServer}.
 *
 * By the question and not by `key`, because `key` names a whole level and a level is asked for a page
 * at a time: the second page's answer is not the first page's.
 */
const heldAnswers = new Map<string, { key: string; value: unknown }>();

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
        for (const [question, held] of heldAnswers) {
            if (held.key === each) {
                heldAnswers.delete(question);
            }
        }
    }
}

function hold<T>(read: CopyFirstRead<T>, value: T): void {
    const question = read.question ?? read.key;
    // Re-inserted, so the map's order stays the order answers arrived in.
    heldAnswers.delete(question);
    try {
        // A copy going in as well as coming out: the value is also handed to the caller that asked.
        heldAnswers.set(question, { key: read.key, value: structuredClone(value) });
    } catch {
        // Not a value that can be copied. Then it is not held, and the window asks the server as it
        // always did.
    }
}

/** A copy of what is held: a caller may sort or splice what it is handed, and the next one must not see it. */
function held<T>(read: CopyFirstRead<T>): T | undefined {
    const entry = heldAnswers.get(read.question ?? read.key);
    return entry === undefined ? undefined : structuredClone(entry.value as T);
}

function servedRecently(key: string, now: number): boolean {
    const when = servedByTheServer.get(key);
    return when !== undefined && now - when < trustTheCopyAgainAfter;
}

/**
 * Lets go of every held answer that names one of these containers — the level a change was in, the
 * container that changed.
 *
 * A held answer is only as good as the silence since: the platform announces every change, and an
 * answer that predates one is the reader's own mail drawn unread after they have read it. By id
 * within the key, which is how every key here is spelt (`children:<id>:…`, `content:<id>`,
 * `contents:<id>,<id>`).
 */
export function letGoOfAnswersAbout(ids: readonly string[]): void {
    for (const [question, held] of heldAnswers) {
        if (ids.some((id) => id && held.key.includes(id))) {
            heldAnswers.delete(question);
        }
    }
}

/** Every held answer — for a socket that was down, whose missed changes nobody can name. */
export function letGoOfHeldAnswers(): void {
    heldAnswers.clear();
}

/** For tests, and for a sign-out: nothing here belongs to the next account. */
export function forgetWhatTheServerAnswered(): void {
    servedByTheServer.clear();
    heldAnswers.clear();
}

export interface CopyFirstRead<T> {
    /** Names this exact question — the route and every parameter that changes the answer. */
    key: string;
    /**
     * Where `key` names more than one question — a level, asked a page at a time — the one this is.
     * What the server answered is held under it ({@link heldAnswers}). Defaults to `key`.
     */
    question?: string;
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
    if (!read.onUpdate) {
        const plain = await read.ask(false);
        markServed(read.key, Date.now());
        return plain.value;
    }
    const onUpdate = read.onUpdate;

    if (servedRecently(read.key, now)) {
        const last = held(read);
        if (last === undefined) {
            // Asked of the server recently under this key, but not this page of it: the server, then.
            const plain = await read.ask(false);
            markServed(read.key, Date.now());
            hold(read, plain.value);
            return plain.value;
        }
        behind(read, last, onUpdate);
        return last;
    }

    const first = await read.ask(true);
    if (!first.fromCopy) {
        // A browser, an older desktop app, or a question the copy could not answer in full: this *is*
        // the server's answer, and there is nothing to correct it with.
        markServed(read.key, Date.now());
        hold(read, first.value);
        return first.value;
    }
    behind(read, first.value, onUpdate);
    return first.value;
}

/** Asks the server what `shown` answered already, and hands its answer over only if it differs. */
function behind<T>(read: CopyFirstRead<T>, shown: T, onUpdate: (value: T) => void): void {
    void (async () => {
        try {
            const second = await read.ask(false);
            markServed(read.key, Date.now());
            hold(read, second.value);
            if (!read.same(shown, second.value)) {
                onUpdate(second.value);
            }
        } catch (error) {
            // Not reported: an answer is on screen, and this is the half that was always allowed to
            // fail.
            logger.debug("the server did not answer a read that was already answered", read.key, error);
        }
    })();
}
