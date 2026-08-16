<script setup lang="ts">
import SearchSnippet from "@/components/search/SearchSnippet.vue";
import { ensureIcons, resolveIcon } from "@/components/sidebar/icons";
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import { ScrollArea } from "@note/ui/scroll-area";
import { cn } from "@note/ui/lib/utils";
import {
    childrenOf,
    containersById,
    ensureChildren,
    homeContainer,
    isExpandable,
    loadRoots,
    loadingChildren,
    sharedRoots,
    topLevel,
    topLevelPending
} from "@/state/containers";
import { createSearchController, describeContainerType, ensureContainerTypes } from "@/state/search";
import type { Container } from "@note/protocol";
import { ChevronRight, CornerLeftUp, Loader2 } from "@lucide/vue";
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef, type Component } from "vue";

/**
 * Choosing a container by **walking to it** — a text field, the path you are in, and what is in that
 * place below. The shape of an Open Folder dialog, and for the reason those all have that shape.
 *
 * What was here before was a nested tree: every level you opened pushed the levels below it further
 * down a list that grew without bound inside a dialog that could not grow with it. Two folders deep
 * on a real account and the thing you were reaching for was off the bottom, behind a scroll that did
 * not always work, in a box that changed height every time you touched a chevron. A tree is the right
 * control for a *sidebar*, which is tall, resizable and permanent; it is the wrong one for a
 * transient box the size of a card.
 *
 * So: **one level at a time.** The list is a fixed height whatever is in it, which is what stops the
 * dialog moving under the pointer; going into a folder replaces the list instead of extending it; and
 * the breadcrumb above says where that is. The box at the top still searches every container the user
 * can read, because browsing answers "which of these" and search answers "the one called X", and a
 * picker owes both.
 *
 * **Nothing selected is not nothing chosen.** The place you have walked to is itself an answer — it
 * is the answer, whenever the question is "where should this go" — so the confirm button names the
 * current folder and Enter presses it. That is the half a tree cannot express at all: in a tree,
 * "this folder" and "a folder in this folder" are the same click on the same row.
 */
const props = defineProps<{
    /** Types that may be chosen. Others are still listed and still opened — they are the way in. */
    types?: string[];
    /** A taller list, for a host that has the room: the dialog does, the filter popover does not. */
    fill?: boolean;
}>();

const emit = defineEmits<{ pick: [containerId: string] }>();

const controller = createSearchController({ limit: 25 });
const { term, hits, status } = controller;

/** Where the browser is. `undefined` is the top level: home's children, plus any shared root. */
const folder = ref<string | undefined>(undefined);
/** The row the keyboard is on. Untouched by the pointer, which has its own hover. */
const active = ref<string | undefined>(undefined);

onMounted(() => {
    ensureIcons();
    void ensureContainerTypes();
    void loadRoots();
    // The types the caller will accept are the index's `type` filter as well as this list's rule, so
    // a search cannot offer what a browse would refuse.
    controller.filters.types = [...(props.types ?? [])];
});

onBeforeUnmount(() => {
    controller.dispose();
});

const searching = computed(() => term.value.trim().length > 0);

/**
 * A **link** is a second name for a container somewhere else (§2.3), so both questions this component
 * asks — may it be chosen, may it be opened — are questions about the target.
 */
function subjectOf(container: Container): Container {
    return (container.linkTo ? containersById.get(container.linkTo) : undefined) ?? container;
}

function selectable(container: Container): boolean {
    const types = props.types;
    return !types || types.length === 0 || types.includes(subjectOf(container).type);
}

function openable(container: Container): boolean {
    return isExpandable(subjectOf(container));
}

// --- where we are -----------------------------------------------------------------------------

/** The container the confirm button would answer with: the folder being looked at, or home. */
const current = computed<Container | undefined>(() =>
    folder.value ? containersById.get(folder.value) : homeContainer.value
);
const currentName = computed(() => (folder.value ? (current.value?.title ?? "this folder") : "Home"));
const canConfirm = computed(() => current.value !== undefined && selectable(current.value));

interface Crumb {
    /** `undefined` is the top level, which is not a row anywhere and so has no id to click. */
    id: string | undefined;
    title: string;
}

/**
 * The path, from the top level down to here.
 *
 * Walked through the cache rather than fetched: every folder on it was entered from the one above, so
 * it is there by construction. A jump from a search result is the exception — its ancestors may never
 * have been listed — and the walk simply stops, which is why the first crumb is "Home" rather than a
 * claim that the chain is complete.
 */
