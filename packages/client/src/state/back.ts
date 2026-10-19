import { extend, moveBetween, type Move, type Place } from "@/lib/back-trail";
import { frontPaneOf } from "@/lib/flat-tabs";
import * as tree from "@/lib/layout-tree";
import { logger } from "@/lib/logger";
import { compact } from "@/state/compact";
import {
    activateTab,
    activateViewGroup,
    activeGroupId,
    activeLayout,
    closeTab,
    focusPane,
    goBack,
    openInLayout,
    viewGroups
} from "@/state/layout";
import { mobileScreen, showScreen } from "@/state/mobile";
import { centreOpen } from "@/state/notifications";
import type { Layout } from "@note/protocol";
import { computed, nextTick, watch } from "vue";

/**
 * **The phone's back gesture** (ADR 0210). Android asks the shell first (`note.onBack`), and only
 * when this answers "nothing to go back from" does the app go to the background.
 *
 * Back undoes the newest of, in order:
 *
 * 1. something drawn over the page — a dialog, a menu, a sheet: closed, as Escape closes it;
 * 2. the notification centre, or a screen of the phone's shell — the tabs, the tree: back to the page;
 * 3. a step inside the view in front (`backStep`, the one-column mail or chat): taken back;
 * 4. a move between tabs ({@link Move}): an opened tab closed, a switch switched back.
 *
 * The trail of moves is recorded wherever the shell runs, because it costs one watcher, but only the
 * Android app has a back button that reaches it. The desktop keeps no tab history (ADR 0028).
 */

let trail: Move[] = [];
let restoring = false;
let watching = false;

const place = computed<Place>(() => {
    const layout = activeLayout.value;
    // The tab in front as the phone draws it; the focused pane's wherever panes are drawn.
    const pane = layout ? (compact.value ? frontPaneOf(layout) : tree.activePane(layout)) : undefined;
    const tab = pane?.tabs.find((candidate) => candidate.id === pane.activeTabId) ?? pane?.tabs[0];
    return {
        groupId: activeGroupId.value ?? undefined,
        tabId: tab?.id,
        containerId: tab?.containerId ?? undefined,
        tabIds: layout ? tree.leaves(layout).flatMap((leaf) => leaf.tabs.map((candidate) => candidate.id)) : []
    };
});

/** Starts recording moves. Idempotent; the shell calls it once it is up. */
export function trackMoves(): void {
    if (watching) {
        return;
    }
    watching = true;
    watch(place, (now, before) => {
        if (restoring) {
            return;
        }
        const move = moveBetween(before, now);
        if (move) {
            trail = extend(trail, move);
        }
    });
}

/** For tests: forgets every move. */
export function resetMoves(): void {
    trail = [];
}

function layoutOf(groupId: string | undefined): Layout | undefined {
    return viewGroups.value.find((group) => group.id === groupId && group.open)?.layout;
}

/**
 * Anything drawn over the page that Escape would close: every reka layer carries
 * `data-dismissable-layer`. A plugin's own sheets and menus are drawn in its shadow root (ADR 0004),
 * and a plugin embedded in another in a second one, so the search goes down through open roots. One
 * walk of the page per press of back, which is cheap next to what a press does.
 */
function openLayer(root: Document | ShadowRoot = document): boolean {
    if (root.querySelector("[data-dismissable-layer]")) {
        return true;
    }
    for (const element of root.querySelectorAll("*")) {
        if (element.shadowRoot && openLayer(element.shadowRoot)) {
            return true;
        }
    }
    return false;
}

/**
 * Cancelable like a real key's, because a layer that wants back for itself says so by cancelling it:
 * reka closes a layer on Escape unless `defaultPrevented`, and Settings on a phone cancels it to go
 * from a section to the list. On an event made without `cancelable`, `preventDefault()` does nothing,
 * so back closed the whole of Settings from a section (reported again 2026-10-19).
 */
function pressEscape(): void {
    const target = (document.activeElement as HTMLElement | null) ?? document.body;
    target.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true, composed: true })
    );
}

/** Whether a move can still be undone: what it left, or what it opened, is still there. */
function undoable(move: Move): boolean {
    if (move.kind === "replaced") {
        const layout = layoutOf(move.to.groupId);
        return !!(layout && move.to.tabId && move.from.containerId && tree.findTab(layout, move.to.tabId));
    }
    const back = layoutOf(move.from.groupId);
    if (back && move.from.tabId && tree.findTab(back, move.from.tabId)) {
        return true;
    }
    const ahead = layoutOf(move.to.groupId);
    return move.kind === "opened" && !!(ahead && move.to.tabId && tree.findTab(ahead, move.to.tabId));
}

async function undo(move: Move): Promise<void> {
    if (move.kind === "replaced") {
        if (activeGroupId.value !== move.to.groupId) {
            await activateViewGroup(move.to.groupId!);
        }
        openInLayout(move.from.containerId!, { replace: move.to.tabId! });
        return;
    }
    if (move.kind === "opened" && move.to.tabId && activeGroupId.value === move.to.groupId) {
        const opened = activeLayout.value ? tree.findTab(activeLayout.value, move.to.tabId) : undefined;
        if (opened) {
            closeTab(opened.pane.id, opened.tab.id);
        }
    }
    const back = layoutOf(move.from.groupId);
    const target = back && move.from.tabId ? tree.findTab(back, move.from.tabId) : undefined;
    if (!target) {
        return;
    }
    if (activeGroupId.value !== move.from.groupId) {
        await activateViewGroup(move.from.groupId!);
    }
    if (activeGroupId.value === move.from.groupId) {
        focusPane(target.pane.id);
        activateTab(target.pane.id, target.tab.id);
    }
}

async function undoing(move: Move): Promise<void> {
    restoring = true;
    try {
        await undo(move);
        // The watcher runs in the flush after the change; it has to see `restoring` to stay quiet.
        await nextTick();
    } catch (error) {
        logger.warn("Back could not undo the last move", error);
    } finally {
        restoring = false;
    }
}

/**
 * Hands the Android app's back button to {@link pressBack} and starts recording moves; returns the
 * way to stop. Nothing is subscribed in a browser or in the desktop app, which have no `onBack`.
 */
export function watchBackButton(): () => void {
    const bridge = (globalThis as { note?: { onBack?: (listener: () => boolean) => () => void } }).note;
    if (typeof bridge?.onBack !== "function") {
        return () => {};
    }
    trackMoves();
    return bridge.onBack(pressBack);
}

/**
 * One press of back. Returns whether the shell took it; `false` is the app's cue to go to the
 * background, as Android's own back does from an app's first screen.
 */
export function pressBack(): boolean {
    if (openLayer()) {
        pressEscape();
        return true;
    }
    if (centreOpen.value) {
        centreOpen.value = false;
        return true;
    }
    if (mobileScreen.value !== "page") {
        showScreen(mobileScreen.value === "workspaces" ? "workspace" : "page");
        return true;
    }
    if (goBack(place.value.tabId)) {
        return true;
    }
    while (trail.length > 0) {
        const move = trail.at(-1)!;
        trail = trail.slice(0, -1);
        if (undoable(move)) {
            void undoing(move);
            return true;
        }
    }
    return false;
}
