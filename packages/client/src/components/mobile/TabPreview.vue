<script lang="ts">
/**
 * One mount at a time, across every preview on the screen.
 *
 * Each preview is a real embed — a shadow root, a plugin's view, a document subscription — and opening
 * the tab grid with a dozen tabs used to mean a dozen of those starting in the same frame. They are
 * queued instead: the next one starts once the previous has resolved and the browser has had an idle
 * moment, so the grid is drawn at once and the pictures arrive into it one by one.
 */
let queue: Promise<void> = Promise.resolve();

/** However long one mount may hold the queue; a plugin that never answers must not stall the rest. */
const MOUNT_BUDGET_MS = 1500;

function idle(): Promise<void> {
    return new Promise((resolve) => {
        if ("requestIdleCallback" in window) {
            window.requestIdleCallback(() => resolve(), { timeout: 250 });
        } else {
            setTimeout(resolve, 16);
        }
    });
}

function enqueue(task: () => Promise<void>): void {
    queue = queue
        .then(idle)
        .then(() => Promise.race([task(), new Promise<void>((resolve) => setTimeout(resolve, MOUNT_BUDGET_MS))]))
        .catch(() => undefined);
}
</script>

<script setup lang="ts">
import { logger } from "@/lib/logger";
import { embedRenderer } from "@/state/plugins";
import { onBeforeUnmount, onMounted, ref, useTemplateRef, watch, type Component } from "vue";

/**
 * A tab's card in the phone's tab grid: a small, read-only picture of what the tab holds.
 *
 * The picture is the container's **embed** view — what a document shows when the same thing is quoted
 * in it — drawn at a phone page's width and scaled down to the card, so a document reads as a page and
 * a calendar as a calendar. It is inert: no pointer, no focus, nothing in it can be used from here.
 *
 * **It exists only while it is on screen.** An intersection observer mounts it when the card comes
 * within a screen's margin of the viewport and takes it down again when it leaves, so a workspace with
 * forty tabs costs what the six or eight in view cost, and the mounts themselves are queued (above).
 * A tab with no container — the start page, a plugin's own view — shows its icon.
 */

const props = defineProps<{ containerId: string | null; icon: Component }>();

/** The width the embed is laid out at before it is scaled to the card: about a phone's page. */
const STAGE_WIDTH = 360;

const frame = useTemplateRef<HTMLElement>("frame");
const stage = useTemplateRef<HTMLElement>("stage");
const scale = ref(0.5);
const shown = ref(false);

let wanted = false;
let dispose: (() => void) | undefined;
let generation = 0;

function mount(): void {
    const containerId = props.containerId;
    if (!containerId || dispose || !wanted) {
        return;
    }
    const mine = ++generation;
    enqueue(async () => {
        const element = stage.value;
        // Scrolled away, closed, or re-pointed while it waited its turn: nothing to do.
        if (!element || !wanted || mine !== generation) {
            return;
        }
        try {
            const done = await embedRenderer()(containerId, element, {
                mode: "embed",
                chrome: "none",
                caption: false,
                readonly: true
            });
            if (!wanted || mine !== generation) {
                done();
                return;
            }
            dispose = done;
            shown.value = true;
        } catch (error) {
            logger.debug(`tab preview for ${containerId} failed`, error);
        }
    });
}

function unmount(): void {
    generation += 1;
    dispose?.();
    dispose = undefined;
    shown.value = false;
}

let visibility: IntersectionObserver | undefined;
let resize: ResizeObserver | undefined;

onMounted(() => {
    const element = frame.value;
    if (!element) {
        return;
    }
    resize = new ResizeObserver(() => {
        scale.value = element.clientWidth / STAGE_WIDTH;
    });
    resize.observe(element);
    visibility = new IntersectionObserver(
        ([entry]) => {
            wanted = entry?.isIntersecting ?? false;
            if (wanted) {
                mount();
            } else {
                unmount();
            }
        },
        { rootMargin: "50% 0px" }
    );
    visibility.observe(element);
});

watch(
    () => props.containerId,
    () => {
        unmount();
        mount();
    }
);

onBeforeUnmount(() => {
    wanted = false;
    visibility?.disconnect();
    resize?.disconnect();
    unmount();
});
</script>

<template>
    <div ref="frame" class="relative h-full w-full overflow-hidden bg-background" aria-hidden="true">
        <div
            v-show="!shown"
            class="absolute inset-0 flex items-center justify-center text-muted-foreground/60"
            data-testid="tab-preview-placeholder"
        >
            <component :is="icon" class="size-7" />
        </div>
        <div
            ref="stage"
            inert
            class="pointer-events-none absolute top-0 left-0 origin-top-left"
            :style="{ width: `${STAGE_WIDTH}px`, transform: `scale(${scale})` }"
            data-testid="tab-preview"
        ></div>
    </div>
</template>
