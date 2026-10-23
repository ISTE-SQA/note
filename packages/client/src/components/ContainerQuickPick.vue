<script setup lang="ts">
import { ROW_GAP, rowBody } from "@/components/sidebar/flatten";
import { ensureIcons, resolveIcon } from "@/components/sidebar/icons";
import { ScrollArea } from "@note/ui/scroll-area";
import { cn } from "@note/ui/lib/utils";
import { matchTitle, scoreCandidates, splitPath, type Origin, type QuickPickCandidate } from "@/lib/quick-pick";
import {
    childrenOf,
    containersById,
    ensureChildren,
    homeContainer,
    isExpandable,
    loadRoots,
    levelPending,
    sharedRoots,
    topLevel,
    topLevelPending
} from "@/state/containers";
import { compact } from "@/state/compact";
import { isHiddenInTree } from "@/state/container-types";
import { createSearchController, describeContainerType, ensureContainerTypes } from "@/state/search";
import { shownUpdatedAt, type Container } from "@note/protocol";
import { ChevronRight, CornerDownLeft, Folder, Loader2, Search } from "@lucide/vue";
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef, watch, type Component } from "vue";

/**
 * Choosing a container: **one field, and a list under it** (§3.6).
 *
 * The shape is VS Code's quick open, and for its reasons. What was here before was a dialog — title,
 * description, a bordered list box, a breadcrumb strip, a footer with two buttons — for a question with
 * one answer, and it read as a form to fill in rather than as a thing to type at. Worse, it had *two*
 * modes with a visible seam: a browser while the box was empty, a result list once it was not, and
 * nothing in between. Somebody who knew the name typed it; somebody who knew the place clicked; nobody
 * could do both at once, which is what people actually do — "the spec, in this project".
 *
 * So there is one control and it is a text field:
 *
 *  - **The place lives in the field**, as breadcrumb chips before the caret, the way a path bar works.
 *    Walking in pushes a chip and empties the text; Backspace on an empty field pops one. The list
 *    below is always the answer to "what is here, matching what I have typed".
 *  - **Typing a `/` walks.** `proj/spec` means "into the best match for proj, then search for spec",
 *    which is the same gesture as a path in a terminal and needs no mouse at all.
 *  - **What is here comes first.** Ranking is in `lib/quick-pick.ts`: how well the words match, plus a
 *    bonus for being in the folder you are standing in, so "the spec in this project" beats a
 *    better-spelled spec three branches away — and an exact title match still wins from anywhere.
 *  - **The folder itself is a row**, not a button in a footer. "Use this folder" is an answer to the
 *    question the picker is asking, so it belongs in the list of answers, at the top where Enter finds
 *    it before anything is highlighted.
 *
 * The host decides how it floats — a panel under the trigger, or a quick-open box near the top of the
 * window — and this component draws no border of its own so that either can.
 */
const props = withDefaults(
    defineProps<{
        /** Types that may be chosen. Others are still listed and still opened — they are the way in. */
        types?: string[];
        /**
         * `panel` is the quick-open box, `inline` the shorter one inside a filter pill's popover, and
         * `fill` takes whatever height its host gives it — the phone's keyboard panel.
         */
        variant?: "panel" | "inline" | "fill";
        placeholder?: string;
    }>(),
    { types: undefined, variant: "panel", placeholder: "Search containers, or type a path" }
);

const emit = defineEmits<{ pick: [containerId: string]; close: [] }>();

const controller = createSearchController({ limit: 25 });
const { hits, status } = controller;

/** What is in the field, path and all. The search term is the part after the last `/`. */
const text = ref("");
/** Where the picker is standing. `undefined` is the top level: home's children, plus any shared root. */
const folder = ref<string | undefined>(undefined);
/** The row the keyboard is on, by row key. Untouched by the pointer, which has its own hover. */
const active = ref<string>();

const query = computed(() => splitPath(text.value).query);
const searching = computed(() => query.value.trim().length > 0);

