<script setup lang="ts">
import { activeEntry, ancestorsOf, outlineEntries, visibleEntries } from "./outline";
import { documentSections, type DocumentSection } from "@note/editor-model";
import { centreIn } from "@note/ui/lib/reveal";
import { ScrollArea } from "@note/ui/scroll-area";
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, useTemplateRef, watch } from "vue";

/**
 * A page with its outline beside it: the slot is the page, and the column on the right is its headings.
 *
 * The slot must hold the page's `ScrollArea` — the frame finds that viewport and reads the scroll off
 * it, so it can say which section is on screen and take the reader to another. Where a heading *is*
 * comes from `locate` when the page is an editor (whose lines are mostly not drawn), and otherwise from
 * the headings the markdown renderer drew.
 *
 * **The page gives up width before the outline does.** The outline is a fixed column and the page is
 * what flexes, down to the point where the pane itself is too narrow for both — only then does the
 * outline go, by container query on this frame rather than a media query on the window, because a
 * page split into two panes is narrow on a wide screen.
 */
const props = withDefaults(
    defineProps<{
        source: string;
        /** Client-coordinate top of a section's heading. Absent: the drawn `.note-markdown` headings. */
        locate?: (section: DocumentSection) => number | undefined;
    }>(),
    { locate: undefined }
);

/*
 * Re-derived at most every 200ms while somebody types. `documentSections` parses the whole document,
 * and a keystroke that does not touch a heading changes nothing here anyway.
 */
const sections = shallowRef<DocumentSection[]>(documentSections(props.source));
let parse: ReturnType<typeof setTimeout> | undefined;
watch(
    () => props.source,
    (source) => {
        clearTimeout(parse);
        parse = setTimeout(() => {
            sections.value = documentSections(source);
        }, 200);
    }
);

const entries = computed(() => outlineEntries(sections.value));

const main = useTemplateRef<HTMLElement>("main");
const nav = useTemplateRef<HTMLElement>("nav");
const active = ref<number>();

/** How far below the top of the pane a heading has to be before its section counts as being read. */
const READING_LINE = 48;
/** Where a heading lands when the outline takes the reader to it. */
const ARRIVAL = 16;

let viewport: HTMLElement | undefined;
/**
 * The entry the reader was just taken to, held until they scroll themselves.
 *
 * A heading near the end of a page cannot be brought to the top — there is nothing below it to scroll
 * into — so measuring would name whichever section is higher up, and clicking an entry would light up
 * a different one.
 */
let pinned: number | undefined;
let frame = 0;

function drawnHeadings(): Element[] {
    const root = main.value?.querySelector(".note-markdown");
    return root ? [...root.children].filter((element) => /^H[1-6]$/.test(element.tagName)) : [];
}

function topOf(index: number, drawn?: Element[]): number | undefined {
    const entry = entries.value[index];
    if (!entry) {
        return undefined;
    }
    if (props.locate) {
        return props.locate(entry.section);
    }
    const headings = drawn ?? drawnHeadings();
    // The renderer draws the title heading `documentSections` leaves out, so the drawn list can be
    // one longer than the outline, and then the outline's first entry is the second heading.
    const offset = headings.length - entries.value.length;
    return offset < 0 ? undefined : headings[index + offset]?.getBoundingClientRect().top;
}

function measure(): void {
    frame = 0;
    if (!viewport || entries.value.length === 0) {
        active.value = undefined;
        return;
    }
    if (pinned !== undefined) {
        active.value = pinned;
        return;
    }
    const box = viewport.getBoundingClientRect();
    const drawn = props.locate ? undefined : drawnHeadings();
    const tops = entries.value.map((_entry, index) => topOf(index, drawn));
    // Scrolled to the end, the last sections can never reach the reading line; the last heading on
    // screen is then the one being read.
    const atEnd = viewport.scrollTop > 0 && viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 2;
    active.value = activeEntry(tops, atEnd ? box.bottom - 1 : box.top + READING_LINE);
}

function schedule(): void {
    if (frame === 0) {
        frame = requestAnimationFrame(measure);
    }
}

let journey = 0;

/** The reader took over: a wheel, a key, a drag on the bar. Whatever the outline was doing stops. */
function release(): void {
    journey += 1;
    if (pinned !== undefined) {
        pinned = undefined;
        schedule();
    }
}

const resize = typeof ResizeObserver === "function" ? new ResizeObserver(() => schedule()) : undefined;
const INTERACTIONS = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