const path = computed<Crumb[]>(() => {
    const crumbs: Crumb[] = [];
    let container = folder.value ? containersById.get(folder.value) : undefined;
    for (let depth = 0; container && depth < 16; depth += 1) {
        if (container.id === homeContainer.value?.id) {
            break;
        }
        crumbs.unshift({ id: container.id, title: container.title || "Untitled" });
        container = container.parentId ? containersById.get(container.parentId) : undefined;
    }
    return [{ id: undefined, title: "Home" }, ...crumbs];
});

const entries = computed<Container[]>(() =>
    folder.value ? childrenOf(folder.value) : [...topLevel.value, ...sharedRoots.value]
);

const listPending = computed(() =>
    folder.value ? loadingChildren.has(folder.value) && entries.value.length === 0 : topLevelPending.value
);

// --- moving around ----------------------------------------------------------------------------

function goTo(containerId: string | undefined): void {
    folder.value = containerId;
    active.value = undefined;
    if (containerId) {
        void ensureChildren(containerId);
    }
    // A new place starts at its own top. Keeping the offset would land somebody in the middle of a
    // list they have not seen.
    const viewport = root.value?.querySelector("[data-slot=scroll-area-viewport]");
    if (viewport) {
        viewport.scrollTop = 0;
    }
}

function open(container: Container): void {
    term.value = "";
    goTo(subjectOf(container).id);
}

function up(): void {
    const parent = folder.value ? containersById.get(folder.value)?.parentId : undefined;
    goTo(parent && parent !== homeContainer.value?.id ? parent : undefined);
}

const atTop = computed(() => folder.value === undefined);

function choose(containerId: string): void {
    emit("pick", containerId);
}

function confirm(): void {
    if (canConfirm.value && current.value) {
        choose(current.value.id);
    }
}

/**
 * What a click on a row does, which is one of two things and never a guess: a place is **opened**, and
 * anything else is **picked**. A folder you actually meant to choose is chosen from inside it, with
 * the button below — which is the same two gestures a file dialog has, and the reason this component
 * has a footer at all.
 */
function activate(container: Container): void {
    if (openable(container)) {
        open(container);
        return;
    }
    if (selectable(container)) {
        choose(subjectOf(container).id);
    }
}

// --- searching --------------------------------------------------------------------------------

/** One row of the search half, from either source. */
interface Result {
    id: string;
    title: string;
    path: string;
    icon: string | null;
    type: string;
    /** Whether going *into* it is on offer: a folder found by name is usually a folder to look in. */
    openable: boolean;
    selectable: boolean;
    snippet?: string;
}

/**
 * The index, plus whatever the loaded tree matches by title.
 *
 * The second half is not redundant. Indexing is asynchronous, so a container created a moment ago is
 * findable in the tree before it is findable in the index — and the cache answers before the debounce
 * has even fired, which is the difference between a list that appears and a list that arrives.
 */
const results = computed<Result[]>(() => {
    const allows = (type: string): boolean => !props.types || props.types.length === 0 || props.types.includes(type);
    const indexed: Result[] = hits.value.map((hit) => ({
        id: hit.containerId,
        title: hit.title,
        path: hit.path.map((entry) => entry.title).join(" / "),
        icon: hit.icon,
        type: hit.type,
        // The index does not say whether a container has children; the cache does when it has met it.
        openable: hasChildren(hit.containerId),
        selectable: allows(hit.type),
        snippet: hit.snippet
    }));

    const needle = term.value.trim().toLowerCase();
    const seen = new Set(indexed.map((result) => result.id));
    const local = [...containersById.values()]
        .filter((container) => !seen.has(container.id) && container.title.toLowerCase().includes(needle))
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .map((container) => ({
            id: container.id,
            title: container.title,
            path: pathOf(container),
            icon: container.icon,
            type: container.type,
            openable: openable(container),
            selectable: selectable(container)
        }));
    return [...indexed, ...local].slice(0, 100);
});

function hasChildren(containerId: string): boolean {
    const container = containersById.get(containerId);
    return container !== undefined && isExpandable(container);
}

/** The chain of titles above a container, so two things called "Notes" can be told apart. */
function pathOf(container: Container): string {
    const parts: string[] = [];
    let parent = container.parentId ? containersById.get(container.parentId) : undefined;
    // Bounded rather than trusting the data: the cycle check lives on the server, not in this cache.
    for (let depth = 0; parent && depth < 16; depth += 1) {
        parts.unshift(parent.title);
        parent = parent.parentId ? containersById.get(parent.parentId) : undefined;
    }
    return parts.join(" / ");
}

/** Going to a search hit's own place rather than choosing it: the browser lands there, box emptied. */
function goToResult(result: Result): void {
    term.value = "";
    goTo(result.id);
}