onMounted(() => {
    ensureIcons();
    void ensureContainerTypes();
    void loadRoots();
    // The types the caller will accept are the index's `type` filter as well as this list's rule, so
    // a search cannot offer what a browse would refuse.
    controller.filters.types = [...(props.types ?? [])];
});

onBeforeUnmount(() => controller.dispose());

// And kept so: a caller whose list is the loaded plugins' (the share dialog's) grows it as each plugin
// arrives, and a filter copied once at mount searched only the types that had loaded by then.
watch(
    () => (props.types ?? []).join(","),
    () => (controller.filters.types = [...(props.types ?? [])])
);

// The index is asked about the words only. Whether a hit is *here* is decided below, from the path it
// comes back with, so that one query answers both halves of the list.
watch(query, (value) => (controller.term.value = value));

/**
 * A **link** is a second name for a container somewhere else (§2.3), so both questions this component
 * asks — may it be chosen, may it be opened — are questions about the target.
 */
function subjectOf(container: Container): Container {
    return (container.linkTo ? containersById.get(container.linkTo) : undefined) ?? container;
}

function selectable(type: string): boolean {
    return !props.types || props.types.length === 0 || props.types.includes(type);
}

// --- where we are -------------------------------------------------------------------------------

const current = computed<Container | undefined>(() =>
    folder.value ? containersById.get(folder.value) : homeContainer.value
);
const currentName = computed(() => (folder.value ? (current.value?.title ?? "this folder") : "Home"));
const canConfirm = computed(() => current.value !== undefined && selectable(current.value.type));

interface Crumb {
    /** `undefined` is the top level, which is not a row anywhere and so has no id to click. */
    id: string | undefined;
    title: string;
}

/**
 * The path, from the top level down to here — walked through the cache, because every folder on it was
 * entered from the one above. A jump from a search result is the exception: its ancestors may never
 * have been listed, and the walk simply stops.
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

/** Deep paths keep their ends: the root, an ellipsis, and the two the person is working in. */
const crumbs = computed<(Crumb | "gap")[]>(() => {
    const all = path.value;
    return all.length <= 4 ? all : [all[0], "gap", ...all.slice(-2)];
});

/** In the tree's order and without what the tree hides, so a folder reads here as it does in the sidebar. */
const children = computed<Container[]>(() =>
    (folder.value ? childrenOf(folder.value) : [...topLevel.value, ...sharedRoots.value]).filter(
        (child) => !isHiddenInTree(child)
    )
);

const listPending = computed(() =>
    folder.value ? levelPending(folder.value) && children.value.length === 0 : topLevelPending.value
);

function goTo(containerId: string | undefined): void {
    folder.value = containerId;
    active.value = undefined;
    if (containerId) {
        void ensureChildren(containerId);
    }
    const viewport = root.value?.querySelector("[data-slot=scroll-area-viewport]");
    if (viewport) {
        viewport.scrollTop = 0;
    }
}

/** Into a folder: the chip strip grows, the text empties, and the list is that folder's. */
function enter(containerId: string): void {
    text.value = "";
    goTo(containerId);
}

function up(): void {
    const parent = folder.value ? containersById.get(folder.value)?.parentId : undefined;
    goTo(parent && parent !== homeContainer.value?.id ? parent : undefined);
}

// --- what is in the list ------------------------------------------------------------------------

/** One row: everything the template needs, and everything the scorer wants to know. */
interface Row extends QuickPickCandidate {
    key: string;
    icon: string | null;
    type: string;
    /** The chain of titles above it, for telling two containers with one name apart. */
    where: string;
    /** A container of containers with no view of its own: a folder. It is walked into, never picked
     *  by a click — see {@link activate}. */
    place: boolean;
    openable: boolean;
    selectable: boolean;
    snippet?: string;
    /** Which characters of the title the query explains. */
    ranges: [number, number][];
}

