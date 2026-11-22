/**
 * Rows drawn but not yet shown, because their height is not known yet (ADR 0179) — and the one
 * "Loading…" that says so, once the wait has lasted long enough to be noticed.
 *
 * A module of its own because it is the transcript's reveal and nothing else: which rows are hidden,
 * which batch each is waiting in, and when `lib/settle.ts` says a batch may be shown.
 */
import { traceOpen } from "@note/plugin-api";
import {
    computed,
    nextTick,
    onBeforeUnmount,
    ref,
    shallowRef,
    watch,
    type ComputedRef,
    type Ref,
    type ShallowRef
} from "vue";
import { settle } from "../../lib/settle";
import type { Entry, RoomWindow } from "./model";
import { messageRow } from "./reader-scroll";

/**
 * **One "Loading…", and only for a wait somebody would notice.**
 *
 * Opening a room is two waits back to back — the page being read (`loading`), then its rows drawn
 * but hidden while they settle (`unshown`) — and each used to say so in its own way: a line of text
 * in the transcript, then a pill over it. A room that opened in 300 ms flashed both, one after the
 * other, in two different places. Now the two are one wait, said once, in the pill; and said only
 * once it has lasted {@link WAIT_SHOWN_AFTER}, because a room read from this machine's copy is on
 * screen before the word would be legible.
 *
 * Half a second rather than the 300 ms it was: measured on a phone-speed CPU, a room read from the
 * copy is drawn in 300–450 ms, so at 300 the pill came up for a tenth of a second on most opens —
 * a flicker, which reads as something going wrong. A room that really is waiting (its first page
 * coming from RocketChat) takes seconds and still says so.
 */
const WAIT_SHOWN_AFTER = 500;

/** The hidden rows and their batches, as {@link useRowSettling} hands them to the view. */
export interface RowSettling {
    /**
     * **Messages drawn but not yet shown**, because their height is not known yet (ADR 0179).
     *
     * A row is not its final size when it is rendered: its files are listed a request later, a picture
     * decodes, an embed mounts a plugin two async hops away. Shown straight away, every page of history
     * rearranged itself for a second after it arrived — "a lot of after-load scrolling". So a row that
     * enters the transcript is rendered `invisible` — taking its real space, so that sticking to the
     * bottom and holding the reader's place both work on true heights — and is shown once
     * `lib/settle.ts` says it has stopped changing, or after a bounded wait when something never
     * finishes.
     *
     * Keyed by container id, and only for rows that were **not** in the transcript a moment ago: an edit
     * or a reaction replaces a row in place, and a message already on screen must not blink.
     */
    settling: ShallowRef<Set<string>>;
    /** The room is being read, or nothing of it is shown yet. */
    waiting: ComputedRef<boolean>;
    /** {@link waiting} has lasted {@link WAIT_SHOWN_AFTER}, and the pill says so. */
    waitShown: Ref<boolean>;
    /**
     * **The rows of a room's first screen, while it is being drawn** (`drawFirstScreen`).
     *
     * That screen is drawn in steps — the newest few messages, then more until the pane is full — and it
     * is shown as **one** batch once it is. Each step shown as it settled would reveal the bottom of the
     * screen while the rows above were still hidden, or the reverse, for a frame or two: the first thing
     * the reader sees of a room would be half of it.
     */
    opening: string[] | undefined;
    showWhenSettled(ids: string[]): void;
    /** Resolves when every row waiting to be shown *now* has been; rows arriving meanwhile are not waited for. */
    whenSettled(): Promise<void>;
}

/** {@link RowSettling} with what only this module touches. */
interface SettlingState extends RowSettling {
    win: RoomWindow;
    log: ComputedRef<HTMLElement | undefined>;
    /** Every batch still being waited on, so a page can wait for its own rows before it lets go. */
    batches: Set<Promise<void>>;
    waitTimer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Hides each row arriving in `transcript` until it has settled — unless `wasPending` says it takes the
 * place of a row already on screen. `log` is the transcript's scroller. Call during setup: this sets up
 * the watchers.
 */
export function useRowSettling(
    win: RoomWindow,
    transcript: ComputedRef<Entry[]>,
    log: ComputedRef<HTMLElement | undefined>,
    wasPending: (containerId: string) => boolean
): RowSettling {
    const settling = shallowRef(new Set<string>());
    /** Nothing in the transcript is shown yet: what opening a room looks like until its first page settles. */
    const unshown = computed(
        () => transcript.value.length > 0 && transcript.value.every((entry) => settling.value.has(entry.container.id))
    );
    const state: SettlingState = {
        win,
        log,
        settling,
        waiting: computed(() => win.loading.value || unshown.value),
        waitShown: ref(false),
        opening: undefined,
        batches: new Set<Promise<void>>(),
        waitTimer: undefined,
        showWhenSettled: (ids) => showWhenSettled(state, ids),
        whenSettled: async () => {
            await Promise.all([...state.batches]);
        }
    };
    watch(
        state.waiting,
        (now) => {
            clearTimeout(state.waitTimer);
            if (!now) {
                state.waitShown.value = false;
                return;
            }
            state.waitTimer = setTimeout(() => (state.waitShown.value = true), WAIT_SHOWN_AFTER);
        },
        { immediate: true }
    );
    onBeforeUnmount(() => clearTimeout(state.waitTimer));
    watch(
        () => transcript.value.map((entry) => entry.container.id),
        (ids, previous) => hideArrivals(state, ids, previous, wasPending),
        // Before the render, so a new row's first paint is already the hidden one.
        { flush: "pre" }
    );
    return state;
}

/** Hides the rows in `ids` that were not in `previous`, and stops waiting for rows that left. */
function hideArrivals(
    state: SettlingState,
    ids: string[],
    previous: string[] | undefined,
    wasPending: (containerId: string) => boolean
): void {
    const { settling } = state;
    const before = new Set(previous ?? []);
    // A sent message taking over its pending row (see `sentAs`) is already on screen at its height.
    const arriving = ids.filter((id) => !before.has(id) && !wasPending(id));
    // Rows that left the window are not waited for any more.
    const present = new Set(ids);
    const kept = [...settling.value].filter((id) => present.has(id));
    if (arriving.length === 0 && kept.length === settling.value.size) {
        return;
    }
    settling.value = new Set([...kept, ...arriving]);
    if (arriving.length === 0) {
        return;
    }
    if (state.opening) {
        state.opening.push(...arriving);
        return;
    }
    showWhenSettled(state, arriving);
}

/** Hidden rows, shown together once `lib/settle.ts` says they have stopped changing. */
function showWhenSettled(state: SettlingState, ids: string[]): void {
    const { win, log, batches, settling } = state;
    const { roomId } = win;
    const room = roomId.value;
    const batch = (async () => {
        await nextTick();
        await settle(
            () => ids.map((id) => messageRow(log.value, id)).filter((row): row is HTMLElement => row !== undefined),
            {
                cancelled: () => roomId.value !== room
            }
        );
    })();
    batches.add(batch);
    void batch.finally(() => {
        batches.delete(batch);
        if (roomId.value !== room) {
            return;
        }
        traceOpen("rc: rows shown", ids.length);
        const next = new Set(settling.value);
        for (const id of ids) {
            next.delete(id);
        }
        settling.value = next;
    });
}
