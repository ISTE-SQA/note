/**
 * Taking the reader to one message: the quote they clicked, or the search hit they came from — drawn,
 * scrolled to the middle of whichever scroller it is in, and lit for a moment so the eye finds it.
 *
 * A module of its own because it is the one way into the transcript that does not start at an end:
 * it loads the window around the message, opens its thread when it is a reply, and gives up the pin.
 */
import { traceOpen } from "@note/plugin-api";
import { restartAnimations, revealIn, settles } from "@note/ui/lib/reveal";
import { nextTick, onBeforeUnmount, ref, type Ref } from "vue";
import type { Stored } from "../../lib/window";
import type { RoomWindow } from "./model";
import type { ReaderScroll } from "./reader-scroll";

/** What a jump works with: the window, the view it scrolls, and the parts that draw the target. */
interface JumpParts {
    win: RoomWindow;
    /** The view's root element, which holds both the transcript and the thread panel. */
    view: Readonly<Ref<HTMLElement | null>>;
    threadOf: Ref<string | undefined>;
    panel: Ref<"threads" | "discussions" | undefined>;
    loadBodies(rows: Stored[]): Promise<void>;
    loadAround(containerId: string): Promise<Stored | undefined>;
    drawDownTo(containerId: string): Promise<void>;
    scroll: ReaderScroll;
}

/** {@link JumpParts}, and the light on the message last landed on. */
interface JumpState extends JumpParts {
    /** The message a jump has just landed on, lit for a moment so the eye can find it. */
    landedOn: Ref<string>;
    landingLight: ReturnType<typeof setTimeout> | undefined;
}

/** What {@link useMessageJumps} hands the view. */
interface MessageJumps {
    landedOn: Ref<string>;
    jumpTo(containerId: string): Promise<void>;
    revealMessage(containerId: string): Promise<boolean>;
}

/** Jumps within the view `parts.view` describes. Call during setup: the light's timer is cleared on unmount. */
export function useMessageJumps(parts: JumpParts): MessageJumps {
    const state: JumpState = { ...parts, landedOn: ref(""), landingLight: undefined };
    onBeforeUnmount(() => clearTimeout(state.landingLight));
    return {
        landedOn: state.landedOn,
        jumpTo: (containerId) => jumpTo(state, containerId),
        revealMessage: (containerId) => revealMessage(state, containerId)
    };
}

/** The row for a message, wherever it is drawn — the transcript, or the thread panel beside it. */
function rowFor(state: JumpState, containerId: string): HTMLElement | undefined {
    return (
        state.view.value?.querySelector<HTMLElement>(`[data-container-id="${CSS.escape(containerId)}"]`) ?? undefined
    );
}

/**
 * The scroller a row is actually in.
 *
 * Asked of the row rather than decided in advance, because there are two of them: the transcript and
 * the thread panel are separate `ScrollArea`s, and a threaded reply is only ever in the second. The
 * alternative is for every caller to work out which case it is in, and the caller that got that wrong
 * is the reason threads did not open from a search at all.
 */
function scrollerFor(row: HTMLElement): HTMLElement | undefined {
    return row.closest<HTMLElement>("[data-slot=scroll-area-viewport]") ?? undefined;
}

/**
 * Lighting the message somebody was sent to — **re-lighting it, if it is already lit**.
 *
 * The mark is a CSS animation on an attribute this component binds, so writing the same id again
 * changes nothing in the DOM and nothing animates: clicking the same quote, or the same search
 * result, twice in a row looked like the second click had been swallowed. `restartAnimations` rewinds
 * it instead, mid-fade and as often as anybody cares to click.
 *
 * The timer is reset at the same time, so the second mark lasts as long as the first did rather than
 * inheriting what was left of it.
 */
async function land(state: JumpState, containerId: string): Promise<void> {
    state.landedOn.value = containerId;
    clearTimeout(state.landingLight);
    // The row may not carry the attribute yet — this is the first landing on it — so the binding has
    // to be flushed before there is an animation to rewind.
    await nextTick();
    const row = rowFor(state, containerId);
    if (row) {
        restartAnimations(row);
    }
    state.landingLight = setTimeout(() => {
        state.landedOn.value = "";
    }, 1600);
}

/**
 * Going to the message a quote quotes — what clicking the quote card does (`MessageBody`).
 *
 * A scroll rather than a tab, whenever the message is one of the rows already on the reel, because a
 * quote of something said in this room a minute ago is a pointer *within the conversation* and
 * opening it elsewhere loses the thing the reader was doing. The row is found in the DOM rather than
 * in `transcript`, which is the same question asked of the thing that actually has a position, and it
 * answers "and is it drawn right now" at the same time — a message paged out of the top is in neither.
 *
 * When it is not there, the shell's one door: the message opens as its own tab, which is what a link
 * to something out of reach has always done here.
 */
async function jumpTo(state: JumpState, containerId: string): Promise<void> {
    await state.drawDownTo(containerId);
    const row = rowFor(state, containerId);
    const viewport = row ? scrollerFor(row) : undefined;
    if (!row || !viewport) {
        // `exact` (ADR 0028): the message is not among the rows this room has loaded, and handing it
        // back to the client that captures it would ask the same view the same question again.
        state.win.ctx.ui.open(containerId, { exact: true });
        return;
    }
    // Lit before the scroll rather than after it. `revealIn` keeps correcting for as long as the rows
    // above are still growing, and a reader who has to wait for that to finish before anything is
    // marked is a reader watching an unmarked screenful slide past.
    void land(state, containerId);
    /**
     * Centred, not merely "into view": a quoted message scrolled to the very bottom edge of the pane
     * arrives with nothing above it and reads as the end of the room rather than as an answer.
     *
     * And through `revealIn`, which moves this one viewport and nothing else. `scrollIntoView` walks
     * every scroller between the row and the document — out of the shadow root and into the shell's
     * panes — so jumping to a quote used to move the page under the tab strip as well.
     */
    await revealIn(viewport, () => rowFor(state, containerId));
}

