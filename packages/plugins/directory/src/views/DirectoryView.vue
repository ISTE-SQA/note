<script setup lang="ts">
import { Button } from "@note/ui/button";
import { ScrollArea } from "@note/ui/scroll-area";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { ref } from "vue";
import { loadChildren } from "../lib/children";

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

// --- the chrome ---------------------------------------------------------------------------------

/**
 * The two class strings that appear more than once, named rather than repeated — a list that is
 * `gap-0.5` in one branch and `gap-1` in the other is the drift this plugin's stylesheet used to
 * prevent by having one selector.
 *
 * The list is capped in a pane for the same reason a document's column is: a row of
 * "Untitled · document" stretched across a 2000px screen is two words and a desert. It reads
 * `data-mode` from its own element, which is why the attribute is bound on the lists and not only on
 * the section around them.
 */
const list = "flex flex-col gap-0.5 data-[mode=full]:max-w-4xl";

/** Rows and their loading placeholders are the same height, so nothing moves when the names arrive. */
const row = "flex h-9 w-full items-center gap-2 rounded-md px-2 text-left";
</script>

<template>
    <!--
        `directory-view` is the handle the end-to-end suite uses to find this plugin's shadow root.

        As a whole pane the section is given a height and has to use it — and scroll on its own,
        because a folder with two hundred things in it is a listing, not a page that grows. An embed
        sizes to its content inside somebody else's document and does neither.

        One `ScrollArea` covers both, with no branch: given a height it fills it and draws a bar,
        and given none it is as tall as the listing and never shows one. The padding is on the
        content and not on the component, so the bar runs the full height of the pane rather than
        stopping short of it, and the last row still has room underneath.
    -->
    <section
        class="flex flex-col bg-background text-foreground data-[mode=full]:h-full data-[mode=full]:min-h-0"
        :data-mode="ctx.mode"
        data-testid="directory-view"
    >
        <ScrollArea class="min-h-0 flex-1">
            <div class="flex flex-col gap-3 p-4" :class="ctx.mode === 'full' && 'px-6 py-5'">
                <ul
                    v-if="status === 'loading'"
                    :class="list"
                    :data-mode="ctx.mode"
                    aria-busy="true"
                    aria-label="Loading contents"
                >
                    <li v-for="placeholder in 3" :key="placeholder" :class="row">
                        <!--
                    Deliberately not animated: three pulsing bars for a list that usually loads in one
                    frame is more distracting than the wait it covers.
                -->
                        <span class="size-4 rounded-sm bg-muted" />
                        <span class="h-3 w-2/5 rounded-sm bg-muted" />
                    </li>
                </ul>

                <div
                    v-else-if="status === 'failed'"
                    class="flex flex-col items-start gap-2 rounded-lg border border-dashed border-border px-4 py-6"
                    data-testid="directory-error"
                >
                    <p class="text-sm text-muted-foreground">This directory's contents could not be loaded.</p>
                    <Button variant="outline" size="sm" type="button" @click="load">Try again</Button>
                </div>

                <div
                    v-else-if="children.length === 0"
                    class="flex flex-col items-start gap-2 rounded-lg border border-dashed border-border px-4 py-6"
                    data-testid="directory-empty"
                >
                    <p class="font-semibold">Nothing in here yet</p>
                    <p class="text-sm text-muted-foreground">
                        Directories hold other containers. Add one from the sidebar.
                    </p>
                </div>

                <ul v-else :class="list" :data-mode="ctx.mode" data-testid="directory-children">
                    <li v-for="child in children" :key="child.id">
                        <button
                            type="button"
                            :class="[
                                row,
                                'cursor-pointer hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring'
                            ]"
                            :data-container-id="child.id"
                            :data-container-type="child.type"
                            @click="open(child)"
                        >
                            <!--
                        The shell's glyph for the child, not a shape of this plugin's own: a listing
                        that drew a folder and a page would rename every calendar, mail account and
                        drawing in it to "file". `ui.containerIcon` is the sidebar's chain, so a row
                        here and the same row in the tree are the same picture.
                    -->
                            <component
                                :is="ctx.ui.containerIcon(child)"
                                class="size-4 shrink-0 text-muted-foreground"
                                aria-hidden="true"
                            />
                            <span class="flex-1 truncate">{{ child.title.trim() || "Untitled" }}</span>
                            <span class="shrink-0 text-xs text-muted-foreground">{{ child.type }}</span>
                        </button>
                    </li>
                </ul>
            </div>
        </ScrollArea>
    </section>
</template>