function originOf(parentId: string | null | undefined, ancestors: string[]): Origin {
    const scope = folder.value ?? homeContainer.value?.id;
    if (!scope) {
        // At the top level with no home yet: everything the tree has is "here" in the only sense
        // available, and the bonus would otherwise apply to nothing at all.
        return parentId ? "elsewhere" : "here";
    }
    if (parentId === scope) {
        return "here";
    }
    return ancestors.includes(scope) ? "below" : "elsewhere";
}

/** The chain of ancestor ids above a container, from the cache. Bounded: cycles are the server's job. */
function ancestorsOf(container: Container): string[] {
    const ids: string[] = [];
    let parent: string | null | undefined = container.parentId;
    for (let depth = 0; parent && depth < 16; depth += 1) {
        ids.push(parent);
        parent = containersById.get(parent)?.parentId;
    }
    return ids;
}

function pathOf(container: Container): string {
    const titles: string[] = [];
    let parent = container.parentId ? containersById.get(container.parentId) : undefined;
    for (let depth = 0; parent && depth < 16; depth += 1) {
        titles.unshift(parent.title);
        parent = parent.parentId ? containersById.get(parent.parentId) : undefined;
    }
    return titles.join(" / ");
}

/**
 * Whether a type is pure structure (`ContainerTypeDescriptor.structural`) — a directory, as against a
 * document that happens to have sections under it. The two behave differently under a click, so the
 * question is asked of the type catalogue rather than of whether the container has children.
 */
function isPlace(type: string): boolean {
    return describeContainerType(type)?.structural ?? false;
}

function rowOf(container: Container, origin: Origin): Row {
    const subject = subjectOf(container);
    const place = isPlace(subject.type);
    return {
        id: subject.id,
        key: container.id,
        title: subject.title || container.title || "Untitled",
        icon: subject.icon,
        type: subject.type,
        where: pathOf(container),
        origin,
        // What a person means by "the one I was just in": for anything mirrored that is when it was
        // last said or edited upstream, not when a sync pass wrote the row (ADR 0184).
        updatedAt: shownUpdatedAt(container),
        place,
        // A folder is worth going into even when it is empty: standing in it is how it gets chosen.
        openable: place || isExpandable(subject),
        selectable: selectable(subject.type),
        ranges: []
    };
}

/**
 * Everything that could answer, before scoring: what is in this folder, what the index found, and what
 * the loaded tree matches by title.
 *
 * The third source is not redundant. Indexing is asynchronous, so a container created a moment ago is
 * findable in the tree before it is findable in the index — and the cache answers before the debounce
 * has even fired, which is the difference between a list that appears and a list that arrives.
 */
const candidates = computed<Row[]>(() => {
    const rows = new Map<string, Row>();
    for (const child of children.value) {
        rows.set(child.id, rowOf(child, "here"));
    }
    if (!searching.value) {
        return [...rows.values()];
    }

    for (const hit of hits.value) {
        if (rows.has(hit.containerId)) {
            continue;
        }
        const ancestors = hit.path.map((entry) => entry.id);
        rows.set(hit.containerId, {
            id: hit.containerId,
            key: hit.containerId,
            title: hit.title || "Untitled",
            icon: hit.icon,
            type: hit.type,
            where: hit.path.map((entry) => entry.title).join(" / "),
            origin: originOf(ancestors.at(-1), ancestors),
            updatedAt: hit.updatedAt,
            rank: hit.rank,
            // The index matched something; the scorer decides whether the title explains it.
            matchedBody: matchTitle(query.value, hit.title) === undefined,
            place: isPlace(hit.type),
            openable:
                isPlace(hit.type) ||
                isExpandable(containersById.get(hit.containerId) ?? ({ type: hit.type } as Container)),
            selectable: selectable(hit.type),
            snippet: hit.snippet,
            ranges: []
        });
    }

    for (const container of containersById.values()) {
        if (!rows.has(container.id)) {
            rows.set(container.id, rowOf(container, originOf(container.parentId, ancestorsOf(container))));
        }
    }
    return [...rows.values()];
});

