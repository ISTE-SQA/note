import { useLocalStorage, type RemovableRef } from "@vueuse/core";
import { ref, type Ref } from "vue";

/**
 * The shell chrome the side rail owns (Note.md §6.1).
 *
 * Module state rather than props for the same reason `state/settings.ts` is: it has more than one
 * door. The sidebar is toggled by the logo, by Mod+B and by the divider beside it, and none of those
 * callers should have to reach into a component to say so.
 *
 * What lives here is deliberately only the state: the rail does not know how a sidebar is laid out —
 * `ShellView` reads these and decides what to render.
 */

/**
 * Whether the hierarchical sidebar (§6.2) is showing. Per browser, not per user: it tracks how wide
 * this window happens to be, which is a property of the machine and not of the account. Same storage
 * idiom as the theme in `ShellView.vue`.
 */
export const sidebarVisible: RemovableRef<boolean> = useLocalStorage("note.sidebar-visible", true);

export function toggleSidebar(): void {
    sidebarVisible.value = !sidebarVisible.value;
}

/**
 * How wide it is, in pixels — stored beside the flag above and for the same reason.
 *
 * `sidebarMinWidth` is where a container title stops being readable next to two levels of indent;
 * `sidebarMaxWidth` is where the sidebar stops being a sidebar. Between the two, the number is
 * whatever the person dragging it wants.
 */
export const sidebarWidth: RemovableRef<number> = useLocalStorage("note.sidebar-width", 256);

export const sidebarMinWidth = 180;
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
 * a resize handle mirroring the sidebar's. It is a **tab** now (§8.1), so all of that is the layout's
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
