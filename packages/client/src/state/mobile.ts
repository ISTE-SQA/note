import { flattenTabs, frontPaneOf, type FlatTab } from "@/lib/flat-tabs";
import { activeGroup, activeLayout, activateTab, focusPane } from "@/state/layout";
import type { LayoutNode, LayoutTab } from "@note/protocol";
import { computed, ref, type ComputedRef, type Ref } from "vue";

/**
 * The phone's shell: which screen is in front, and whether the bars are out of the way.
 *
 * Below the breakpoint the rail, the sidebar and the split panes are not drawn at all (`MobileShell`).
 * What replaces them is a set of full screens over one page, and this is the state they share. None of
 * it is persisted: where a phone was pointing is not worth restoring, and the layout underneath — the
 * thing that is — stays exactly the desktop's.
 */

export { compact } from "@/state/compact";

export type MobileScreen = "page" | "browse" | "search" | "tabs" | "workspace" | "workspaces" | "activity" | "view";

export const mobileScreen: Ref<MobileScreen> = ref("page");

/**
 * The screens that are a place of their own rather than a way to the tabs: the bar's four doors, and a
 * plugin's container-less view. Nothing on them is a tab yet, and the bar's middle is the way back to
 * the one in front (`MobileBar`).
 */
export const awayScreens: ReadonlySet<MobileScreen> = new Set(["browse", "search", "activity", "view"]);

/**
 * Which plugin view the `"view"` screen draws — `"<pluginId>:<viewId>"`, the agent's draft today.
 *
 * On the desktop a view with no container behind it is a tab (ADR 0052). On the phone it is a screen,
 * because a tab there is a whole page in a list of pages, and a question not yet asked is not worth
 * one: the conversation becomes a tab when it is sent (`state/plugin-views.ts`).
 */
export const screenView: Ref<string | undefined> = ref(undefined);

/**
 * How many plugin views have a sheet, a dialog or a menu open (`ContainerHost`). While any does, the
 * page or screen they are on is lifted over the header and the bar, so the sheet covers them as the
 * shell's own sheets do — a plugin's host is a stacking context of its own, and from inside it no
 * `z-index` can reach past the bar.
 */
export const pluginOverlays: Ref<number> = ref(0);

/** Bumped by the bar's Search pressed on its own screen: put the caret back in the box. */
export const searchAgain: Ref<number> = ref(0);

/** Shows a container-less plugin view (`"<pluginId>:<viewId>"`) as the phone's `"view"` screen. */
export function showView(kind: string): void {
    screenView.value = kind;
    showScreen("view");
}

/** Brings a phone screen to the front, and the bars back with it. */
export function showScreen(screen: MobileScreen): void {
    mobileScreen.value = screen;
    barsHidden.value = false;
}

/**
 * The same button twice closes what it opened. Only the bar's middle still works this way — the
 * workspace screen is a look at the tabs, and the page is where it goes back to. The other places in
 * the bar stay put when pressed again (`MobileBar`).
 */
export function toggleScreen(screen: MobileScreen): void {
    showScreen(mobileScreen.value === screen ? "page" : screen);
}

/**
 * Whether scrolling down the page has put the header and the bottom bar away. Only the page hides them:
 * every other screen is a list the bars belong to.
 */
export const barsHidden: Ref<boolean> = ref(false);

export type { FlatTab };

/**
 * Every tab of the active workspace as one list, in the order the layout holds them: pane by pane, left
 * to right and top to bottom, each pane's tabs in strip order.
 *
 * The phone never shows a split and never makes one, so which pane a tab is in is not something it
 * has a way to say — and grouping by pane would stop meaning anything the moment a layout had more
 * than two. The arrangement is left alone underneath, so the desktop gets it back untouched.
 */
export const flatTabs: ComputedRef<FlatTab[]> = computed(() =>
    activeLayout.value ? flattenTabs(activeLayout.value) : []
);

/** The pane whose active tab is the page — see `frontPaneOf`. */
export const frontPane: ComputedRef<LayoutNode | undefined> = computed(() =>
    activeLayout.value ? frontPaneOf(activeLayout.value) : undefined
);

/** The tab the page is showing. */
export const frontTab: ComputedRef<LayoutTab | undefined> = computed(() => {
    const pane = frontPane.value;
    return pane?.tabs.find((tab) => tab.id === pane.activeTabId) ?? pane?.tabs[0];
});

/** Brings a tab to the front — its pane focused, itself active — and shows the page. */
export function showTab(entry: FlatTab): void {
    focusPane(entry.paneId);
    activateTab(entry.paneId, entry.tab.id);
    showScreen("page");
}

/** The tab after (`1`) or before (`-1`) the one in front, for the header's sideways swipe. */
export function stepTab(direction: 1 | -1): void {
    const list = flatTabs.value;
    const index = list.findIndex((entry) => entry.tab.id === frontTab.value?.id);
    const next = list[index + direction];
    if (index >= 0 && next) {
        focusPane(next.paneId);
        activateTab(next.paneId, next.tab.id);
    }
}

/** Whether a workspace is behind the page at all: after `+`, there is not, until something opens. */
export const hasWorkspace: ComputedRef<boolean> = computed(() => activeGroup.value !== undefined);