const scored = computed<Row[]>(() =>
    // Browsing is the whole folder, as the tree shows it; only a search is cut to its best answers.
    scoreCandidates(candidates.value, query.value)
        .slice(0, searching.value ? 60 : undefined)
        .map((entry) => ({ ...entry.candidate, ranges: entry.ranges }))
);

/** The three places, in order, each with the heading it gets when there is anything else beside it. */
const sections = computed(() => {
    const groups: { key: Origin; heading: string; rows: Row[] }[] = [
        { key: "here", heading: `In ${currentName.value}`, rows: [] },
        { key: "below", heading: `Below ${currentName.value}`, rows: [] },
        { key: "elsewhere", heading: "Everywhere else", rows: [] }
    ];
    for (const row of scored.value) {
        groups.find((group) => group.key === row.origin)?.rows.push(row);
    }
    return groups.filter((group) => group.rows.length > 0);
});

/** Every row the keyboard can land on, in the order they are drawn. `use` is the folder itself. */
const keys = computed<string[]>(() => [
    ...(canConfirm.value ? ["use"] : []),
    ...sections.value.flatMap((section) => section.rows.map((row) => row.key))
]);

watch(keys, (list) => {
    if (active.value && !list.includes(active.value)) {
        active.value = undefined;
    }
});

const empty = computed(() => !listPending.value && scored.value.length === 0);

// --- what a row does ----------------------------------------------------------------------------

function choose(containerId: string): void {
    emit("pick", containerId);
}

/**
 * A click on a row, and what Enter does to the highlighted one: **a place is gone into, and anything
 * else is picked**.
 *
 * A **folder is never chosen by clicking it**, even when the caller is asking for a folder. Clicking a
 * folder means "look in here" everywhere else in this product — in the sidebar, in a directory listing
 * — and a picker where it silently means "this one, done" answers a question the user was still in the
 * middle of asking. Choosing one works the same way at every level, the top included: walk in, and
 * press the row that names where you are.
 *
 * "Folder" here is `structural` from the type catalogue, not "has children". A document with sections
 * under it is a thing, not a place: a click picks it, and its chevron is what looks inside.
 */
function activate(row: Row): void {
    if (row.place) {
        enter(row.id);
        return;
    }
    if (row.selectable) {
        choose(row.id);
        return;
    }
    if (row.openable) {
        enter(row.id);
    }
}

function confirm(): void {
    if (canConfirm.value && current.value) {
        choose(current.value.id);
    }
}

function act(key: string): void {
    if (key === "use") {
        confirm();
        return;
    }
    const row = scored.value.find((entry) => entry.key === key);
    if (row) {
        activate(row);
    }
}

// --- the keyboard -------------------------------------------------------------------------------

function move(delta: number): void {
    const list = keys.value;
    if (list.length === 0) {
        return;
    }
    const at = active.value ? list.indexOf(active.value) : -1;
    const next = at < 0 ? (delta > 0 ? 0 : list.length - 1) : Math.min(Math.max(at + delta, 0), list.length - 1);
    active.value = list[next];
    root.value?.querySelector(`[data-row="${CSS.escape(active.value)}"]`)?.scrollIntoView({ block: "nearest" });
}

/** The row Enter acts on: the highlighted one, or the first, which is what the list is sorted for. */
const chosen = computed(() => active.value ?? keys.value[0]);

/**
 * `/` walks. Typing it takes the best match for what was in front of it and goes in — so `pro/` is
 * "into Projects", and the field is a path again rather than a query with a slash in it.
 *
 * **A slash typed before the folder has answered waits for the answer.** Entering a folder asks for
 * its children, and somebody typing a path does not pause between segments: `Tests/Place/` arrives
 * with the listing of `Tests` still on its way, and a walk that judged the second slash against an
 * empty list swallowed it — the field then read `Place`, a query, and the reader was left standing one
 * level short of where they had typed themselves. So while the listing is pending the slash stays,
 * and it is judged again the moment the folder has something to say. Only a folder that has answered
 * and has nothing that matches gives the slash back as a keystroke to be undone.
 */
