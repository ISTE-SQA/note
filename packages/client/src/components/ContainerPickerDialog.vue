<script setup lang="ts">
import { Button } from "@/components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";
import { containersById, loadRoots } from "@/state/containers";
import { answerPick, pendingPick } from "@/state/picker";
import type { Container } from "@note/protocol";
import { computed, ref, watch } from "vue";

/**
 * The single host for `UiApi.pickContainer`, mounted once in `App.vue` — in the shell's DOM, not in a
 * plugin's shadow root, for the same reasons as `ConfirmDialog`.
 *
 * It lists what the client already knows about: the containers loaded into the tree, filtered as you
 * type. That is a real limitation and a deliberate one — there is no search API until Milestone 4,
 * and the alternative today would be walking the whole tree over REST every time somebody typed a
 * slash. When `search_document` lands (D6), this list becomes a query and the limitation goes away
 * without the callers noticing.
 */
const open = computed({
    get: () => pendingPick.value !== undefined,
    set: (value: boolean) => {
        if (!value) {
            answerPick(null);
        }
    }
});

const query = ref("");
const selected = ref<string>();

watch(pendingPick, (request) => {
    if (request) {
        query.value = "";
        selected.value = undefined;
        // Roots may never have been fetched if the sidebar is collapsed; without them the list is
        // empty for a reason that has nothing to do with what the user typed.
        void loadRoots();
    }
});

const candidates = computed<Container[]>(() => {
    const request = pendingPick.value;
    if (!request) {
        return [];
    }
    const needle = query.value.trim().toLowerCase();
    const types = request.types;
    return [...containersById.values()]
        .filter((container) => !types?.length || types.includes(container.type))
        .filter((container) => needle === "" || container.title.toLowerCase().includes(needle))
        .sort((left, right) => left.title.localeCompare(right.title))
        .slice(0, 200);
});

/** The chain of titles above a container, so two things called "Notes" can be told apart. */
function path(container: Container): string {
    const parts: string[] = [];
    let parent = container.parentId ? containersById.get(container.parentId) : undefined;
    // Bounded rather than trusting the data: a cycle here would hang the render, and the tree's
    // cycle check lives on the server, not in this cache.
    for (let depth = 0; parent && depth < 16; depth += 1) {
        parts.unshift(parent.title);
        parent = parent.parentId ? containersById.get(parent.parentId) : undefined;
    }
    return parts.join(" / ");
}

function choose(containerId: string): void {
    answerPick(containerId);
}
</script>

<template>
    <Dialog v-model:open="open">
        <DialogContent class="flex max-h-[70vh] flex-col gap-4 sm:max-w-lg" data-slot="container-picker">
            <DialogHeader>
                <DialogTitle>{{ pendingPick?.title ?? "Choose a container" }}</DialogTitle>
                <DialogDescription>Search the containers you have open.</DialogDescription>
            </DialogHeader>

            <Input v-model="query" placeholder="Filter by name" aria-label="Filter containers" autofocus />

            <ScrollArea class="min-h-0 flex-1">
                <ul class="flex flex-col gap-0.5 pr-3">
                    <li v-for="container in candidates" :key="container.id">
                        <button
                            type="button"
                            data-slot="picker-option"
                            :class="
                                cn(
                                    'flex w-full flex-col items-start rounded-md px-2 py-1.5 text-left text-sm',
                                    'hover:bg-accent hover:text-accent-foreground',
                                    selected === container.id && 'bg-accent text-accent-foreground'
                                )
                            "
                            @click="choose(container.id)"
                            @mouseenter="selected = container.id"
                        >
                            <span class="truncate font-medium">{{ container.title }}</span>
                            <span v-if="path(container)" class="text-muted-foreground truncate text-xs">
                                {{ path(container) }}
                            </span>
                        </button>
                    </li>
                    <li v-if="candidates.length === 0" class="text-muted-foreground px-2 py-6 text-center text-sm">
                        Nothing matches. Open the container in the sidebar first — searching everything arrives with the
                        search index.
                    </li>
                </ul>
            </ScrollArea>

            <DialogFooter>
                <Button variant="ghost" @click="answerPick(null)">Cancel</Button>
            </DialogFooter>
        </DialogContent>
    </Dialog>
</template>
