import { useLocalStorage, type RemovableRef } from "@vueuse/core";
import { ref, type Ref } from "vue";
import { toast } from "vue-sonner";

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

/** Whether the agent pane has been asked for. Milestone 6 is what finally renders something for it. */
export const agentPanelRequested: Ref<boolean> = ref(false);

/**
 * Bumped by every request, including the ones made while the panel is already open.
 *
 * The flag alone cannot express "the user asked again" — a watcher on a boolean that is already `true`
 * never fires — and asking again is exactly what double-tapping Shift a second time means: focus the
 * agent, do not toggle it off.
 */
export const agentRequests: Ref<number> = ref(0);

export function requestAgentPanel(): void {
    agentPanelRequested.value = true;
    agentRequests.value += 1;
    // Said here rather than on the rail's button, because the button is not the only door: §6.1 gives
    // the agent a global double-tap-Shift shortcut too, and both have to behave identically. Milestone
    // 6 builds the panel; until then the honest answer is a sentence, not an empty pane pretending to
    // be a chat. The fixed id keeps a second press from stacking a second copy.
    toast("The agent is not here yet", {
        id: "agent-milestone",
        description: "It arrives with its own milestone, in a split pane beside your tabs."
    });
}

export function closeAgentPanel(): void {
    agentPanelRequested.value = false;
}
