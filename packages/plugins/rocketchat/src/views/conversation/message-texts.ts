/**
 * The words of the messages in sight: read in one request before they are drawn, read again when the
 * platform says one changed, asked for again when a read failed — and what a row is handed to draw,
 * a correction saved from here included.
 *
 * A module of its own because the transcript's rows and the text in them are two reads with two
 * lifetimes: the rows are the window, and the texts are a cache over it (`lib/bodies.ts`).
 */
import type { Container } from "@note/protocol";
import { computed, onBeforeUnmount, ref, shallowRef, type ComputedRef, type Ref, type ShallowRef } from "vue";
import { readMessage, type MessageInfo } from "../../lib/config";
import { recordBodies, settledBodies, wantedBodies, type BodyEntry, type BodyRow } from "../../lib/bodies";
import { pendingEdit } from "../../lib/pending-edits";
import { transcriptRows, type Stored } from "../../lib/window";
import type { RoomWindow } from "./model";

/** The texts held, and the timers that read them again. */
interface TextsState {
    win: RoomWindow;
    threadOf: Ref<string | undefined>;
    /**
     * `containerId → markdown`, kept rather than re-read on every reload — a mirrored message is not a
     * document anybody is typing. Kept *with* what it was read against, so an edit or a create that raced
     * its own text is asked about again (`lib/bodies.ts`).
     */
    bodies: ShallowRef<Map<string, BodyEntry>>;
    /** The last read of the texts failed. Said under the transcript, and retried rather than remembered. */
    bodiesFailed: Ref<boolean>;
    /**
     * **A message's text, read again because the platform says it changed** (ADR 0135).
     *
     * The mirror makes a message and writes its words a moment later, and rewrites them on an edit; the
     * platform announces the write once the document settles (`change: "content"`). So the text is asked
     * for exactly then, and what comes back is believed — this replaced a timer that asked every two
     * seconds for half a minute in case a write had landed that nobody announced. Coalesced, because a
     * mirror pass writes a room's worth at once.
     */
    staleBodies: Set<string>;
    staleTimer: ReturnType<typeof setTimeout> | undefined;
    /**
     * Asking again for texts whose read **failed** — the one thing no change event will ever say.
     *
     * A write that has not landed yet is not waited for here: the platform announces it when it does
     * (ADR 0135, {@link bodyChanged}). A failure backs off, and gives up after a handful of tries; the
     * next change in the room reloads anyway, which asks again.
     */
    bodyRetry: ReturnType<typeof setTimeout> | undefined;
    bodyFailures: number;
}

/** What {@link useMessageTexts} hands the view. */
interface MessageTexts {
    bodies: ShallowRef<Map<string, BodyEntry>>;
    /** The texts alone, `containerId → markdown`. */
    bodyTexts: ComputedRef<Map<string, string>>;
    bodiesFailed: Ref<boolean>;
    loadBodies(rows: Stored[]): Promise<void>;
    bodyChanged(containerId: string): void;
    bodyOf(container: Container): string;
    shownInfo(entry: { container: Container; info: MessageInfo }): MessageInfo;
    shownBody(entry: { container: Container; info: MessageInfo }): string;
    /** Forgets every text and stops asking again, for a room being left. */
    resetTexts(): void;
}

/**
 * The texts of the room in `win`, the thread open beside it (`threadOf`) included. Call during setup:
 * the timers are cleared when the view unmounts.
 */
export function useMessageTexts(win: RoomWindow, threadOf: Ref<string | undefined>): MessageTexts {
    const state: TextsState = {
        win,
        threadOf,
        bodies: shallowRef(new Map<string, BodyEntry>()),
        bodiesFailed: ref(false),
        staleBodies: new Set<string>(),
        staleTimer: undefined,
        bodyRetry: undefined,
        bodyFailures: 0
    };
    const { bodies } = state;
    onBeforeUnmount(() => clearTimeout(state.staleTimer));
    onBeforeUnmount(() => clearTimeout(state.bodyRetry));
    return {
        bodies,
        bodyTexts: computed(() => new Map([...bodies.value].map(([id, entry]) => [id, entry.text]))),
        bodiesFailed: state.bodiesFailed,
        loadBodies: (rows) => loadBodies(state, rows),
        bodyChanged: (containerId) => bodyChanged(state, containerId),
        bodyOf: (container) => bodyOf(state, container),
        shownInfo: (entry) => shownInfo(state, entry),
        shownBody: (entry) => shownBody(state, entry),
        resetTexts: () => resetTexts(state)
    };
}

/**
 * The text of every message about to be drawn, fetched before it is — in **one** request.
 *
 * This used to ask for each message on its own, eight at a time. Forty messages is a page of this
 * transcript, so a page cost forty round trips and forty permission checks, and paging up cost forty
 * more; it is the whole of what "the chat takes seconds to load" measured, and what "countless small
 * requests" was looking at. `contents` asks for all of them together (§5, `ContainerApi.contents`).
 */