function detach(): void {
    if (!viewport) {
        return;
    }
    viewport.removeEventListener("scroll", schedule);
    for (const type of INTERACTIONS) {
        (viewport.parentElement ?? viewport).removeEventListener(type, release);
    }
    resize?.disconnect();
    viewport = undefined;
}

/** Finds the page's scroller — the first viewport in the slot, which is the outermost one. */
function attach(): void {
    const found = main.value?.querySelector<HTMLElement>("[data-slot=scroll-area-viewport]") ?? undefined;
    if (found === viewport) {
        return;
    }
    detach();
    viewport = found;
    if (!viewport) {
        return;
    }
    viewport.addEventListener("scroll", schedule, { passive: true });
    // On the `ScrollArea` root rather than the viewport: the bar is its sibling, not inside it.
    for (const type of INTERACTIONS) {
        (viewport.parentElement ?? viewport).addEventListener(type, release, { passive: true });
    }
    resize?.observe(viewport);
    if (viewport.firstElementChild) {
        // The content growing — an embed mounting above the section being read — moves every heading
        // without a scroll event.
        resize?.observe(viewport.firstElementChild);
    }
    schedule();
}

function nextFrame(): Promise<void> {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

/**
 * Takes the reader to a section, and keeps correcting until the page stops moving under it.
 *
 * Correcting, because the first scroll is to where the heading is *believed* to be: an editor knows
 * an undrawn line only by estimate, and embeds above it grow as they mount. Stops once the heading has
 * held still for a few frames, or the moment the reader scrolls themselves.
 */
async function go(index: number): Promise<void> {
    const target = viewport;
    if (!target) {
        return;
    }
    const trip = ++journey;
    pinned = index;
    active.value = index;
    let still = 0;
    for (let count = 0; count < 120 && trip === journey && still < 6; count += 1) {
        const top = topOf(index);
        if (top === undefined) {
            break;
        }
        const before = target.scrollTop;
        const delta = top - target.getBoundingClientRect().top - ARRIVAL;
        if (Math.abs(delta) >= 1) {
            target.scrollTop = before + delta;
        }
        still = Math.abs(target.scrollTop - before) < 1 ? still + 1 : 0;
        await nextFrame();
    }
}

/** Expanded or collapsed by hand. Anything not in here follows the section being read. */
const manual = reactive(new Map<string, boolean>());

const path = computed(() => new Set(active.value === undefined ? [] : ancestorsOf(entries.value, active.value)));

// Moving into a section opens the way to it again, even through an entry collapsed by hand earlier.
watch(path, (now) => {
    for (const index of now) {
        const entry = entries.value[index];
        if (entry) {
            manual.delete(entry.key);
        }
    }
});

function expanded(index: number): boolean {
    const entry = entries.value[index];
    return !!entry && (manual.get(entry.key) ?? path.value.has(index));
}

function toggle(index: number): void {
    const entry = entries.value[index];
    if (entry) {
        manual.set(entry.key, !expanded(index));
    }
}

const visible = computed(() => visibleEntries(entries.value, expanded));

watch(entries, async () => {
    // An edit can move or remove the entry that was pinned; what is on screen decides again.
    pinned = undefined;
    await nextTick();
    attach();
    schedule();
});

// The entry being read stays in view in the outline too, for an outline longer than the pane.
watch(active, async () => {
    await nextTick();
    const box = nav.value?.querySelector<HTMLElement>("[data-slot=scroll-area-viewport]");
    const row = nav.value?.querySelector("[data-active]");
    if (box && row) {
        centreIn(box, row, "nearest");
    }
});

onMounted(async () => {
    await nextTick();
    attach();
});

onBeforeUnmount(() => {
    clearTimeout(parse);
    cancelAnimationFrame(frame);
    journey += 1;
    detach();
});
</script>

<template>
    <div class="note-outline-frame" data-slot="outline-frame">
        <div ref="main" class="note-outline-main">
            <slot />
        </div>
        <nav v-if="entries.length > 0" ref="nav" class="note-outline" aria-label="Outline" data-slot="outline">
            <ScrollArea class="note-outline-scroll">
                <ul class="note-outline-list">
                    <li
                        v-for="index in visible"
                        :key="entries[index]!.key"
                        class="note-outline-row"
                        :style="{ '--note-outline-depth': entries[index]!.depth }"
                        :data-active="index === active || undefined"
                    >
                        <button
                            v-if="entries[index]!.hasChildren"
                            type="button"
                            class="note-outline-toggle"
                            :aria-expanded="expanded(index)"
                            :aria-label="expanded(index) ? 'Collapse' : 'Expand'"
                            @click="toggle(index)"
                        >
                            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                                <path
                                    d="m9 6 6 6-6 6"
                                    fill="none"
                                    stroke="currentColor"
                                    stroke-width="2"
                                    stroke-linecap="round"
                                    stroke-linejoin="round"
                                />
                            </svg>
                        </button>
                        <span v-else class="note-outline-toggle" aria-hidden="true"></span>
                        <button
                            type="button"
                            class="note-outline-link"
                            :aria-current="index === active ? 'location' : undefined"
                            :data-tip="entries[index]!.section.title || undefined"
                            @click="go(index)"
                        >
                            {{ entries[index]!.section.title || "Untitled section" }}
                        </button>
                    </li>
                </ul>
            </ScrollArea>
        </nav>
    </div>
</template>

<style scoped>
/*
 * `0%` and not `0`: in a pane the two are the same, but a page embedded in a document has a parent
 * with no height, and against that a percentage basis falls back to the content while `0` is 0px —
 * which drew every embedded wiki page into nothing.
 */
.note-outline-frame {
    container-type: inline-size;
    display: flex;
    flex: 1 1 0%;
    min-width: 0;
    min-height: 0;
}

.note-outline-main {
    display: flex;
    flex: 1 1 0;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
}

/*
 * `min-width: 0`, and it is not tidying up: without it the column is as wide as its longest *visible*
 * heading, and so it changes width every time a branch opens or closes under the reader as they
 * scroll — which is a page that wiggles while being read, and with long headings a page squeezed to
 * nothing. `min-width: auto` on a flex item is the content-based minimum, and the flex basis is
 * clamped *up* to it: a heading is `white-space: nowrap`, and neither the `overflow: hidden` that
 * gives it its ellipsis nor the `min-width: 0` on the row's own link reduces what it contributes —
 * a floor is not a ceiling. So the column is a column: 15rem, whatever is in it, and a heading that
 * does not fit is cut off with the ellipsis and the tooltip it already has.
 */
.note-outline {
    display: flex;
    flex: 0 0 15rem;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    padding-block: 1.25rem;
    padding-inline: 0.25rem 0.75rem;
    font-size: 0.8125rem;
    line-height: 1.4;
    user-select: none;
}

/*
 * Only when the pane cannot hold a readable page *and* the outline: below this the page would be
 * narrower than 25rem. Above it the page is what shrinks.
 */
@container (width < 40rem) {
    .note-outline {
        display: none;
    }
}

.note-outline-scroll {
    flex: 1 1 0;
    min-height: 0;
}

.note-outline-list {
    margin: 0;
    padding: 0;
    list-style: none;
}

.note-outline-row {
    display: flex;
    align-items: center;
    padding-left: calc(var(--note-outline-depth, 0) * 0.875rem);
}

.note-outline-toggle {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 1.25rem;
    height: 1.25rem;
    padding: 0;
    border: 0;
    border-radius: 0.25rem;
    background: none;
    color: var(--muted-foreground, currentColor);
}

button.note-outline-toggle {
    cursor: pointer;
}

button.note-outline-toggle:hover {
    color: var(--foreground, currentColor);
}

.note-outline-toggle svg {
    transition: transform 120ms ease;
}

.note-outline-toggle[aria-expanded="true"] svg {
    transform: rotate(90deg);
}

.note-outline-link {
    flex: 1 1 auto;
    min-width: 0;
    padding: 0.25rem 0.5rem;
    overflow: hidden;
    border: 0;
    border-radius: 0.375rem;
    background: none;
    color: var(--muted-foreground, currentColor);
    font: inherit;
    text-align: left;
    text-overflow: ellipsis;
    white-space: nowrap;
    cursor: pointer;
}

.note-outline-link:hover {
    color: var(--foreground, currentColor);
}

.note-outline-row[data-active] .note-outline-link {
    background: var(--accent, transparent);
    color: var(--foreground, currentColor);
    font-weight: 500;
}

/* Inset, because the outline's own scroller clips anything drawn outside a row. */
.note-outline-link:focus-visible,
.note-outline-toggle:focus-visible {
    outline: 2px solid var(--ring, currentColor);
    outline-offset: -2px;
}

@media (prefers-reduced-motion: reduce) {
    .note-outline-toggle svg {
        transition: none;
    }
}
</style>
