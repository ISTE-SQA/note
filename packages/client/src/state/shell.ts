import { useLocalStorage, type RemovableRef } from "@vueuse/core";
import { ref, type Ref } from "vue";

/**
 * The two pieces of shell chrome the side rail owns (Note.md §6.1).
 *
 * Module state rather than props for the same reason `state/settings.ts` is: both have more than one
 * door. The sidebar is toggled by the logo today and by a keybinding tomorrow; the agent panel is
 * asked for by the rail's button *and* by the double-tap-Shift shortcut the keybinding layer captures
 * globally. Neither caller should have to reach into a component to say so.
 *
 * What lives here is deliberately only the state. The rail does not know how a sidebar is laid out and
 * has never seen the agent — `ShellView` reads these and decides what to render.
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

/** Whether the agent panel (§6.1, §8.1) is showing, and how wide it is. Stored like the sidebar's. */
export const agentPanelRequested: RemovableRef<boolean> = useLocalStorage("note.agent-open", false);
export const agentPanelWidth: RemovableRef<number> = useLocalStorage("note.agent-width", 420);

export const agentMinWidth = 320;
export const agentMaxWidth = 900;
/** Dragged narrower than this, the panel closes rather than becoming a column of single words. */
export const agentCollapseAt = 260;

/**
 * Bumped by every request, including the ones made while the panel is already open.
 *
 * The flag alone cannot express "the user asked again" — a watcher on a boolean that is already `true`
 * never fires — and asking again is exactly what double-tapping Shift a second time means: focus the
 * agent's composer, do not toggle it off.
 */
export const agentRequests: Ref<number> = ref(0);

export function requestAgentPanel(): void {
    agentPanelRequested.value = true;
    agentRequests.value += 1;
}

export function closeAgentPanel(): void {
    agentPanelRequested.value = false;
}

export function toggleAgentPanel(): void {
    if (agentPanelRequested.value) {
        closeAgentPanel();
    } else {
        requestAgentPanel();
    }
}

/** The mirror of {@link resizeSidebar}, for the panel on the other side of the window. */
export function resizeAgentPanel(width: number): void {
    if (width < agentCollapseAt) {
        agentPanelRequested.value = false;
        return;
    }
    agentPanelRequested.value = true;
    agentPanelWidth.value = Math.round(Math.min(Math.max(width, agentMinWidth), agentMaxWidth));
}