async function loadBodies(state: TextsState, rows: Stored[]): Promise<void> {
    const { win, bodies, bodiesFailed } = state;
    const { ctx, roomId } = win;
    const asking = roomId.value;
    const described = rows.map(bodyRow);
    const wanted = wantedBodies(described, bodies.value, Date.now());
    if (wanted.length > 0) {
        let texts: Map<string, string> | undefined;
        try {
            texts = await ctx.containers.contents(wanted.map((row) => row.id));
        } catch (error) {
            // Nothing recorded: a read that failed says nothing about what the messages hold, and
            // recording it as empty was a page of blank messages that were never asked about again.
            ctx.log.debug("could not read the text of these messages", { error: String(error) });
        }
        if (roomId.value !== asking) {
            return;
        }
        bodiesFailed.value = texts === undefined;
        bodies.value = recordBodies(wanted, bodies.value, texts, Date.now());
    }
    scheduleBodyRetry(state);
}

function bodyChanged(state: TextsState, containerId: string): void {
    if (!inSight(state).some((row) => row.container.id === containerId)) {
        return;
    }
    state.staleBodies.add(containerId);
    clearTimeout(state.staleTimer);
    state.staleTimer = setTimeout(() => void rereadBodies(state), 100);
}

async function rereadBodies(state: TextsState): Promise<void> {
    const { win, bodies, staleBodies } = state;
    const { ctx, roomId } = win;
    const asking = roomId.value;
    const rows = inSight(state)
        .filter((row) => staleBodies.has(row.container.id))
        .map(bodyRow);
    staleBodies.clear();
    if (rows.length === 0) {
        return;
    }
    try {
        const texts = await ctx.containers.contents(rows.map((row) => row.id));
        if (roomId.value === asking) {
            bodies.value = settledBodies(rows, bodies.value, texts, Date.now());
        }
    } catch (error) {
        ctx.log.debug("could not read a changed message again", { error: String(error) });
    }
}

function bodyRow(entry: Stored): BodyRow {
    return {
        id: entry.container.id,
        editedAt: entry.info.editedAt,
        createdAt: entry.container.createdAt,
        hasText: entry.info.hasText
    };
}

function scheduleBodyRetry(state: TextsState): void {
    clearTimeout(state.bodyRetry);
    state.bodyRetry = undefined;
    if (!state.bodiesFailed.value) {
        state.bodyFailures = 0;
        return;
    }
    state.bodyFailures += 1;
    if (state.bodyFailures > 5) {
        return;
    }
    state.bodyRetry = setTimeout(
        () => void loadBodies(state, inSight(state)),
        Math.min(30_000, 1000 * 2 ** state.bodyFailures)
    );
}

function resetTexts(state: TextsState): void {
    state.bodies.value = new Map();
    state.bodiesFailed.value = false;
    state.bodyFailures = 0;
    clearTimeout(state.bodyRetry);
}

/**
 * The messages that will be on screen: the window, plus whatever an open thread holds.
 *
 * Since ADR 0179 the window *is* what gets drawn — all of it, if not all at once ({@link RoomWindow.topDrawn}) —
 * so this no longer has to work out a tail. The only thing it adds is the panel, whose replies are
 * deliberately not in the transcript.
 */
function inSight(state: TextsState): Stored[] {
    const rows = state.win.messages.value;
    const parent = rows.find((entry) => entry.container.id === state.threadOf.value);
    if (!parent) {
        return transcriptRows(rows);
    }
    return [...transcriptRows(rows), parent, ...rows.filter((entry) => entry.info.threadId === parent.info.messageId)];
}

function bodyOf(state: TextsState, container: Container): string {
    // Said by the mirror, and final: an edit that took every word out leaves no text to draw, whatever
    // an earlier read of it found.
    if (!readMessage(container).hasText) {
        return "";
    }
    return state.bodies.value.get(container.id)?.text ?? "";
}

/**
 * A message as the row draws it: the mirror's words and stamp, or a correction saved from here that
 * the mirror has not caught up with yet (`pending-edits.ts`) — its words, and "edited" from the moment
 * it was saved rather than from when RocketChat's stamp is read back.
 *
 * The same object as before when nothing is pending, so a row with no correction on it is handed
 * exactly what it was and does not redraw for this.
 */
function shownInfo(state: TextsState, entry: { container: Container; info: MessageInfo }): MessageInfo {
    const intent = pendingEdit(entry.container.id, bodyOf(state, entry.container), entry.info.editedAt);
    return intent ? { ...entry.info, hasText: true, editedAt: entry.info.editedAt || intent.at } : entry.info;
}

function shownBody(state: TextsState, entry: { container: Container; info: MessageInfo }): string {
    const body = bodyOf(state, entry.container);
    return pendingEdit(entry.container.id, body, entry.info.editedAt)?.text ?? body;
}