watch(text, (value) => {
    if (value.endsWith("/")) {
        walk(value);
    }
});

watch(listPending, (pending) => {
    if (!pending && text.value.endsWith("/")) {
        walk(text.value);
    }
});

function walk(value: string): void {
    const { segments } = splitPath(value);
    const last = segments.at(-1);
    const target = last
        ? scored.value.find((row) => row.openable && matchTitle(last, row.title))
        : // A leading `/` on its own means the top: the same gesture as a filesystem path.
          undefined;
    if (target) {
        enter(target.id);
    } else if (!last) {
        text.value = "";
        goTo(undefined);
    } else if (!listPending.value) {
        // Nothing to go into: leave the slash alone rather than swallowing a keystroke silently.
        text.value = value.slice(0, -1);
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
            if (chosen.value) {
                act(chosen.value);
            } else {
                confirm();
            }
            return;
        case "Tab":
        case "ArrowRight": {
            // Right only means "go in" at the end of the text, where it is not a caret movement.
            const input = event.target as HTMLInputElement;
            if (event.key === "ArrowRight" && input.selectionStart !== text.value.length) {
                return;
            }
            const row = scored.value.find((entry) => entry.key === chosen.value);
            if (row?.openable) {
                event.preventDefault();
                enter(row.id);
            }
            return;
        }
        case "Backspace":
        case "ArrowLeft":
            // Only while the field is empty: otherwise these are the two things a text field owes.
            if (text.value === "" && folder.value !== undefined) {
                event.preventDefault();
                up();
            }
            return;
        default:
            return;
    }
}

function iconOf(row: { icon: string | null; type: string }): Component {
    return resolveIcon(row.icon ?? describeContainerType(row.type)?.icon);
}

/** The title, split into the parts the query explains and the parts it does not. */
function segmentsOf(row: Row): { text: string; hit: boolean }[] {
    if (row.ranges.length === 0) {
        return [{ text: row.title, hit: false }];
    }
    const parts: { text: string; hit: boolean }[] = [];
    let at = 0;
    for (const [start, end] of row.ranges) {
        if (start > at) {
            parts.push({ text: row.title.slice(at, start), hit: false });
        }
        parts.push({ text: row.title.slice(start, end), hit: true });
        at = end;
    }
    if (at < row.title.length) {
        parts.push({ text: row.title.slice(at), hit: false });
    }
    return parts;
}

/**
 * **On a phone a row is the tree's row** (2026-10-23). The picker is the tree asked a question — the
 * same containers, in the same order, with the same glyphs — and on the phone it was still drawn at
 * the desktop's 32px while the Browse tab beside it had grown to 44 (`flatten.ts`, `rowBody`). The
 * share sheet and the keyboard's embed panel are both things a thumb aims at, so the picker reads the
 * tree's geometry rather than restating it: one `compact`, one `rowBody`, one `ROW_GAP`. The desktop
 * keeps its denser list, which is a quick-open box driven by the keyboard.
 */
const rowStyle = computed(() => (compact.value ? { minHeight: `${rowBody.value}px` } : undefined));
const listStyle = computed(() => (compact.value ? { rowGap: `${ROW_GAP}px` } : undefined));

/**
 * The highlight follows a **mouse**, not a finger. A touch fires `pointerenter` too, so on the phone
 * the last row a finger crossed stayed lit as "what Enter picks" after the finger had gone — a stale
 * selection on a screen that has no hover to explain it.
 */
function hover(event: PointerEvent, key: string): void {
    if (event.pointerType === "mouse") {
        active.value = key;
    }
}

const root = useTemplateRef<HTMLElement>("root");
const box = useTemplateRef<HTMLInputElement>("box");