/** How long a reveal waits for the room's own first read before looking around the message anyway. */
const ROOM_READ_WITHIN_MS = 45_000;

/**
 * Showing a message somebody found somewhere else (ADR 0059, ADR 0028).
 *
 * **Two requests, however far back it is** (ADR 0179). The window is loaded *around* the message —
 * the page before it and the page after it, by keyset — and that is the whole operation. What it
 * replaced widened the transcript to include everything between the newest message and the target and
 * then waited for all of it to arrive: on the room that reported this, a hit 5,881 messages back
 * meant reading and mounting all 5,881, and what the reader saw was six seconds of nothing followed
 * by the message opening in a tab instead.
 *
 * Three things still stand between a hit and the reader seeing it:
 *
 * - **the room may not be loaded yet.** A reveal arrives with the view, not after it, so the first
 *   step is to wait for the transcript rather than to conclude the message is not there;
 * - **it may be outside the window**, which is now the ordinary case rather than the deep one, and is
 *   what loading around it is for;
 * - **it may be a thread reply**, which is deliberately not in the channel at all — it lives in the
 *   panel beside it, and the panel has to be opened on the right parent first.
 *
 * `false` when none of that finds it — a message the mirror has never fetched, most often. The shell
 * then opens it in a tab, which is what a link to something out of reach has always done here.
 */
async function revealMessage(state: JumpState, containerId: string): Promise<boolean> {
    const { messages, loading } = state.win;
    // The room's own read has to have happened; the message itself need not be in the window. Waited
    // for, not raced: after the old six seconds `loadAround` ran beside a slow first read, which then
    // finished and put the newest page over the window around the message, so the message was never
    // drawn (2026-11-27). A read that fails ends `loading` too, so this bound is only a slow network's.
    await settles(() => (loading.value ? undefined : true), ROOM_READ_WITHIN_MS);
    traceOpen("rc: room loaded", messages.value.length);
    let entry = messages.value.find((row) => row.container.id === containerId);
    if (!entry) {
        // Not in the newest page — older than it, or newer than the copy that answered for it.
        entry = await state.loadAround(containerId);
        traceOpen("rc: loaded around the message", entry ? "found" : "missing");
    }
    if (!entry) {
        traceOpen("rc: message not found", undefined, "failed");
        return false;
    }

    if (entry.info.threadId) {
        /**
         * **A reply's thread is opened by its parent's container id, not by the id in `threadId`.**
         *
         * `threadId` is RocketChat's — the *message* id of the message that started the thread — and
         * `threadOf` holds a **container** id, because that is what `openThread` writes and what
         * `threadParent` looks rows up by. Writing one into the other left `threadParent` undefined,
         * so the panel never opened, so the reply was never drawn, so every search hit on a threaded
         * message fell through to opening it in a tab: one line of chat with no thread around it,
         * which is the exact failure the capture rule exists to prevent (ADR 0028).
         */
        const parent = messages.value.find((row) => row.info.messageId === entry.info.threadId);
        if (!parent) {
            // The reply is mirrored but the message it answers is not — a window that does not reach
            // it. There is no thread to open, and the shell's tab is the honest answer.
            return false;
        }
        state.threadOf.value = parent.container.id;
        state.panel.value = "threads";
        // The panel's rows, like the transcript's, draw nothing until their text is in hand.
        await state.loadBodies(messages.value.filter((row) => row.info.threadId === parent.info.messageId));
    }

    /**
     * **Give up the pin before scrolling anywhere.**
     *
     * A room opens pinned to its newest message, and `stickToBottom` puts it back there on every
     * event that might have moved it — a picture finishing loading, a page of history arriving. So a
     * jump that only scrolled was undone a moment later by whichever of those fired next, and the
     * reader watched the transcript slide back to the bottom having been shown nothing.
     *
     * Dropping the pin is what a reader scrolling away from the end does, and arriving somewhere
     * further up on purpose is the same intent. (`jumpTo` above has the same hazard and gets away
     * with it because a quote is followed on a room that has already settled.)
     */
    state.scroll.pinned.value = false;

    await state.drawDownTo(containerId);
    await nextTick();
    const row = await settles(() => rowFor(state, containerId));
    const viewport = row ? scrollerFor(row) : undefined;
    if (!row || !viewport) {
        traceOpen("rc: row never drawn", undefined, "failed");
        return false;
    }
    traceOpen("rc: message drawn", undefined, "shown");
    void land(state, containerId);
    /**
     * Centred rather than merely in view: a hit at the very bottom edge arrives with nothing above it
     * and reads as the end of the room rather than as an answer. Same reasoning as `jumpTo`.
     *
     * This used to scroll once and re-assert on the next frame, which covered a face loading and
     * nothing slower than that. A room is full of things that arrive later and change height — the
     * pictures in it, and every embedded container somebody has dropped into a message — and each one
     * above the target pushes it further down after the scroll has happened. Jumping years back, where
     * a whole screen of them mount at once, reliably landed nowhere near the message. `revealIn` holds
     * the target in the middle until it stops moving, and gives up the moment the reader scrolls.
     */
    await revealIn(viewport, () => rowFor(state, containerId));
    return true;
}