function activateResult(result: Result): void {
    if (result.selectable) {
        choose(result.id);
        return;
    }
    if (result.openable) {
        goToResult(result);
    }
}

// --- the keyboard -----------------------------------------------------------------------------

/**
 * Everything is driven from the text field, because that is where the caret is when the picker opens
 * and asking somebody to tab into a list to use their arrow keys is asking them to use the mouse.
 *
 * The two hierarchy keys are only live while the box is **empty**. Left and Backspace mean "up a
 * level" in every file dialog there is, and they mean "move the caret" and "delete a character" in
 * every text field there is; which one is meant is settled by whether there is any text to act on.
 */
const ids = computed<string[]>(() =>
    searching.value ? results.value.map((result) => result.id) : entries.value.map((entry) => entry.id)
);

function move(delta: number): void {
    const list = ids.value;
    if (list.length === 0) {
        return;
    }
    const at = active.value ? list.indexOf(active.value) : -1;
    const next = at < 0 ? (delta > 0 ? 0 : list.length - 1) : Math.min(Math.max(at + delta, 0), list.length - 1);
    active.value = list[next];
    root.value
        ?.querySelector(`[data-container-id="${CSS.escape(active.value)}"]`)
        ?.scrollIntoView({ block: "nearest" });
}

function activateActive(): void {
    const id = active.value;
    if (!id) {
        // Nothing picked out of the list, so the answer is the place itself — see the note at the top.
        confirm();
        return;
    }
    if (searching.value) {
        const result = results.value.find((entry) => entry.id === id);
        if (result) {
            activateResult(result);
        }
        return;
    }
    const container = entries.value.find((entry) => entry.id === id);
    if (container) {
        activate(container);
    }
}

function onKeydown(event: KeyboardEvent): void {
    switch (event.key) {
        case "ArrowDown":
            event.preventDefault();
            move(1);
            return;
        case "ArrowUp":
            event.preventDefault();
            move(-1);
            return;
        case "Enter":
            event.preventDefault();
            activateActive();
            return;
        case "Backspace":
        case "ArrowLeft":
            if (!searching.value && !atTop.value) {
                event.preventDefault();
                up();
            }
            return;
        case "ArrowRight": {
            if (searching.value || !active.value) {
                return;
            }
            const container = entries.value.find((entry) => entry.id === active.value);
            if (container && openable(container)) {
                event.preventDefault();
                open(container);
            }
            return;
        }
        default:
            return;
    }
}

function iconOf(container: { icon: string | null; type: string }): Component {
    return resolveIcon(container.icon ?? describeContainerType(container.type)?.icon);
}

const root = useTemplateRef<HTMLElement>("root");
const box = useTemplateRef<InstanceType<typeof Input>>("box");

defineExpose({
    focus: (): void => (box.value?.$el as HTMLInputElement | undefined)?.focus()
});
</script>

