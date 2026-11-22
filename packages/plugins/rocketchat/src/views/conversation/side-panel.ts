/**
 * The side panel beside the transcript: which of its two lists is up, which thread is open in it, and
 * the buttons that move between them.
 *
 * A module of its own because it is view state and nothing else — kept in the view (`ctx.view`), keyed
 * by room, and read by the strip's buttons, by the panel, and by the jumps that open a thread.
 */
import type { ContainerContext } from "@note/plugin-api";
import { computed, type ComputedRef, type Ref, type ShallowRef } from "vue";
import type { Stored } from "../../lib/window";

/** What {@link useSidePanel} hands the view. */
interface SidePanel {
    threadOf: Ref<string | undefined>;
    panel: Ref<"threads" | "discussions" | undefined>;
    threadFilter: Ref<string>;
    discussionFilter: Ref<string>;
    /** The message whose thread is open, while it is in the window. */
    threadParent: ComputedRef<Stored | undefined>;
    panelShowing: ComputedRef<boolean>;
    showing: ComputedRef<"threads" | "discussions">;
    togglePanel(which: "threads" | "discussions"): void;
    backToList(): void;
    closePanel(): void;
}

/**
 * The panel's state for the room `room` (the key its view state is kept under), over the window
 * `messages` a thread's parent is looked up in. Call during setup.
 */
export function useSidePanel(ctx: ContainerContext, room: string, messages: ShallowRef<Stored[]>): SidePanel {
    /** Which message's thread is open beside the transcript. View state: it survives a pane being split. */
    const threadOf = ctx.view.ref<string | undefined>(`thread:${room}`, undefined);

    /**
     * Which side panel is up, if either — a **different question** from which thread is open in it.
     *
     * **Threads and discussions are two panels.** They share the column, the width and the edge, and
     * nothing else: a thread hangs off a message and is read beside the transcript it belongs to, a
     * discussion *is* a room and clicking one leaves this conversation. Two buttons, two lists, two
     * search boxes; the only thing they have in common is where they are drawn.
     *
     * The threads panel has a second page — one thread — reached by clicking a row or straight from a
     * message's reply count, and left again by the arrow in the corner. That is why this and `threadOf`
     * are separate: the arrow needs somewhere to go back **to**, so closing the thread has to leave the
     * panel standing while closing the panel takes the thread with it.
     *
     * Keyed by room like `threadOf`, and for the same reason: a panel opened in `#deployments` says
     * nothing about whether one should be open in the direct message you click next.
     */
    const panel = ctx.view.ref<"threads" | "discussions" | undefined>(`panel:${room}`, undefined);

    /** A search box each, because they are two lists and a term typed into one means nothing to the other. */
    const threadFilter = ctx.view.ref(`threadFilter:${room}`, "");
    const discussionFilter = ctx.view.ref(`discussionFilter:${room}`, "");

    const threadParent = computed(() => messages.value.find((entry) => entry.container.id === threadOf.value));

    /** The panel is up when one has been opened, or when a thread has been opened straight from a message. */
    const panelShowing = computed(() => panel.value !== undefined || Boolean(threadParent.value));

    /** Which of the two is showing — a thread being the second page of the threads one. */
    const showing = computed<"threads" | "discussions">(() =>
        threadParent.value ? "threads" : (panel.value ?? "threads")
    );

    /**
     * The buttons in the strip: pressing the one that is open closes it, and pressing the other swaps.
     *
     * Swapping rather than stacking, because there is one column: two panels open at once would be two
     * panels each half the width of a readable one, in a pane that is often half a screen already.
     */
    function togglePanel(which: "threads" | "discussions"): void {
        if (panelShowing.value && showing.value === which) {
            closePanel();
            return;
        }
        threadOf.value = undefined;
        panel.value = which;
    }

    /** The arrow in the corner: out of the thread, back to the list it was found in. */
    function backToList(): void {
        panel.value = "threads";
        threadOf.value = undefined;
    }

    /** The cross: the whole panel, thread and all. */
    function closePanel(): void {
        threadOf.value = undefined;
        panel.value = undefined;
    }

    const parts = { threadOf, panel, threadFilter, discussionFilter, threadParent, panelShowing, showing };
    return { ...parts, togglePanel, backToList, closePanel };
}
