import { compact } from "@/state/compact";
import {
    activateTab,
    ensureViewGroupsLoaded,
    openBlankTab,
    openBlankTabAside,
    openInLayout,
    setTabContainer,
    tabOfKind
} from "@/state/layout";
import { mobileScreen, screenView, showScreen, showView } from "@/state/mobile";
import { paneAreaWidth } from "@/state/shell";
import { activeLayout } from "@/state/layout";
import { rootColumns, tabCount } from "@/lib/layout-tree";
import type { PluginView, PluginViewApi, PluginViewTab } from "@note/plugin-api";
import { computed, type Component, type Ref } from "vue";

/**
 * Tabs that hold a **plugin's own view** rather than a container (ADR 0052).
 *
 * A container view answers "draw this thing"; this answers "draw the thing that does not exist yet".
 * The agent is the case that needed it — the tab is opened, the first message creates the
 * conversation — and it is stored in the layout as the tab's `kind`, so it survives a reload and can
 * be moved, split and closed like any other tab.
 *
 * The kind is `"<pluginId>:<viewId>"` — `dev.note.chat:chat` for the agent's tab.
 */

const views = new Map<string, PluginView>();

/** Registered when a plugin loads, dropped when it unloads — `state/plugins.ts` owns the lifecycle. */
export function registerPluginViews(pluginId: string, provided: Record<string, PluginView> | undefined): void {
    for (const [viewId, view] of Object.entries(provided ?? {})) {
        views.set(tabKind(pluginId, viewId), view);
    }
}

/**
 * Drops every view a plugin registered, when it unloads. Tabs of those kinds stay in the layout and draw
 * the start page until it loads again (see {@link pluginViewFor}).
 */
export function releasePluginViewsOf(pluginId: string): void {
    for (const key of [...views.keys()]) {
        if (key.startsWith(`${pluginId}:`)) {
            views.delete(key);
        }
    }
}

/**
 * The component for a tab's kind, or `undefined` — which is what a tab whose plugin is not loaded
 * (yet, or at all) gets, and it draws the shell's start page rather than an error. A tab is a place;
 * a missing bundle should not turn one into a stack trace.
 */
export function pluginViewFor(kind: string): Component | undefined {
    return views.get(kind)?.component;
}

/**
 * What the tab strip calls a tab holding this view, and what it draws on it.
 *
 * `undefined` while the plugin has not loaded — the tab says "New tab" until its bundle arrives,
 * which is a second at worst and honest in the meantime.
 */
export function pluginViewLabel(kind: string): { title: string; icon?: string } | undefined {
    const view = views.get(kind);
    return view ? { title: view.title, ...(view.icon && { icon: view.icon }) } : undefined;
}

/**
 * Whether the view in a tab of this kind wants the middle of the pane for a dropped container.
 *
 * Asked by `EditorPane` before it decides what its own body is for. `false` for an unknown kind,
 * which is the safe way round: the pane keeps the body and a drop opens a tab, which is what
 * everything did before plugin views existed.
 */
export function pluginViewAcceptsEmbeds(kind: string): boolean {
    return views.get(kind)?.acceptsEmbeds === true;
}

function tabKind(pluginId: string, viewId: string): string {
    return `${pluginId}:${viewId}`;
}

/** What the phone's view screen calls the tab it is standing in for, which is in no layout. */
export function screenTabId(kind: string): string {
    return `screen:${kind}`;
}

/** Whether the phone's view screen is in front, drawing this view. */
function onScreen(kind: string): boolean {
    return compact.value && mobileScreen.value === "view" && screenView.value === kind;
}

/**
 * How wide a column a plugin's view gets when it asks for one, and whether it fits at all.
 *
 * The numbers are the agent's, and they are the shell's business rather than a plugin's because only
 * the shell knows how wide the panes are: {@link columnMin} is where a composer stops being a place to
 * write a paragraph, and {@link paneMinWidth} is what the panes already open have to keep for a split
 * to be an improvement rather than a squeeze. A window that cannot afford both gets a tab in the pane
 * that is already there, which is worse than a column and much better than two unusable ones.
 */
