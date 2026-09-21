<script setup lang="ts">
import MobileScreen from "@/components/mobile/MobileScreen.vue";
import ContainerTree from "@/components/sidebar/ContainerTree.vue";
import { theme, toggleTheme } from "@/lib/theme";
import { reachability, reachabilityLabel } from "@/state/reachability";
import { openSettings } from "@/state/settings";
import { Button } from "@note/ui/button";
import { cn } from "@note/ui/lib/utils";
import { Moon, Settings, Sun } from "@lucide/vue";

/**
 * The sidebar as a full screen: the same tree, the same three sections, the same menus — a long press
 * on a row is its context menu, which reka's trigger already answers to on touch.
 *
 * Tapping a row opens it in a tab of the current workspace — a kept one, as everything on the phone
 * is (`openInLayout`) — and the page comes forward when
 * the tab in front changes (`MobileShell`). A place — a directory — expands instead, as on the desktop,
 * so walking down the tree stays on this screen.
 *
 * The rail's other doors that are not a workspace live in this header: the theme, and settings with the
 * connection dot, which on the desktop share the rail's bottom.
 */
</script>

<template>
    <MobileScreen title="Browse" :scroll="false" testid="mobile-browse-screen">
        <template #actions>
            <Button
                variant="ghost"
                size="icon"
                class="size-11 shrink-0 text-muted-foreground"
                :aria-label="theme === 'dark' ? 'Switch to the light theme' : 'Switch to the dark theme'"
                @click="toggleTheme()"
            >
                <Sun v-if="theme === 'dark'" class="size-5" />
                <Moon v-else class="size-5" />
            </Button>
            <Button
                variant="ghost"
                size="icon"
                class="relative size-11 shrink-0 text-muted-foreground"
                :aria-label="`Settings and account — ${reachabilityLabel.toLowerCase()}`"
                data-testid="mobile-settings"
                @click="openSettings()"
            >
                <Settings class="size-5" />
                <span
                    :class="
                        cn(
                            'absolute right-2 bottom-2 rounded-full ring-2 ring-background',
                            reachability === 'online' && 'size-1.5 bg-emerald-500/70',
                            reachability === 'connecting' && 'size-2 animate-pulse bg-amber-500',
                            reachability === 'offline' && 'size-2 bg-red-500'
                        )
                    "
                    aria-hidden="true"
                    :data-state="reachability"
                />
            </Button>
        </template>

        <div class="flex min-h-0 flex-1 flex-col px-1 pb-1">
            <ContainerTree />
        </div>
    </MobileScreen>
</template>
