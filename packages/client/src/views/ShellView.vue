<script setup lang="ts">
import CornerDock from "@/components/CornerDock.vue";
import DownloadsButton from "@/components/layout/DownloadsButton.vue";
import LayoutRoot from "@/components/layout/LayoutRoot.vue";
import TitleRow from "@/components/layout/TitleRow.vue";
import MobileShell from "@/components/mobile/MobileShell.vue";
import PanelResizer from "@/components/layout/PanelResizer.vue";
import SideRail from "@/components/rail/SideRail.vue";
import SettingsDialog from "@/components/settings/SettingsDialog.vue";
import ContainerTree from "@/components/sidebar/ContainerTree.vue";
import ShareDialog from "@/components/ShareDialog.vue";
import IncomingShareDialog from "@/components/IncomingShareDialog.vue";
import { connection } from "@/lib/connection";
import { openContainer } from "@/components/search/navigate";
import { activeGroup, ensureViewGroupsLoaded } from "@/state/layout";
import { ensurePluginsLoaded } from "@/state/plugins";
import { noticeWhatChanged, watchForPluginChanges } from "@/state/what-changed";
import { watchReachability } from "@/state/probe";
import { watchDesktopServer } from "@/lib/desktop-server";
import { watchNativeNotifications } from "@/lib/desktop-notifications";
import { watchPlace } from "@/state/place";
import { watchDownloads } from "@/state/downloads";
import { watchBackButton } from "@/state/back";
import { followAccount } from "@/state/account-follow";
import { readWhenOpened } from "@/state/notification-attention";
import { activateNotification } from "@/state/notifications";
import { clearanceAbove, observeLayout, remeasureReserved, reservedBoxes } from "@/state/reserved";
import {
    paneAreaWidth,
    resizeSidebar,
    sidebarCollapseAt,
    sidebarMaxWidth,
    sidebarVisible,
    sidebarWidth,
    toggleSidebar
} from "@/state/shell";
import { compact } from "@/state/mobile";
import { useElementSize } from "@vueuse/core";
import { computed, onBeforeUnmount, onMounted, useTemplateRef, watch, watchEffect } from "vue";
import { useRoute, useRouter } from "vue-router";
import { findTab, leaves } from "@/lib/layout-tree";

/**
 * The shell: the side rail, the hierarchical sidebar, and the pane layout in the middle.
 *
 * There is no title bar. Everything one used to hold has a better home — the theme is a preference
 * and lives in settings, search and the account are rail buttons next to the other global doors, and
 * the connection light belongs to the account tile that stands for the session. What was left was a
 * row of chrome spending vertical space to say the product's own name back to the person using it.
 */
const route = useRoute();
const router = useRouter();

/** Stops the reachability probe when this view goes away. See `state/probe.ts`. */
let stopProbing: (() => void) | undefined;
let stopWatchingServer: (() => void) | undefined;
/** Clicks on the desktop app's native notifications (ADR 0053). Nothing at all in a browser. */
let stopWatchingNotifications: (() => void) | undefined;
/** Notifications a workflow marked read-when-opened, read as they come on screen. */
let stopReadingWhenOpened: (() => void) | undefined;
/** The path in macOS' title row, and the window's name. Nothing at all anywhere else. */
let stopWatchingPlace: (() => void) | undefined;
let stopWatchingDownloads: (() => void) | undefined;
/** The Android app's back button (ADR 0210). */
let stopWatchingBack: (() => void) | undefined;
/** The account changed in another window or on another device. See `state/account-follow.ts`. */
let stopFollowingAccount: (() => void) | undefined;

onMounted(() => {
    void connection.connect();
    // Started here rather than in `main.ts`: the registry endpoint needs a session, and the shell is
    // the first place we are certain there is one.
    void ensurePluginsLoaded().then(() => {
        // **After** the listing, or the comparison runs against nothing and reports that every plugin
        // has been removed. The desktop app, the shell and the plugins each update themselves on
        // their own schedule and none of them used to say so — see `state/what-changed.ts`.
        noticeWhatChanged();
    });
    watchForPluginChanges();
    // Asking on a timer, because a window nobody is touching makes no requests and so used to learn
    // nothing — the socket can be perfectly alive while the rest of the machine reaches nothing.
    stopProbing = watchReachability();
    stopWatchingServer = watchDesktopServer();
    stopWatchingNotifications = watchNativeNotifications(
        (id, containerId) => void activateNotification(id, containerId)
    );
    stopReadingWhenOpened = readWhenOpened();
    stopWatchingPlace = watchPlace();
    stopWatchingDownloads = watchDownloads();
    stopWatchingBack = watchBackButton();
    stopFollowingAccount = followAccount();
    void openDeepLink();
});

