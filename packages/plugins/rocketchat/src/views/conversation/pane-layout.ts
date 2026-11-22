/**
 * How a conversation's pane is shared out: the thread panel's width against the transcript's, the
 * panel covering the transcript when there is no room for both, and how tall a message box may grow —
 * all of it read off the view's own measured size.
 *
 * A module of its own because none of it knows what is in the pane, only how big it is.
 */
import type { ContainerContext } from "@note/plugin-api";
import { dragSeparator } from "@note/ui/lib/separator-drag";
import { computed, ref, type ComputedRef, type Ref } from "vue";

/**
 * Neither column may be squeezed away: the panel keeps a readable measure, the transcript keeps more.
 *
 * Lower than they were, for the same reason `ChatView`'s split threshold is: a conversation is now
 * drawn beside a rail in panes half the width that used to be required, and a pair of floors summing
 * to 700 meant the panel could not be opened in one at all. What is left is the narrowest each column
 * can be and still be the thing it is — a reply that is more than a column of single words, and a
 * transcript that keeps a short message on one line.
 */
const MIN_THREAD = 260;
const MIN_TRANSCRIPT = 300;
/** How far one press of an arrow key on the panel's edge moves it. */
export const THREAD_STEP = 24;

/** What {@link usePaneLayout} hands the view. */
interface PaneLayout {
    threadDragging: Ref<boolean>;
    threadPx: ComputedRef<number>;
    panelCovers: ComputedRef<boolean>;
    composerCeiling: ComputedRef<Record<string, string>>;
    startThreadResize(event: PointerEvent): void;
    nudgeThread(by: number): void;
    /** Measures the view `element` now and whenever it changes size, until the view is disposed. */
    observeView(element: HTMLElement): void;
}

/** The pane's layout for one conversation view. Call during setup; `observeView` once it is mounted. */
export function usePaneLayout(ctx: ContainerContext): PaneLayout {
    /**
     * How wide the thread panel is — in the view, like the room rail's width, so that it is remembered
     * rather than reset every time a thread is opened.
     *
     * **Not keyed by room.** A reader who has decided threads should be wide has decided it about threads,
     * not about `#deployments`; keying this the way `threadOf` is keyed would make the width something
     * they had to set again in every room they opened one in.
     *
     * The default is wider than the 22rem it replaces: a reply is a conversation and not a footnote, and
     * at the old width a quoted line plus an avatar left about thirty characters of it on screen.
     */
    const threadWidth = ctx.view.ref("threadWidth", 448);
    const threadDragging = ref(false);
    /** The whole view's width, so the panel cannot be dragged over the transcript it belongs to. */
    const viewWidth = ref(0);

    /**
     * The thread panel's edge, which is also the handle that moves it — `ChatView`'s rail splitter, mirrored.
     *
     * Mirrored in the arithmetic as well as in the look: this panel is on the *right*, so a pointer moving
     * left makes it wider, which is why the delta is subtracted where the rail's is added.
     */
    function clampThread(px: number): number {
        const available = viewWidth.value || px + MIN_TRANSCRIPT;
        return Math.max(MIN_THREAD, Math.min(px, available - MIN_TRANSCRIPT));
    }

    /**
     * The width the panel is actually drawn at, which is not always the width the reader left it at.
     *
     * `threadWidth` is remembered across every room and every pane, so a panel widened on a monitor is
     * still 600px wide when the same view is a narrow column — and a `flexBasis` of 600 in a 400px view
     * is a panel with no transcript beside it. Clamping at render as well as on drag keeps the transcript
     * its minimum without forgetting the width: widen the view and the panel returns to where it was left.
     */
    const threadPx = computed(() => clampThread(threadWidth.value));

    /**
     * **Too narrow for two columns, the panel is the whole area.** Below both floors together the clamp
     * above could only squeeze one of them, and either way neither was readable — a phone drew the
     * transcript as a column of single words beside a thread in the other half. So the panel is drawn over
     * the transcript instead, the way the room is drawn over the rail in a pane too narrow to split
     * (`ChatView`), and its close and back arrow are the way back. Over rather than instead of: the
     * transcript underneath keeps its scroll position and its measurements for when the panel goes.
     */
    const panelCovers = computed(() => viewWidth.value > 0 && viewWidth.value < MIN_THREAD + MIN_TRANSCRIPT);

    function startThreadResize(event: PointerEvent): void {
        // The width on screen rather than the remembered one, so a clamped panel does not jump on the
        // first pixel of the drag.
        const startWidth = threadPx.value;
        dragSeparator(event, threadDragging, (dx) => {
            threadWidth.value = clampThread(startWidth - dx);
        });
    }

    /** The keyboard half of the same control: a separator nobody can reach with a key is not a control. */
    function nudgeThread(by: number): void {
        threadWidth.value = clampThread(threadPx.value + by);
    }

    const { viewHeight, composerCeiling } = useComposerCeiling();
    function observeView(element: HTMLElement): void {
        const measured = element.getBoundingClientRect();
        viewWidth.value = measured.width;
        viewHeight.value = measured.height;
        const observer = new ResizeObserver((entries) => {
            viewWidth.value = entries[0]?.contentRect.width ?? viewWidth.value;
            viewHeight.value = entries[0]?.contentRect.height ?? viewHeight.value;
        });
        observer.observe(element);
        ctx.onDispose(() => observer.disconnect());
    }

    return { threadDragging, threadPx, panelCovers, composerCeiling, startThreadResize, nudgeThread, observeView };
}

/**
 * How tall a message box may grow before it scrolls: **half this conversation**.
 *
 * The editor's default ceiling is 12rem, which suits a reply box under a mail and is a slot here — a
 * pasted log or a table in a chat message scrolled inside five lines with an empty transcript above
 * it. Half the view rather than of the window, for the reason `viewWidth` is the view's: a
 * conversation is as often half a screen as all of it. The composer's own padding and border (about a
 * rem and a half) come out of the half, so the whole box stops at the middle. Both composers inherit
 * it, the thread's included; until the view is measured the editor's default stands.
 */
function useComposerCeiling(): { viewHeight: Ref<number>; composerCeiling: ComputedRef<Record<string, string>> } {
    const viewHeight = ref(0);
    const composerCeiling = computed((): Record<string, string> =>
        viewHeight.value > 0 ? { "--note-composer-max": `calc(${Math.round(viewHeight.value / 2)}px - 1.5rem)` } : {}
    );
    return { viewHeight, composerCeiling };
}