defineExpose({ focus: (): void => box.value?.focus() });
</script>

<template>
    <div
        ref="root"
        :class="cn('flex min-h-0 flex-col', variant === 'fill' && 'flex-1')"
        data-slot="container-quick-pick"
    >
        <!--
            The field, with the place in it. Clicking the wrapper focuses the input, because the whole
            strip reads as one control and half of it is chips.
        -->
        <div
            class="flex min-h-11 shrink-0 flex-wrap items-center gap-x-1 gap-y-1 border-b px-3 py-2"
            @click="box?.focus()"
        >
            <Search class="size-4 shrink-0 opacity-50" aria-hidden="true" />
            <nav
                class="flex min-w-0 items-center gap-0.5 text-xs text-muted-foreground"
                aria-label="Path"
                data-testid="picker-path"
            >
                <template v-for="(crumb, index) in crumbs" :key="index">
                    <span v-if="index > 0" class="shrink-0 opacity-50">/</span>
                    <span v-if="crumb === 'gap'" class="shrink-0 opacity-50">…</span>
                    <button
                        v-else
                        type="button"
                        :class="
                            cn(
                                'max-w-32 shrink-0 truncate rounded px-1 py-0.5 hover:bg-accent hover:text-accent-foreground',
                                compact && 'px-1.5 py-1 text-sm',
                                index === crumbs.length - 1 && 'font-medium text-foreground'
                            )
                        "
                        @click.stop="goTo(crumb.id)"
                    >
                        {{ crumb.title }}
                    </button>
                </template>
                <span class="shrink-0 opacity-50">/</span>
            </nav>
            <input
                ref="box"
                v-model="text"
                type="text"
                role="combobox"
                aria-expanded="true"
                aria-controls="quick-pick-list"
                :aria-activedescendant="chosen ? `quick-pick-${chosen}` : undefined"
                autocomplete="off"
                spellcheck="false"
                :placeholder="placeholder"
                aria-label="Search containers"
                data-testid="picker-input"
                data-autofocus
                class="min-w-32 flex-1 bg-transparent text-sm outline-hidden placeholder:text-muted-foreground"
                @keydown="onKeydown"
            />
            <Loader2 v-if="status === 'loading'" class="size-4 shrink-0 animate-spin text-muted-foreground" />
        </div>

        <!--
            The cap is on the *viewport*, not on the ScrollArea around it. The viewport is `size-full`,
            so a `max-height` on the root leaves it resolving 100% against an auto height — it grows to
            its content and spills out through a root whose overflow is visible, which drew rows over
            the hint strip and left the last of them unreachable. Capping the scrolling element itself
            lets the box grow with the list until it is full, and scroll after that.
        -->
        <ScrollArea
            :class="
                cn(
                    'min-h-0',
                    variant === 'fill'
                        ? 'flex-1'
                        : variant === 'panel'
                          ? '[&>[data-slot=scroll-area-viewport]]:max-h-[min(26rem,55vh)]'
                          : '[&>[data-slot=scroll-area-viewport]]:max-h-72'
                )
            "
        >
            <ul
                id="quick-pick-list"
                role="listbox"
                class="flex flex-col p-1.5"
                :style="listStyle"
                data-testid="picker-list"
            >
                <!--
                    The folder itself, as the first answer. It is what the picker is standing in, so it
                    is what Enter means before anything has been highlighted — and it replaces the
                    footer button that used to make this look like a form.
                -->
                <li
                    v-if="canConfirm"
                    :id="'quick-pick-use'"
                    role="option"
                    :aria-selected="chosen === 'use'"
                    :data-row="'use'"
                >
                    <button
                        type="button"
                        :class="
                            cn(
                                'flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm',
                                chosen === 'use' ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/60'
                            )
                        "
                        :style="rowStyle"
                        data-testid="picker-confirm"
                        @pointerenter="hover($event, 'use')"
                        @click="confirm"
                    >
                        <Folder class="size-4 shrink-0 text-brand" />
                        <span class="min-w-0 flex-1 truncate">
                            Use <span class="font-medium">“{{ currentName }}”</span>
                        </span>
                        <CornerDownLeft v-if="chosen === 'use'" class="note-key-hint size-3.5 shrink-0 opacity-50" />
                    </button>
                </li>

                <template v-for="section in sections" :key="section.key">
                    <li
                        v-if="sections.length > 1 || section.key !== 'here'"
                        class="px-2 pt-2 pb-1 text-[0.6875rem] font-medium tracking-wide text-muted-foreground uppercase"
                        aria-hidden="true"
                    >
                        {{ section.heading }}
                    </li>
                    <li
                        v-for="row in section.rows"
                        :id="`quick-pick-${row.key}`"
                        :key="row.key"
                        role="option"
                        :aria-selected="chosen === row.key"
                        :data-row="row.key"
                    >
                        <div
                            :class="
                                cn(
                                    'flex items-center gap-1 rounded-md',
                                    chosen === row.key && 'bg-accent text-accent-foreground'
                                )
                            "
                            @pointerenter="hover($event, row.key)"
                        >
                            <button
                                type="button"
                                :class="
                                    cn(
                                        'flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm',
                                        !row.selectable && !row.openable && 'cursor-default text-muted-foreground'
                                    )
                                "
                                :disabled="!row.selectable && !row.openable"
                                :style="rowStyle"
                                data-slot="picker-option"
                                data-testid="picker-option"
                                :data-container-id="row.id"
                                @click="activate(row)"
                            >
                                <component :is="iconOf(row)" class="size-4 shrink-0 text-muted-foreground" />
                                <span class="flex min-w-0 flex-1 flex-col">
                                    <span class="truncate">
                                        <!-- Why this row is in the list, said in the row. -->
                                        <span
                                            v-for="(part, index) in segmentsOf(row)"
                                            :key="index"
                                            :class="part.hit && 'font-semibold text-brand'"
                                            >{{ part.text }}</span
                                        >
                                    </span>
                                    <span
                                        v-if="row.where && row.origin !== 'here'"
                                        class="truncate text-xs text-muted-foreground"
                                    >
                                        {{ row.where }}
                                    </span>
                                </span>
                            </button>
                            <!-- The one thing the row's own click cannot also mean: go *into* it. -->
                            <button
                                v-if="row.openable"
                                type="button"
                                :class="
                                    cn(
                                        'flex shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-accent-foreground',
                                        // A thumb's square on the phone, as the tree's chevron reaches the row's height.
                                        compact ? 'size-11 rounded-md' : 'mr-1 size-6'
                                    )
                                "
                                :aria-label="`Open ${row.title}`"
                                data-testid="picker-enter"
                                @click.stop="enter(row.id)"
                            >
                                <ChevronRight class="size-4" />
                            </button>
                        </div>
                    </li>
                </template>

                <li v-if="listPending" class="px-2 py-6 text-center">
                    <Loader2 class="mx-auto size-4 animate-spin text-muted-foreground" />
                </li>
                <li
                    v-else-if="empty"
                    class="px-2 py-6 text-center text-sm text-muted-foreground select-none"
                    data-testid="picker-empty"
                >
                    {{ searching ? "Nothing matches." : "Nothing in here." }}
                </li>
            </ul>
        </ScrollArea>

        <div
            v-if="variant !== 'fill'"
            class="note-key-hint flex shrink-0 select-none items-center gap-3 border-t px-3 py-1.5 text-[0.6875rem] text-muted-foreground"
            aria-hidden="true"
        >
            <span class="flex items-center gap-1"><CornerDownLeft class="size-3" /> choose</span>
            <span>↑↓ move</span>
            <span>→ open</span>
            <span v-if="folder">⌫ up</span>
            <span class="ml-auto hidden sm:inline">type <code class="font-mono">name/</code> to walk in</span>
        </div>
    </div>
</template>