onBeforeUnmount(() => {
    connection.close();
    stopProbing?.();
    stopWatchingServer?.();
    stopWatchingNotifications?.();
    stopReadingWhenOpened?.();
    stopWatchingPlace?.();
    stopWatchingDownloads?.();
    stopWatchingBack?.();
    stopFollowingAccount?.();
});

/**
 * The other direction: the address bar follows the focused tab, so a reload lands where you left off
 * and a copied URL is the thing you were looking at. `replace`, not `push` — switching tabs is not
 * navigation, and a back button that walked back through every tab you touched would be useless.
 */
const activeContainerId = computed(() => {
    const layout = activeGroup.value?.layout;
    if (!layout) {
        return undefined;
    }
    const pane = leaves(layout).find((node) => node.id === layout.activeNodeId) ?? leaves(layout)[0];
    const tabId = pane?.activeTabId;
    return tabId ? findTab(layout, tabId)?.tab.containerId : undefined;
});

watch(activeContainerId, (containerId) => {
    if (containerId && route.params.id !== containerId) {
        void router.replace({ name: "container", params: { id: containerId } });
    } else if (!containerId && route.name === "container") {
        void router.replace({ name: "shell" });
    }
});

/**
 * `/c/:id` — a link to a container, pasted into a chat window or restored by a reload. It opens as a
 * permanent tab rather than a preview: somebody followed a link to it deliberately, and a preview tab
 * is what a glance in the sidebar produces.
 *
 * Through the shell's one door (`openContainer`) rather than straight into the layout, because every
 * question about *whether* a container can be opened is answered there: a link is followed to its
 * target, a structural container is revealed in the tree instead of opening an empty pane, and one
 * that has been deleted — which the server still answers with, because deletion is soft — is refused
 * rather than turned into a tab that fails on the first write.
 */
async function openDeepLink(): Promise<void> {
    const id = typeof route.params.id === "string" ? route.params.id : undefined;
    if (!id || id === activeContainerId.value) {
        // Already in front of us — which is the usual case, because the watcher below *writes* this
        // URL whenever the focused tab changes. Without this the shell would answer its own address
        // update by re-opening the tab as a permanent one, and every preview tab would promote itself
        // a frame after it appeared.
        return;
    }
    await ensureViewGroupsLoaded();
    await openContainer(id);
}

watch(() => route.params.id, openDeepLink);

/**
 * How much room the panes have, published for whoever has to decide whether another one fits — which
 * is the agent, deciding between a column of its own and a tab in the pane that is already there.
 * Measured rather than derived from the window: the rail is a fixed strip but the sidebar is dragged.
 */
const paneArea = useTemplateRef<HTMLElement>("paneArea");
const { width, height } = useElementSize(paneArea);
watchEffect(() => (paneAreaWidth.value = Math.round(width.value)));

/**
 * Where the lowest floating button sits, given what the panes have reserved (ADR 0016).
 *
 * They want the bottom right corner. A container that has drawn something there — a composer, a
 * canvas's help button — says so with `ctx.ui.reserve`, and the column climbs above it rather than
 * sitting on top of a control nobody can then click. Recomputed from the boxes, which are measured; the transition
 * on `bottom` is what turns "it is somewhere else now" into a movement the eye can follow.
 *
 * `gap` is what it keeps once it has climbed, and it is deliberately larger than `inset`: resting in
 * the corner the button has a window edge below it, but sitting above a composer it has *content*
 * below it, and the same distance that reads as a margin against the frame reads as touching against
 * a box.
 */
const CORNER_BUTTON = { width: 44, height: 44, inset: 16, gap: 20 };

const cornerBottom = computed(() => {
    const element = paneArea.value;
    // `width`/`height` are read so this recomputes when the pane area changes shape, not only when a
    // reservation does.
    void width.value;
    void height.value;
    if (!element) {
        return CORNER_BUTTON.inset;
    }
    const box = element.getBoundingClientRect();
    return clearanceAbove(
        { top: box.top, right: box.right, bottom: box.bottom, left: box.left },
        reservedBoxes.value,
        CORNER_BUTTON
    );
});

