<script setup lang="ts">
import SearchSnippet from "@/components/search/SearchSnippet.vue";
import { ensureIcons, resolveIcon } from "@/components/sidebar/icons";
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
import { createSearchController, describeContainerType, ensureContainerTypes } from "@/state/search";
import type { Container } from "@note/protocol";
import { computed, watch, type Component } from "vue";

/**
 * The single host for `UiApi.pickContainer`, mounted once in `App.vue` — in the shell's DOM, not in a
 * plugin's shadow root, for the same reasons as `ConfirmDialog`.
 *
 * Until Milestone 4 this listed only what the client already knew about, the containers loaded into
 * the sidebar tree, because there was nothing else to ask. It now asks the search index (D6), so the
 * answer no longer depends on which parts of the tree the user happens to have expanded. The tree is
 * still consulted, for two things the index cannot do: it answers before the first request comes back,
 * and with an empty box it is what "recently updated" is computed from — the index takes a query and
 * a blank one is not a question.
 *
 * The signature is unchanged, deliberately: `UiApi.pickContainer` and the document plugin's embed flow
 * were written against this dialog before the index existed and neither has to know that it landed.
 */
const open = computed({
    get: () => pendingPick.value !== undefined,
    set: (value: boolean) => {
        if (!value) {
            answerPick(null);
        }
    }
});

/** One row, whichever of the two sources it came from. */
interface Option {
    id: string;
    title: string;
    path: string;
    icon: string | null;
    type: string;
    snippet?: string;
}

const controller = createSearchController({ limit: 25 });
const { term, hits, status } = controller;

watch(pendingPick, (request) => {
    if (!request) {
        controller.clear();
        return;
    }
    term.value = "";
    controller.clear();
    // The types the caller will accept are the index's `type` filter, exactly as they were the local
    // predicate before. An empty list means every type the user can read.
    controller.filters.types = [...(request.types ?? [])];
    ensureIcons();
    void ensureContainerTypes();
    // Roots may never have been fetched if the sidebar is collapsed; without them the zero-query list
    // is empty for a reason that has nothing to do with what the user typed.
    void loadRoots();
});

/** The chain of titles above a container, so two things called "Notes" can be told apart. */
function pathOf(container: Container): string {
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

/** Containers in the local cache the caller would accept, newest change first. */
function fromTree(predicate: (container: Container) => boolean): Option[] {
    const types = pendingPick.value?.types ?? [];
    return [...containersById.values()]
        .filter((container) => types.length === 0 || types.includes(container.type))
        .filter(predicate)
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .map((container) => ({
            id: container.id,
            title: container.title,
            path: pathOf(container),
            icon: container.icon,
            type: container.type
        }));
}

const options = computed<Option[]>(() => {
    if (!pendingPick.value) {
        return [];
    }
    const needle = term.value.trim().toLowerCase();
    if (needle === "") {
        return fromTree(() => true).slice(0, 50);
    }

    const indexed: Option[] = hits.value.map((hit) => ({
        id: hit.containerId,
        title: hit.title,
        path: hit.path.map((entry) => entry.title).join(" / "),
        icon: hit.icon,
        type: hit.type,
        snippet: hit.snippet
    }));

    // Titles the cache already matches are appended rather than dropped: they are on screen before the
    // debounce has even fired, and a container the index has not caught up with yet is still pickable.
    const seen = new Set(indexed.map((option) => option.id));
    const local = fromTree((container) => container.title.toLowerCase().includes(needle)).filter(
        (option) => !seen.has(option.id)
    );
    return [...indexed, ...local].slice(0, 100);
});

function iconOf(option: Option): Component {
    return resolveIcon(option.icon ?? describeContainerType(option.type)?.icon);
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
                <DialogDescription>Search every container you can read.</DialogDescription>
            </DialogHeader>

            <Input
                v-model="term"
                placeholder="Filter by name"
                aria-label="Filter containers"
                autofocus
                data-testid="picker-input"
            />

            <ScrollArea class="min-h-0 flex-1">
                <ul class="flex flex-col gap-0.5 pr-3">
                    <li v-for="option in options" :key="option.id">
                        <button
                            type="button"
                            data-slot="picker-option"
                            data-testid="picker-option"
                            :class="
                                cn(
                                    'flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm',
                                    'hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent'
                                )
                            "
                            @click="choose(option.id)"
                        >
                            <component :is="iconOf(option)" class="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                            <span class="flex min-w-0 flex-col">
                                <span class="truncate font-medium">{{ option.title || "Untitled" }}</span>
                                <span v-if="option.path" class="truncate text-xs text-muted-foreground">
                                    {{ option.path }}
                                </span>
                                <SearchSnippet
                                    v-if="option.snippet"
                                    :text="option.snippet"
                                    class="line-clamp-1 text-xs text-muted-foreground"
                                />
                            </span>
                        </button>
                    </li>
                    <li
                        v-if="options.length === 0 && status !== 'loading'"
                        class="px-2 py-6 text-center text-sm text-muted-foreground"
                    >
                        {{ term.trim() ? "Nothing matches." : "No containers loaded yet." }}
                    </li>
                </ul>
            </ScrollArea>

            <DialogFooter>
                <Button variant="ghost" @click="answerPick(null)">Cancel</Button>
            </DialogFooter>
        </DialogContent>
    </Dialog>
</template>