<template>
    <div ref="root" :class="cn('flex flex-col gap-2', fill && 'min-h-0 flex-1')">
        <Input
            ref="box"
            v-model="term"
            placeholder="Search, or browse below"
            aria-label="Search containers"
            data-testid="picker-input"
            @keydown="onKeydown"
        />

        <!--
            The path. Every crumb is a button, because the way back out of four levels should not be
            four presses of the same key — and the last one is the place the footer is offering, so it
            is drawn as the current one rather than as a link to where you already are.
        -->
        <nav
            v-if="!searching"
            class="flex min-w-0 items-center gap-0.5 overflow-x-auto text-xs whitespace-nowrap text-muted-foreground"
            aria-label="Path"
            data-testid="picker-path"
        >
            <Button
                variant="ghost"
                size="icon-sm"
                class="size-6 shrink-0"
                :disabled="atTop"
                aria-label="Up one level"
                data-testid="picker-up"
                @click="up"
            >
                <CornerLeftUp class="size-3.5" />
            </Button>
            <template v-for="(crumb, index) in path" :key="crumb.id ?? 'home'">
                <span v-if="index > 0" class="shrink-0 opacity-60">/</span>
                <button
                    type="button"
                    class="max-w-40 shrink-0 truncate rounded px-1 py-0.5 hover:bg-accent hover:text-accent-foreground"
                    :class="index === path.length - 1 && 'font-medium text-foreground'"
                    @click="goTo(crumb.id)"
                >
                    {{ crumb.title }}
                </button>
            </template>
        </nav>

        <ScrollArea
            :class="
                cn(
                    'rounded-md border',
                    // A fixed height, on purpose. The list is what changes as you walk the tree, and
                    // a box that resized with it would move the row under the pointer between one
                    // click and the next.
                    fill ? 'h-72' : 'h-56'
                )
            "
        >
            <!-- Browsing: one level, flat. -->
            <ul v-if="!searching" class="flex flex-col gap-0.5 p-1" data-testid="picker-list">
                <li v-for="entry in entries" :key="entry.id">
                    <div
                        :class="
                            cn('flex items-center gap-1 rounded-md pr-1 text-sm', active === entry.id && 'bg-accent/60')
                        "
                        @pointerenter="active = entry.id"
                    >
                        <button
                            type="button"
                            :class="
                                cn(
                                    'flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1 text-left',
                                    openable(entry) || selectable(entry)
                                        ? 'hover:bg-accent hover:text-accent-foreground'
                                        : 'cursor-default text-muted-foreground'
                                )
                            "
                            :disabled="!openable(entry) && !selectable(entry)"
                            data-slot="picker-option"
                            data-testid="picker-option"
                            :data-container-id="entry.id"
                            @click="activate(entry)"
                        >
                            <component :is="iconOf(subjectOf(entry))" class="size-4 shrink-0 text-muted-foreground" />
                            <span class="truncate">{{ subjectOf(entry).title || entry.title || "Untitled" }}</span>
                        </button>
                        <!-- What a place offers that a thing does not: going into it. Drawn even
                             though the row itself opens, so the row says which of the two it is. -->
                        <ChevronRight
                            v-if="openable(entry)"
                            class="size-4 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                        />
                    </div>
                </li>

                <li v-if="listPending" class="px-2 py-6 text-center text-sm text-muted-foreground">
                    <Loader2 class="mx-auto size-4 animate-spin" />
                </li>
                <li
                    v-else-if="entries.length === 0"
                    class="px-2 py-6 text-center text-sm text-muted-foreground"
                    data-testid="picker-empty"
                >
                    Nothing in here.
                </li>
            </ul>

            <!-- Searching. The index, which reaches into branches this browser has never listed. -->
            <ul v-else class="flex flex-col gap-0.5 p-1" data-testid="picker-results">
                <li v-for="result in results" :key="result.id">
                    <div
                        :class="cn('flex items-start gap-1 rounded-md pr-1', active === result.id && 'bg-accent/60')"
                        @pointerenter="active = result.id"
                    >
                        <button
                            type="button"
                            :class="
                                cn(
                                    'flex min-w-0 flex-1 items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm',
                                    result.selectable || result.openable
                                        ? 'hover:bg-accent hover:text-accent-foreground'
                                        : 'cursor-default text-muted-foreground'
                                )
                            "
                            :disabled="!result.selectable && !result.openable"
                            data-slot="picker-option"
                            data-testid="picker-option"
                            :data-container-id="result.id"
                            @click="activateResult(result)"
                        >
                            <component :is="iconOf(result)" class="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                            <span class="flex min-w-0 flex-col">
                                <span class="truncate font-medium">{{ result.title || "Untitled" }}</span>
                                <span v-if="result.path" class="truncate text-xs text-muted-foreground">
                                    {{ result.path }}
                                </span>
                                <SearchSnippet
                                    v-if="result.snippet"
                                    :text="result.snippet"
                                    class="line-clamp-1 text-xs text-muted-foreground"
                                />
                            </span>
                        </button>
                        <!-- A hit that is a place: this goes *to* it rather than choosing it, which
                             is the one thing the row's own click cannot also mean. -->
                        <Button
                            v-if="result.openable"
                            variant="ghost"
                            size="icon-sm"
                            class="mt-0.5 size-7 shrink-0 text-muted-foreground"
                            :aria-label="`Open ${result.title || 'this container'}`"
                            data-testid="picker-enter"
                            @click="goToResult(result)"
                        >
                            <ChevronRight class="size-4" />
                        </Button>
                    </div>
                </li>
                <li
                    v-if="results.length === 0 && status !== 'loading'"
                    class="px-2 py-6 text-center text-sm text-muted-foreground"
                    data-testid="picker-empty"
                >
                    Nothing matches.
                </li>
            </ul>
        </ScrollArea>

        <!--
            The place you are standing in, as an answer. Disabled rather than hidden when the caller
            will not take this type — a button that comes and goes as you walk is a button nobody
            learns.
        -->
        <div class="flex items-center gap-2">
            <p class="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                {{ searching ? "Enter picks the highlighted result" : "Enter chooses this folder" }}
            </p>
            <!-- Whatever the host wants beside it — the dialog's Cancel. In this row rather than a
                 footer of its own, so the box ends in one line of controls instead of two. -->
            <slot name="actions" />
            <Button size="sm" :disabled="!canConfirm" data-testid="picker-confirm" @click="confirm">
                Use “{{ currentName }}”
            </Button>
        </div>
    </div>
</template>