/**
 * Watched rather than read on mount: below the phone breakpoint the pane area is not drawn at all
 * (`MobileShell`), and a window widened past it gets one later.
 */
let stopLayoutWatch: (() => void) | undefined;
watch(
    paneArea,
    (element) => {
        stopLayoutWatch?.();
        stopLayoutWatch = element ? observeLayout(element) : undefined;
    },
    { immediate: true }
);
onBeforeUnmount(() => stopLayoutWatch?.());

/**
 * Switching tabs moves nothing and resizes nothing — a hidden tab keeps its layout box (see
 * `EditorPane`) — so no observer fires, and the button would still be avoiding the composer of a chat
 * that is no longer on screen. The layout itself is the signal.
 */
watch(
    () => [activeGroup.value?.id, JSON.stringify(activeGroup.value?.layout ?? null)],
    () => remeasureReserved()
);
</script>

<template>
    <!--
        `overflow-hidden` is load-bearing. The shell is exactly the viewport and every scroller inside
        it is a `ScrollArea` of its own, so anything that reaches the document has escaped: a window
        narrower than the rail plus the sidebar plus the agent panel — all three of which refuse to
        shrink, and should — used to hand the *page* a horizontal scrollbar, which moves the whole
        shell sideways and leaves the rail somewhere off screen. Clipping here means a cramped window
        squeezes the panes (which do shrink) and never slides the furniture around.
    -->
    <!--
        A phone gets a shell of its own (`state/mobile.ts`): one page, a header and a bottom bar, and
        full screens for the tree, the tabs, the workspaces and the notifications. The layout under it
        is this one's, read and never rearranged.
    -->
    <MobileShell v-if="compact" />

    <div v-else class="flex h-full flex-col overflow-hidden bg-background text-foreground">
        <TitleRow />

        <div class="flex min-h-0 min-w-0 flex-1">
            <SideRail />

            <!-- Toggled from the rail's mark, from Mod+B and from the divider beside it.
                 `v-if` rather than a width transition: the tree is a live subscription, and a hidden
                 sidebar should not keep reacting to changes nobody can see.

                 `py-1.5` is the rail's own vertical inset, restated here because the two columns are
                 read as one piece of furniture: without it the first section's header sat on the top
                 edge of the window and the last row was cut off by the bottom one, a centimetre from
                 tiles that are visibly inset at both ends. -->
            <aside
                v-if="sidebarVisible"
                class="flex shrink-0 flex-col py-1.5"
                :style="{ width: `${sidebarWidth}px` }"
                data-testid="shell-sidebar"
            >
                <ContainerTree />
            </aside>

            <!-- The sidebar's right border, and the handle that resizes it. Rendered whether or not
                 the sidebar is open, because dragging it back out is how a closed one comes back. -->
            <PanelResizer
                side="left"
                :width="sidebarVisible ? sidebarWidth : 0"
                :max="sidebarMaxWidth"
                :collapse-at="sidebarCollapseAt"
                label="Resize the sidebar"
                testid="sidebar-resizer"
                @resize="resizeSidebar"
                @toggle="toggleSidebar"
            />

            <!--
                The panes, and whatever a plugin has floated over their bottom right corner.

                That corner used to hold one hard-coded button — the agent's — and the argument for
                building it in was never examined until the chat became a plugin (ADR 0052): a door to
                a conversation is not more the shell's than a door to anything else. `CornerDock` draws
                whatever asked for a place, in the shell's own style, above whatever a plugin has said
                must stay clear (`ctx.ui.reserve`, ADR 0016) — which is how a composer's Send stays
                clickable underneath it.
            -->
            <div ref="paneArea" class="relative flex min-h-0 min-w-0 flex-1">
                <LayoutRoot class="min-h-0 min-w-0 flex-1" />

                <CornerDock :bottom="cornerBottom" />
            </div>
        </div>

        <!-- Beside the window controls (ADR 0194). Fixed to the window's corner, so where it is in
             this tree only decides that it exists while the shell does. -->
        <DownloadsButton />
    </div>

    <SettingsDialog />
    <!-- One of it, mounted here rather than on a row: the doors are many (a tree row, a shared
         row, a tab) and a dialog owned by a row would be unmounted the moment the virtual list
         scrolled that row out of the window. -->
    <ShareDialog />
    <!-- What another app shared into this one (the Android share sheet): where it should go. -->
    <IncomingShareDialog />
</template>
