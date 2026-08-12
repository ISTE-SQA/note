<script setup lang="ts">
import ConnectionBadge from "@/components/ConnectionBadge.vue";
import ContainerHost from "@/components/plugin/ContainerHost.vue";
import SettingsDialog from "@/components/settings/SettingsDialog.vue";
import ContainerTree from "@/components/sidebar/ContainerTree.vue";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { connection } from "@/lib/connection";
import { currentUser, logout } from "@/state/auth";
import { selectedContainer } from "@/state/containers";
import { ensurePluginsLoaded } from "@/state/plugins";
import { openPalette } from "@/state/search";
import { openSettings } from "@/state/settings";
import { Moon, Search, Settings, SlidersHorizontal, Sun } from "@lucide/vue";
import { useColorMode } from "@vueuse/core";
import { computed, onBeforeUnmount, onMounted } from "vue";
import { useRouter } from "vue-router";

/**
 * The shell. Milestone 1 fills the sidebar with the container tree; Milestone 5 replaces the
 * placeholder body with the side rail and the pane layout engine, at which point opening a container
 * means opening a tab rather than naming it in the middle of the screen.
 */
const router = useRouter();
const mode = useColorMode({ storageKey: "note.theme" });

onMounted(() => {
    void connection.connect();
    // Started here rather than in `main.ts`: the registry endpoint needs a session, and the shell is
    // the first place we are certain there is one.
    void ensurePluginsLoaded();
});

onBeforeUnmount(() => {
    connection.close();
});

async function signOut(): Promise<void> {
    connection.close();
    await logout();
    await router.replace({ name: "login" });
}

function toggleTheme(): void {
    mode.value = mode.value === "dark" ? "light" : "dark";
}

/**
 * Shown on the search button. The shortcut itself is bound in the palette on the capture phase; this
 * only has to name the key the way this platform's users expect to read it.
 */
const shortcutLabel = computed(() =>
    typeof navigator !== "undefined" && /mac/i.test(navigator.platform) ? "⌘K" : "Ctrl K"
);
</script>

<template>
    <div class="flex h-full flex-col bg-background text-foreground">
        <header class="flex h-12 shrink-0 items-center gap-3 border-b px-3">
            <span class="font-semibold">Note</span>
            <ConnectionBadge />

            <!-- Shaped like a search box rather than an icon, because it is the primary way into the
                 index and a box is what people look for. It opens the palette instead of taking input:
                 there is only ever one search field, and it is the one with the keyboard bound to it. -->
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
            <span class="text-sm text-muted-foreground">{{ currentUser?.displayName }}</span>
            <Button
                variant="ghost"
                size="icon"
                :aria-label="mode === 'dark' ? 'Light theme' : 'Dark theme'"
                @click="toggleTheme"
            >
                <Moon v-if="mode !== 'dark'" class="size-4" />
                <Sun v-else class="size-4" />
            </Button>
            <!-- Milestone 5 moves this onto the side rail (§6.1); the header is where it can live
                 until there is one. -->
            <Button variant="ghost" size="icon" aria-label="Settings" @click="openSettings()">
                <Settings class="size-4" />
            </Button>
            <Button variant="outline" size="sm" @click="signOut"> Sign out </Button>
        </header>

        <div class="flex min-h-0 flex-1">
            <aside class="flex w-64 shrink-0 flex-col border-r">
                <div
                    class="flex h-9 items-center px-3 text-xs font-medium uppercase tracking-wide text-muted-foreground"
                >
                    Containers
                </div>
                <ContainerTree />
            </aside>

            <!-- A `full` container view owns its own viewport, including its scrolling: it is inside a
                 shadow root and the shell cannot lay out what it cannot see. Keying on the id gives
                 every container a fresh host, so switching containers can never reuse a plugin
                 instance that is still holding the previous one's state. -->
            <ContainerHost
                v-if="selectedContainer"
                :key="selectedContainer.id"
                class="min-h-0 flex-1"
                :container-id="selectedContainer.id"
                mode="full"
            />

            <ScrollArea v-else class="min-h-0 flex-1">
                <div class="flex h-full items-center justify-center p-10">
                    <p class="max-w-prose text-center text-sm text-muted-foreground">
                        Signed in. Pick a container in the sidebar.
                    </p>
                </div>
            </ScrollArea>
        </div>

        <SettingsDialog />
    </div>
</template>
