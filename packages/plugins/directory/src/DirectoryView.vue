<script setup lang="ts">
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, ref } from "vue";
import TypeIcon from "./TypeIcon.vue";
import { createChildDirectory, loadChildren } from "./children";
import { canEdit } from "./permission";

/**
 * A directory's contents, in `full` and `embed` mode alike (Note.md §7.3). The single `ctx` prop is
 * the whole platform surface — there is no import of the shell and no ambient global.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const children = ref<Container[]>([]);
const status = ref<"loading" | "ready" | "failed">("loading");
const creating = ref(false);

const container = computed(() => props.ctx.container.value);
const title = computed(() => container.value.title.trim() || "Untitled");
const editable = computed(() => canEdit(props.ctx.permission.value));
// `embed` is a container rendered inside another one, which owns the heading and the chrome (§5).
const showChrome = computed(() => props.ctx.mode !== "embed");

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

// --- actions ------------------------------------------------------------------------------------

function open(child: Container): void {
    props.ctx.ui.open(child.id);
}

async function createDirectory(): Promise<void> {
    if (creating.value || !editable.value) {
        return;
    }
    creating.value = true;
    try {
        const created = await createChildDirectory(props.ctx);
        if (!created) {
            return;
        }
        // The list is reloaded rather than appended to: the server assigns the sort key, so where the
        // new row belongs is its answer to give, not ours to guess.
        await load();
        props.ctx.ui.open(created.id);
    } finally {
        creating.value = false;
    }
}
</script>

<template>
    <!-- `directory-view` is the handle the end-to-end suite uses to find this plugin's shadow root. -->
    <section class="directory" data-testid="directory-view">
        <header v-if="showChrome" class="directory-header">
            <h2 class="directory-title">{{ title }}</h2>
            <button
                v-if="editable"
                type="button"
                class="directory-button"
                :disabled="creating"
                data-testid="directory-create"
                @click="createDirectory"
            >
                New directory
            </button>
        </header>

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
            <button type="button" class="directory-button" @click="load">Try again</button>
        </div>

        <div v-else-if="children.length === 0" class="directory-notice" data-testid="directory-empty">
            <p class="directory-notice-title">Nothing in here yet</p>
            <p class="directory-notice-text">
                Directories hold other containers. Add one from the sidebar, or start with a directory.
            </p>
            <button
                v-if="editable"
                type="button"
                class="directory-button"
                :disabled="creating"
                @click="createDirectory"
            >
                New directory
            </button>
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
