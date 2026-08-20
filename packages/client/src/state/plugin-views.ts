import {
    activateTab,
    ensureViewGroupsLoaded,
    openBlankTab,
    openBlankTabAside,
    setTabContainer,
    tabOfKind
} from "@/state/layout";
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
 * The kind is `"<pluginId>:<viewId>"`, with one legacy spelling: `chat`, which is what every layout
 * written before this said and still means the agent's tab.
 */

const views = new Map<string, PluginView>();

/** Registered when a plugin loads, dropped when it unloads — `state/plugins.ts` owns the lifecycle. */
export function registerPluginViews(pluginId: string, provided: Record<string, PluginView> | undefined): void {
    for (const [viewId, view] of Object.entries(provided ?? {})) {
        views.set(tabKind(pluginId, viewId), view);
    }
}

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
    return views.get(canonicalKind(kind))?.component;
}

/**
 * What the tab strip calls a tab holding this view, and what it draws on it.
 *
 * `undefined` while the plugin has not loaded — the tab says "New tab" until its bundle arrives,
 * which is a second at worst and honest in the meantime.
 */
export function pluginViewLabel(kind: string): { title: string; icon?: string } | undefined {
    const view = views.get(canonicalKind(kind));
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
    return views.get(canonicalKind(kind))?.acceptsEmbeds === true;
}

export function isPluginViewKind(kind: string): boolean {
    return kind !== "start";
}

function tabKind(pluginId: string, viewId: string): string {
    return `${pluginId}:${viewId}`;
}

/**
 * `chat` is what stored layouts say, and there are people with one open right now.
 *
 * Rewriting them would mean a migration over every saved view group for a string; accepting the old
 * spelling costs one line and is what "never break somebody's tabs" is worth.
 */
function canonicalKind(kind: string): string {
    return kind === "chat" ? "dev.note.chat:chat" : kind;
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

export function createViewApi(pluginId: string): PluginViewApi {
    const kindOf = (viewId: string): string => tabKind(pluginId, viewId);

    return {
        tab(viewId: string): Ref<PluginViewTab | undefined> {
            const found = tabOfKind(kindOf(viewId));
            const legacy = kindOf(viewId) === "dev.note.chat:chat" ? tabOfKind("chat") : undefined;
            return computed(() => {
                const open = found.value ?? legacy?.value;
                return open ? { tabId: open.tabId, containerId: open.containerId, visible: open.visible } : undefined;
            });
        },

        async open(viewId, options): Promise<PluginViewTab | undefined> {
            await ensureViewGroupsLoaded();
            const kind = kindOf(viewId);
            const existing = this.tab(viewId).value;
            if (existing) {
                const found = tabOfKind(kind).value ?? tabOfKind("chat").value;
                if (found) {
                    activateTab(found.paneId, found.tabId);
                }
                return this.tab(viewId).value;
            }
            const share = options?.placement === "column" ? columnFraction() : undefined;
            const tabId = share === undefined ? await openBlankTab(kind) : await openBlankTabAside(kind, { share });
            return tabId ? this.tab(viewId).value : undefined;
        },

        setContainer(viewId, containerId): void {
            const open = this.tab(viewId).value;
            if (open) {
                setTabContainer(open.tabId, containerId);
            }
        }
    };
}
