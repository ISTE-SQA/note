import { useLocalStorage, type RemovableRef } from "@vueuse/core";
import { ref, type Ref } from "vue";

/**
 * The shell chrome the side rail owns.
 *
 * Module state rather than props for the same reason `state/settings.ts` is: it has more than one
 * door. The sidebar is toggled by the logo, by Mod+B and by the divider beside it, and none of those
 * callers should have to reach into a component to say so.
 *
 * What lives here is deliberately only the state: the rail does not know how a sidebar is laid out —
 * `ShellView` reads these and decides what to render.
 */

/**
 * Whether the hierarchical sidebar is showing. Per browser, not per user: it tracks how wide
 * this window happens to be, which is a property of the machine and not of the account. Same storage
 * idiom as the theme in `ShellView.vue`.
 */
export const sidebarVisible: RemovableRef<boolean> = useLocalStorage("note.sidebar-visible", true);

/** Shows or hides the sidebar — the logo, Mod+B and the divider all call this. */
export function toggleSidebar(): void {
    sidebarVisible.value = !sidebarVisible.value;
}

/**
 * A container the sidebar has been asked to show, until the tree takes it (`auto-reveal.ts`). Held
 * rather than called, because a closed sidebar has no tree yet to call.
 */
export const revealRequest: Ref<string | undefined> = ref(undefined);

/** Shows `id` in the sidebar, unfolded, opening the sidebar if it is closed. */
export function revealInSidebar(id: string): void {
    sidebarVisible.value = true;
    revealRequest.value = id;
}

/**
 * How wide it is, in pixels — stored beside the flag above and for the same reason.
 *
 * `sidebarMinWidth` is where a container title stops being readable next to two levels of indent;
 * `sidebarMaxWidth` is where the sidebar stops being a sidebar. Between the two, the number is
 * whatever the person dragging it wants.
 */
export const sidebarWidth: RemovableRef<number> = useLocalStorage("note.sidebar-width", 256);

const sidebarMinWidth = 180;
export const sidebarMaxWidth = 560;

/**
 * Drag the edge below this and the sidebar closes instead of getting narrower — and, dragged back out
 * past it, opens again. It is deliberately below {@link sidebarMinWidth}: the gap between the two is
 * the bit of travel that says "keep going and I will close" before anything actually happens, which
 * is what makes the gesture feel like a threshold rather than a snap.
 */
export const sidebarCollapseAt = 120;

/**
 * Applies a dragged width, closing the sidebar rather than shrinking it past the threshold. The one
 * place that decides what a width *means*, so the pointer drag and the keyboard both behave alike.
 */
export function resizeSidebar(width: number): void {
    if (width < sidebarCollapseAt) {
        sidebarVisible.value = false;
        return;
    }
    sidebarVisible.value = true;
    sidebarWidth.value = Math.round(Math.min(Math.max(width, sidebarMinWidth), sidebarMaxWidth));
}

/**
 * The agent used to be the second thing in this file — a panel with a width, a collapse threshold and
 * a resize handle mirroring the sidebar's. It is a **tab** now, so all of that is the layout's
 * business and none of it is the shell's: what opening the agent means lives in `state/agent.ts`, and
 * how wide it is is however wide its pane is.
 */

/**
 * How wide the pane area is, in pixels — the window minus the rail and the sidebar, written by
 * `ShellView` as it is resized.
 *
 * It is here rather than measured where it is needed because the thing that needs it is not a
 * component: opening the agent asks whether the window can afford another column (`state/agent.ts`),
 * and that question is asked from a keyboard shortcut and a button alike, neither of which is holding
 * an element. Zero until the shell has laid out once, which reads as "no room" — the right answer
 * before anything is on screen.
 */
export const paneAreaWidth: Ref<number> = ref(0);

/* --- the sidebar's stacked sections --------------------------------------------------------------- */

/**
 * The sidebar is three trees stacked in one column: the **favourites**, the **files** and what other
 * people have **shared**. Each one collapses to its header and the two that do not fill the column
 * carry a height somebody dragged — VS Code's arrangement, and the one people already know.
 *
 * Per browser rather than per user, exactly like the sidebar's own width above it and for the same
 * reason: it tracks how tall this window happens to be, which is a property of the machine.
 *
 * **The files section has no stored height.** It is the one that takes whatever is left, so its size
 * is a consequence of the other two rather than a setting — and making all three sizeable would mean
 * three numbers that have to add up to a window nobody has measured yet.
 */
export const favouritesCollapsed: RemovableRef<boolean> = useLocalStorage("note.sidebar.favourites-collapsed", false);
export const filesCollapsed: RemovableRef<boolean> = useLocalStorage("note.sidebar.files-collapsed", false);
export const sharedCollapsed: RemovableRef<boolean> = useLocalStorage("note.sidebar.shared-collapsed", false);

export const favouritesHeight: RemovableRef<number> = useLocalStorage("note.sidebar.favourites-height", 120);
export const sharedHeight: RemovableRef<number> = useLocalStorage("note.sidebar.shared-height", 140);

/**
 * How short a section may be dragged, and how tall.
 *
 * The floor is two rows and the header: a section shorter than that cannot show that it has anything
 * in it, and collapsing is what "I do not want to see this" already means. The ceiling is a fraction
 * of the window rather than a constant, because the files section is the one that must not be
 * squeezed out — three sections that could each take the whole column would leave the tree with none.
 */
export const sectionMinHeight = 58;

/** Clamps a dragged sidebar section height between {@link sectionMinHeight} and 60% of the window. */
export function clampSectionHeight(height: number): number {
    const ceiling = Math.max(sectionMinHeight, Math.round((window.innerHeight || 800) * 0.6));
    return Math.round(Math.min(Math.max(height, sectionMinHeight), ceiling));
}
