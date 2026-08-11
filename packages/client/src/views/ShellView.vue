<script setup lang="ts">
import ConnectionBadge from "@/components/ConnectionBadge.vue";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { connection } from "@/lib/connection";
import { currentUser, logout } from "@/state/auth";
import { Moon, Sun } from "@lucide/vue";
import { useColorMode } from "@vueuse/core";
import { onBeforeUnmount, onMounted } from "vue";
import { useRouter } from "vue-router";

/**
 * The empty shell. Milestone 1 fills the sidebar with the container tree and Milestone 5 replaces the
 * placeholder body with the side rail and the pane layout engine; the frame and the socket lifecycle
 * are what exist today.
 */
const router = useRouter();
const mode = useColorMode({ storageKey: "note.theme" });

onMounted(() => {
    void connection.connect();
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
</script>

<template>
    <div class="flex h-full flex-col bg-background text-foreground">
        <header class="flex h-12 shrink-0 items-center gap-3 border-b px-3">
            <span class="font-semibold">Note</span>
            <ConnectionBadge />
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
            <Button variant="outline" size="sm" @click="signOut"> Sign out </Button>
        </header>

        <div class="flex min-h-0 flex-1">
            <aside class="flex w-64 shrink-0 flex-col border-r">
                <div
                    class="flex h-9 items-center px-3 text-xs font-medium uppercase tracking-wide text-muted-foreground"
                >
                    Containers
                </div>
                <ScrollArea class="min-h-0 flex-1">
                    <p class="px-3 py-2 text-sm text-muted-foreground">The container tree arrives in Milestone 1.</p>
                </ScrollArea>
            </aside>

            <ScrollArea class="min-h-0 flex-1">
                <div class="flex h-full items-center justify-center p-10">
                    <p class="max-w-prose text-center text-sm text-muted-foreground">
                        Signed in. Nothing to show yet — containers, sync and the plugin system are the next milestones.
                    </p>
                </div>
            </ScrollArea>
        </div>
    </div>
</template>
