<script setup lang="ts">
import LayoutRoot from "@/components/layout/LayoutRoot.vue";
import ConnectionBadge from "@/components/ConnectionBadge.vue";
import SideRail from "@/components/rail/SideRail.vue";
import SettingsDialog from "@/components/settings/SettingsDialog.vue";
import ContainerTree from "@/components/sidebar/ContainerTree.vue";
import { Button } from "@/components/ui/button";
import { connection } from "@/lib/connection";
import { currentUser, logout } from "@/state/auth";
import { activeGroup, ensureViewGroupsLoaded, openInLayout } from "@/state/layout";
import { ensurePluginsLoaded } from "@/state/plugins";
import { openPalette } from "@/state/search";
import { sidebarVisible } from "@/state/shell";
import { Moon, Search, SlidersHorizontal, Sun } from "@lucide/vue";
import { useColorMode } from "@vueuse/core";
import { computed, onBeforeUnmount, onMounted, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { findTab, leaves } from "@/lib/layout-tree";

/**
 * The shell (Note.md §6): the side rail, the hierarchical sidebar, and the pane layout in the middle.
 *
 * Milestone 5 replaced the single-container placeholder that stood here since Milestone 1. What is
 * left in this file is the arrangement and the two things that have to be true across all of it — the
 * socket is open, and the URL names what is in front of you.
 */
const route = useRoute();
const router = useRouter();
const mode = useColorMode({ storageKey: "note.theme" });

onMounted(() => {
    void connection.connect();
    // Started here rather than in `main.ts`: the registry endpoint needs a session, and the shell is
    // the first place we are certain there is one.
    void ensurePluginsLoaded();
    void openDeepLink();
});

onBeforeUnmount(() => {
    connection.close();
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
    openInLayout(id, { preview: false });
}

watch(() => route.params.id, openDeepLink);

async function signOut(): Promise<void> {
    connection.close();
    await logout();
    await router.replace({ name: "login" });
}

function toggleTheme(): void {
    mode.value = mode.value === "dark" ? "light" : "dark";
}

/**
 * Shown on the search button. The shortcut itself is bound in `lib/shell-bindings.ts`; this only has
 * to name the key the way this platform's users expect to read it.
 */
const shortcutLabel = computed(() =>
    typeof navigator !== "undefined" && /mac/i.test(navigator.platform) ? "⌘K" : "Ctrl K"
);
</script>

<template>
    <div class="flex h-full bg-background text-foreground">
        <SideRail />

        <div class="flex min-h-0 min-w-0 flex-1 flex-col">
            <header class="flex h-12 shrink-0 items-center gap-3 border-b px-3">
                <span class="font-semibold">Note</span>
                <ConnectionBadge />

                <!-- Shaped like a search box rather than an icon, because it is the primary way into
                     the index and a box is what people look for. It opens the palette instead of
                     taking input: there is only ever one search field, and it is the one with the
                     keyboard bound to it. -->
                <button
                    type="button"
                    class="ml-3 flex h-8 w-72 items-center gap-2 rounded-md border px-3 text-sm text-muted-foreground hover:bg-accent hover:text-accent-foreground"
                    data-testid="shell-search"
                    @click="openPalette()"
                >
                    <Search class="size-4 shrink-0" />
                    <span>Search everything</span>
                    <kbd class="ml-auto text-xs tracking-widest">{{ shortcutLabel }}</kbd>
                </button>

                <Button
                    variant="ghost"
                    size="icon"
                    aria-label="Search with filters"
                    data-testid="shell-search-full"
                    @click="router.push({ name: 'search' })"
                >
                    <SlidersHorizontal class="size-4" />
                </Button>

                <div class="flex-1" />
                <span class="text-sm text-muted-foreground" data-testid="shell-user">
                    {{ currentUser?.displayName }}
                </span>
                <Button
                    variant="ghost"
                    size="icon"
                    :aria-label="mode === 'dark' ? 'Light theme' : 'Dark theme'"
                    @click="toggleTheme"
                >
                    <Moon v-if="mode !== 'dark'" class="size-4" />
                    <Sun v-else class="size-4" />
                </Button>
                <Button variant="outline" size="sm" @click="signOut">Sign out</Button>
            </header>

            <div class="flex min-h-0 flex-1">
                <!-- Toggled from the rail's logo and from Mod+B (§6.1). `v-if` rather than a width
                     transition: the tree is a live subscription, and a hidden sidebar should not keep
                     reacting to changes nobody can see. -->
                <aside v-if="sidebarVisible" class="flex w-64 shrink-0 flex-col border-r" data-testid="shell-sidebar">
                    <div
                        class="flex h-9 items-center px-3 text-xs font-medium uppercase tracking-wide text-muted-foreground"
                    >
                        Containers
                    </div>
                    <ContainerTree />
                </aside>

                <LayoutRoot class="min-h-0 min-w-0 flex-1" />
            </div>
        </div>

        <SettingsDialog />
    </div>
</template>
