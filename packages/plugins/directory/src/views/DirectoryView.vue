<script setup lang="ts">
import { Button } from "@note/ui/button";
import { ScrollArea } from "@note/ui/scroll-area";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, onBeforeUnmount, ref, useTemplateRef } from "vue";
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
 * No chrome of its own either way: no heading, no "new directory" button. In an embed the container
 * that quotes it owns the heading (§5); in a pane the tab is the heading. Creating things is the
 * tree's job, where the tree is.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const children = ref<Container[]>([]);
const status = ref<"loading" | "ready" | "failed">("loading");
/** Where the next page starts, while there is one. Its presence is "there is more of this". */
const cursor = ref<string | undefined>(undefined);
/** How many pages are in hand, so a reload after a change restores what was on screen. */
let pagesTaken = 0;
let loadingPage = false;

/**
 * The first page, drawn as soon as it lands.
 *
 * This used to take every page before drawing any row, which for a directory of eight thousand was
 * seventeen round trips and a pane that sat empty for about three seconds. What the rest costs now
 * depends on where it is being shown — see {@link loadMore}.
 */
async function load(): Promise<void> {
    try {
        const wanted = Math.max(1, pagesTaken);
        const items: Container[] = [];
        let after: string | undefined;
        let taken = 0;
        for (; taken < wanted; taken += 1) {
            const page = await loadChildPage(props.ctx, after);
            items.push(...page.items);
            after = page.next;
            if (!after) {
                taken += 1;
                break;
            }
        }
        children.value = items;
        cursor.value = after;
        pagesTaken = taken;
        status.value = "ready";
        // An embed has no height of its own — it is as tall as its content, inside somebody else's
        // document — so there is no window to fill and nothing to scroll to ask for more. It takes the
        // rest in the background instead: the first page appears at once, and the listing is still
        // complete, which is what an embed of a directory promises.
        if (props.ctx.mode !== "full") {
            void loadRest();
        }
    } catch (error) {
        status.value = "failed";
        props.ctx.log.warn("could not list the directory's children", { error: String(error) });
    }
}

/** The next page, appended. Called as a pane is scrolled towards the end of what it has. */
async function loadMore(): Promise<void> {
    if (loadingPage || !cursor.value) {
        return;
    }
    loadingPage = true;
    try {
        const page = await loadChildPage(props.ctx, cursor.value);
        children.value = [...children.value, ...page.items];
        cursor.value = page.next;
        pagesTaken += 1;
    } catch (error) {
        props.ctx.log.warn("could not list the rest of the directory", { error: String(error) });
    } finally {
        loadingPage = false;
    }
}

async function loadRest(): Promise<void> {
    while (cursor.value) {
        const before = cursor.value;
        await loadMore();
        if (cursor.value === before) {
            // The page failed; stop rather than asking for the same one for ever.
            return;
        }
    }
}

// --- the window ---------------------------------------------------------------------------------

/**
 * A pane draws only the rows that fit in it.
 *
 * The same reasoning as the sidebar's (`components/sidebar/flatten.ts` in the shell): a listing that
 * mounts a row per child cannot open a large directory, and the rows here are cheap only compared to
 * the tree's. Everything below the visible run costs an entry in an array.
 *
 * **Only in a pane.** An embed is as tall as its content — it has no viewport, so there is no window
 * to compute and nothing to scroll; it renders the listing whole, as it always did.
 */
const ROW_HEIGHT = 38;
const OVERSCAN = 6;
/** How near the end the window has to come before the next page is asked for. */
const REACH_AHEAD = 20;

const windowed = computed(() => props.ctx.mode === "full");

const listElement = useTemplateRef<HTMLElement>("listElement");
const viewport = ref<HTMLElement | undefined>(undefined);
const scrollTop = ref(0);
const viewportHeight = ref(0);

const range = computed(() => {
    if (!windowed.value) {
        return { first: 0, last: children.value.length };
    }
    const first = Math.max(0, Math.floor(scrollTop.value / ROW_HEIGHT) - OVERSCAN);
    const fits = Math.ceil((viewportHeight.value || 800) / ROW_HEIGHT) + OVERSCAN * 2;
    return { first, last: Math.min(children.value.length, first + fits) };
});

const visible = computed(() =>
    children.value.slice(range.value.first, range.value.last).map((child, offset) => ({
        child,
        top: (range.value.first + offset) * ROW_HEIGHT
    }))
);

/** The height the whole listing would occupy, so the scrollbar means what it says. */
const listHeight = computed(() => children.value.length * ROW_HEIGHT);

function onScroll(): void {
    const element = viewport.value;
    if (!element) {
        return;
    }
    scrollTop.value = element.scrollTop;
    viewportHeight.value = element.clientHeight;
    if (range.value.last + REACH_AHEAD >= children.value.length) {
        void loadMore();
    }
}

let observer: ResizeObserver | undefined;

/**
 * Attaches to the scroll box once the listing exists. The viewport belongs to `ScrollArea` and is an
 * ancestor of the list, so it is found rather than declared — and it is inside this plugin's shadow
 * root, which `closest` crosses no boundary to reach.
 */
function watchViewport(): void {
    if (!windowed.value || viewport.value) {
        return;
    }
    const found = listElement.value?.closest<HTMLElement>("[data-slot=scroll-area-viewport]");
    if (!found) {
        return;
    }
    viewport.value = found;
    found.addEventListener("scroll", onScroll, { passive: true });
    observer = new ResizeObserver(onScroll);
    observer.observe(found);
    onScroll();
}

onBeforeUnmount(() => {
    viewport.value?.removeEventListener("scroll", onScroll);
    observer?.disconnect();
});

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

                <ul
                    v-else
                    ref="listElement"
                    :class="[list, windowed && 'relative block']"
                    :data-mode="ctx.mode"
                    :style="windowed ? { height: `${listHeight}px` } : undefined"
                    data-testid="directory-children"
                    @vue:mounted="watchViewport"
                >
                    <li
                        v-for="entry in visible"
                        :key="entry.child.id"
                        :class="windowed && 'absolute inset-x-0'"
                        :style="windowed ? { top: `${entry.top}px`, height: `${ROW_HEIGHT}px` } : undefined"
                    >
                        <button
                            type="button"
                            :class="[
                                row,
                                'cursor-pointer hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring'
                            ]"
                            :data-container-id="entry.child.id"
                            :data-container-type="entry.child.type"
                            @click="open(entry.child)"
                        >
                            <!--
                        The shell's glyph for the child, not a shape of this plugin's own: a listing
                        that drew a folder and a page would rename every calendar, mail account and
                        drawing in it to "file". `ui.containerIcon` is the sidebar's chain, so a row
                        here and the same row in the tree are the same picture.
                    -->
                            <component
                                :is="ctx.ui.containerIcon(entry.child)"
                                class="size-4 shrink-0 text-muted-foreground"
                                aria-hidden="true"
                            />
                            <span class="flex-1 truncate">{{ entry.child.title.trim() || "Untitled" }}</span>
                            <span class="shrink-0 text-xs text-muted-foreground">{{ entry.child.type }}</span>
                        </button>
                    </li>
                </ul>
            </div>
        </ScrollArea>
    </section>
</template>
