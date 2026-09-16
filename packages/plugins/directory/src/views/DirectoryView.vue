<script setup lang="ts">
import { ContainerList, usePagedChildren } from "@note/ui/container-list";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed } from "vue";
import { loadChildPage } from "../lib/children";

/**
 * A directory's contents (Note.md §7.3). The single `ctx` prop is the whole platform surface — there
 * is no import of the shell and no ambient global.
 *
 * **One listing, two places.** It is the thing somebody drops into a document to show what is inside
 * a place, and it is the pane a directory opens as when it is double-clicked in the tree. Those are
 * the same question — what is in here — so they are the same component, and the mode changes the
 * padding and nothing else.
 *
 * Opening a directory at all is new: `structural: true` means the *row* expands rather than opens,
 * which is right for a single click and was taken to mean a place could never be looked at. It can;
 * a folder is a thing you point at, and this is what is behind it.
 *
 * **The listing itself is `@note/ui`'s** (ADR 0026). The platform draws the same screen for a
 * structural container whose plugin has no view of its own — a wiki category, a calendar's month —
 * and one of the two was going to be a copy of the other. What is left here is the part that is
 * genuinely this plugin's: which door it reaches the platform through, and what a row opens.
 *
 * No chrome of its own either way: no heading, no "new directory" button. In an embed the container
 * that quotes it owns the heading (§5); in a pane the tab is the heading. Creating things is the
 * tree's job, where the tree is.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const windowed = computed(() => props.ctx.mode === "full");

const { items, status, query, sort, direction, busy, hasMore, loadMore, reload, dispose } = usePagedChildren(
    // `scheduleReload` is what a change nudge does, and the copy-first read behind this asks for the
    // same thing when the platform's listing turns out to differ from this machine's (ADR 0173).
    (options) => loadChildPage(props.ctx, { ...options, onUpdate: scheduleReload }),
    {
        onError: (error) => props.ctx.log.warn("could not list the directory's children", { error: String(error) }),
        resolveLinks: (ids) => props.ctx.containers.many(ids)
    }
);

/**
 * How many rows an embed draws before it says how many more there are and offers to open the rest.
 *
 * An embed has no height of its own — it is as tall as its content, inside somebody else's document —
 * so it cannot window. It used to take the whole listing instead, every page, which for a folder of a
 * few thousand things put a few thousand rows into the document quoting it. The first page is still
 * fetched whole, so the count under the rows is exact up to a page; the directory itself, opened, is
 * where all of it is.
 */
const EMBED_ROWS = 50;

function openAll(): void {
    props.ctx.ui.open(props.ctx.containerId, { exact: true });
}

// --- staying live -------------------------------------------------------------------------------

/**
 * `onChanged` fires for every container the user can see, including ones created in another tab, and
 * a single drag can produce several events in a row. Reloading is coalesced into one trailing call
 * so a burst costs one request, and the timer is cleared on dispose — a reload that lands after the
 * instance is gone would write into a component nobody is looking at.
 */
let reloadTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleReload(): void {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => void reload(), 50);
}

function affectsThisDirectory(event: { containerId: string; parentId: string | null }): boolean {
    return (
        event.parentId === props.ctx.containerId ||
        event.containerId === props.ctx.containerId ||
        items.value.some((child) => child.id === event.containerId)
    );
}

const unsubscribe = props.ctx.containers.onChanged((event) => {
    if (affectsThisDirectory(event)) {
        scheduleReload();
    }
});

props.ctx.onDispose(() => {
    clearTimeout(reloadTimer);
    unsubscribe();
    dispose();
});

/**
 * Opening a child from here means whatever the shell says it means: a tab for a document, and — if
 * the child is itself structural — revealing it in the tree. The plugin does not need to know which.
 */
function open(child: Container): void {
    props.ctx.ui.open(child.id);
}
</script>

<template>
    <!--
        `directory-view` is the handle the end-to-end suite uses to find this plugin's shadow root.

        As a whole pane the section is given a height and has to use it — and scroll on its own,
        because a folder with two hundred things in it is a listing, not a page that grows. An embed
        sizes to its content inside somebody else's document and does neither.
    -->
    <section
        class="flex flex-col bg-background text-foreground data-[mode=full]:h-full data-[mode=full]:min-h-0"
        :data-mode="ctx.mode"
        data-testid="directory-view"
    >
        <ContainerList
            v-model:query="query"
            v-model:sort="sort"
            v-model:direction="direction"
            :class="windowed && 'h-full'"
            :items="items"
            :status="status"
            :windowed="windowed"
            :has-more="hasMore"
            :busy="busy"
            :limit="windowed ? undefined : EMBED_ROWS"
            search-placeholder="Search this directory"
            empty-title="Nothing in here yet"
            empty-hint="Directories hold other containers. Add one from the sidebar."
            @open="open"
            @more="loadMore"
            @retry="reload"
            @open-all="openAll"
        >
            <!--
                The shell's glyph for the child, not a shape of this plugin's own: a listing that drew
                a folder and a page would rename every calendar, mail account and drawing in it to
                "file". `ui.containerIcon` is the sidebar's chain, so a row here and the same row in
                the tree are the same picture.
            -->
            <template #icon="{ item }">
                <component
                    :is="ctx.ui.containerIcon(item)"
                    class="size-4 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                />
            </template>
        </ContainerList>
    </section>
</template>