const columnShare = 0.32;
const columnMin = 380;
const columnMax = 560;
const paneMinWidth = 420;

function columnFraction(): number | undefined {
    const layout = activeLayout.value;
    const width = paneAreaWidth.value;
    if (!layout || width === 0 || tabCount(layout) === 0) {
        // Nothing is open yet, so there is nothing to open *beside*: the pane that is there is
        // showing the start page, and halving it would leave a blank page next to the conversation.
        return undefined;
    }
    const column = Math.min(columnMax, Math.max(columnMin, width * columnShare));
    return width - column >= rootColumns(layout) * paneMinWidth ? column / width : undefined;
}

/**
 * The tab holding a view of this kind, as `tab()` answers it: the phone's view screen while that is
 * drawing it, the layout's tab of the kind otherwise, `undefined` when there is neither.
 */
function viewTab(kind: string): Ref<PluginViewTab | undefined> {
    const found = tabOfKind(kind);
    return computed(() => {
        if (onScreen(kind)) {
            return { tabId: screenTabId(kind), containerId: null, visible: true };
        }
        const open = found.value;
        return open ? { tabId: open.tabId, containerId: open.containerId, visible: open.visible } : undefined;
    });
}

/**
 * Opens a blank tab of this kind on the desktop: a column of its own when one is asked for and fits,
 * a tab in the pane that is there otherwise. Resolves the new tab's id, `undefined` when none opened.
 */
function openViewTab(kind: string, placement: "tab" | "column" | undefined): Promise<string | undefined> {
    const share = placement === "column" ? columnFraction() : undefined;
    return share === undefined ? openBlankTab(kind) : openBlankTabAside(kind, { share });
}

/** `setContainer` on the phone: `null` puts the view's screen up, a container opens as a page. */
function setContainerOnPhone(kind: string, containerId: string | null): void {
    if (containerId === null) {
        showView(kind);
    } else {
        openInLayout(containerId);
        showScreen("page");
    }
}

/**
 * The API a plugin's views are opened through.
 *
 * **On the phone, a view with no container is a screen, not a tab** (`MobileView`). Asked on
 * 2026-10-01: "the agent should only become a tab when sending something". The plugin does not have to
 * know: while the screen is up, `tab()` answers with it — no container, on screen — and `open()` puts
 * it up. The first container handed to `setContainer` is what makes a tab: it opens as one, the way
 * anything opened on the phone does, and the screen gives way to the page. Handing it `null` on the
 * phone puts the screen up rather than emptying the tab that was there, which on the desktop is the
 * agent's "new chat" and on the phone would have thrown away the conversation in front for a draft.
 */
export function createViewApi(pluginId: string): PluginViewApi {
    const kindOf = (viewId: string): string => tabKind(pluginId, viewId);

    return {
        tab(viewId: string): Ref<PluginViewTab | undefined> {
            return viewTab(kindOf(viewId));
        },

        async open(viewId, options): Promise<PluginViewTab | undefined> {
            const kind = kindOf(viewId);
            const containerId = options?.containerId;
            if (compact.value) {
                // Before anything is awaited, so the screen is up in the same frame as the press.
                if (containerId) {
                    this.setContainer(viewId, containerId);
                    return undefined;
                }
                showView(kind);
                return this.tab(viewId).value;
            }
            await ensureViewGroupsLoaded();
            const existing = this.tab(viewId).value;
            if (existing) {
                const found = tabOfKind(kind).value;
                if (found) {
                    activateTab(found.paneId, found.tabId);
                }
            } else {
                const tabId = await openViewTab(kind, options?.placement);
                if (!tabId) {
                    return undefined;
                }
            }
            if (containerId) {
                this.setContainer(viewId, containerId);
            }
            return this.tab(viewId).value;
        },

        setContainer(viewId, containerId): void {
            const kind = kindOf(viewId);
            if (compact.value) {
                setContainerOnPhone(kind, containerId);
                return;
            }
            const open = this.tab(viewId).value;
            if (open) {
                setTabContainer(open.tabId, containerId);
            }
        }
    };
}
