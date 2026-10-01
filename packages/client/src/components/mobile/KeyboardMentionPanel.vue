<script setup lang="ts">
import { keyboardTarget } from "@/state/keyboard";
import { ScrollArea } from "@note/ui/scroll-area";
import { Search } from "@lucide/vue";
import { computed, ref } from "vue";

/**
 * Mentioning someone from the keyboard's place (`MobileKeyboardBar.vue`): the people this editor can
 * mention — a chat room's, the ones who spoke last first — with a search over their names and handles.
 *
 * The list is the editor's (`people` on its target), so the order and the matching are exactly the
 * completion menu's; only where it is drawn differs. Picking writes `@handle ` and leaves the panel
 * up, as the emoji panel does — a message often names two people.
 */

const emit = defineEmits<{ pick: [username: string] }>();

const query = ref("");
const people = computed(() => keyboardTarget.value?.people(query.value.trim()) ?? []);

function initial(person: { username: string; name: string }): string {
    return (person.name || person.username).trim().charAt(0).toUpperCase();
}
</script>

<template>
    <div class="flex min-h-0 flex-1 flex-col" data-testid="keyboard-mention-panel">
        <label class="flex h-11 shrink-0 items-center gap-2 border-b px-3">
            <Search class="size-4 shrink-0 opacity-50" aria-hidden="true" />
            <input
                v-model="query"
                type="search"
                enterkeyhint="search"
                class="min-w-0 flex-1 bg-transparent text-sm outline-hidden placeholder:text-muted-foreground"
                placeholder="Search people"
                aria-label="Search people"
                data-testid="keyboard-mention-search"
            />
        </label>
        <ScrollArea class="min-h-0 flex-1">
            <p v-if="people.length === 0" class="px-4 py-4 text-sm text-muted-foreground">
                {{ query.trim() ? `Nobody matches “${query.trim()}”.` : "Nobody to mention here yet." }}
            </p>
            <ul v-else class="flex flex-col p-1.5">
                <li v-for="person in people" :key="person.username">
                    <button
                        type="button"
                        class="flex w-full items-center gap-3 rounded-md px-2.5 py-2 text-left outline-none [-webkit-tap-highlight-color:transparent] active:bg-accent"
                        :data-username="person.username"
                        @mousedown.prevent
                        @click="emit('pick', person.username)"
                    >
                        <span
                            class="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-[0.8125rem] font-medium text-muted-foreground"
                            aria-hidden="true"
                        >
                            {{ initial(person) }}
                        </span>
                        <span class="flex min-w-0 flex-1 flex-col">
                            <span class="truncate text-sm">{{ person.name || person.username }}</span>
                            <span class="truncate text-xs text-muted-foreground">@{{ person.username }}</span>
                        </span>
                    </button>
                </li>
            </ul>
        </ScrollArea>
    </div>
</template>
