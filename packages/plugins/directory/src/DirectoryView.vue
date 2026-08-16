<script setup lang="ts">
import { Button } from "@note/ui/button";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { ref } from "vue";
import TypeIcon from "./TypeIcon.vue";
import { loadChildren } from "./children";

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
 * No chrome of its own either way: no heading, no "new directory" button. In an embed the container
 * that quotes it owns the heading (§5); in a pane the tab is the heading. Creating things is the
 * tree's job, where the tree is.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const children = ref<Container[]>([]);
const status = ref<"loading" | "ready" | "failed">("loading");

async function load(): Promise<void> {
    try {
        children.value = await loadChildren(props.ctx);
        status.value = "ready";
    } catch (error) {
        status.value = "failed";
        props.ctx.log.warn("could not list the directory's children", { error: String(error) });
    }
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
    reloadTimer = setTimeout(() => void load(), 50);
}

function affectsThisDirectory(event: { containerId: string; parentId: string | null }): boolean {
    return (
        event.parentId === props.ctx.containerId ||
        event.containerId === props.ctx.containerId ||
        children.value.some((child) => child.id === event.containerId)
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
});

void load();

/**
 * Opening a child from here means whatever the shell says it means: a tab for a document, and — if
 * the child is itself structural — revealing it in the tree. The plugin does not need to know which.
 */
function open(child: Container): void {
    props.ctx.ui.open(child.id);
}
</script>

<template>
    <!-- `directory-view` is the handle the end-to-end suite uses to find this plugin's shadow root. -->
    <section class="directory" :data-mode="ctx.mode" data-testid="directory-view">
        <!--
            The placeholders are the same height as the rows they stand in for, so the list does not
            jump when the real children arrive — the point of a loading state is that nothing moves.
        -->
        <ul v-if="status === 'loading'" class="directory-list" aria-busy="true" aria-label="Loading contents">
            <li v-for="placeholder in 3" :key="placeholder" class="directory-row directory-row--placeholder">
                <span class="directory-skeleton directory-skeleton--icon" />
                <span class="directory-skeleton directory-skeleton--title" />
            </li>
        </ul>

        <div v-else-if="status === 'failed'" class="directory-notice" data-testid="directory-error">
            <p class="directory-notice-text">This directory's contents could not be loaded.</p>
            <Button variant="outline" size="sm" type="button" @click="load">Try again</Button>
        </div>

        <div v-else-if="children.length === 0" class="directory-notice" data-testid="directory-empty">
            <p class="directory-notice-title">Nothing in here yet</p>
            <p class="directory-notice-text">Directories hold other containers. Add one from the sidebar.</p>
        </div>

        <ul v-else class="directory-list" data-testid="directory-children">
            <li v-for="child in children" :key="child.id">
                <button
                    type="button"
                    class="directory-row"
                    :data-container-id="child.id"
                    :data-container-type="child.type"
                    @click="open(child)"
                >
                    <TypeIcon :kind="child.type === 'directory' ? 'directory' : 'other'" />
                    <span class="directory-row-title">{{ child.title.trim() || "Untitled" }}</span>
                    <span class="directory-row-type">{{ child.type }}</span>
                </button>
            </li>
        </ul>
    </section>
</template>
