<script lang="ts">
/**
 * A few pictures at a time, across every preview on the screen.
 *
 * Each preview is a real embed — a shadow root, a plugin's view, a document subscription — and opening
 * the tab grid with a dozen tabs used to mean a dozen of those starting in the same frame. They are
 * queued instead, `LANES` at a time and each on an idle moment, so the grid is drawn at once and the
 * pictures arrive into it.
 */

/** However long one picture may hold the queue; a plugin that never settles must not stall the rest. */
const MOUNT_BUDGET_MS = 4000;

function idle(): Promise<void> {
    return new Promise((resolve) => {
        if ("requestIdleCallback" in window) {
            window.requestIdleCallback(() => resolve(), { timeout: 250 });
        } else {
            setTimeout(resolve, 16);
        }
    });
}

/** Two pictures at a time: most of taking one is waiting for it to settle, not work. */
const LANES = 2;
let running = 0;
const waiting: (() => Promise<void>)[] = [];

function enqueue(task: () => Promise<void>): void {
    waiting.push(task);
    drain();
}

function drain(): void {
    while (running < LANES && waiting.length > 0) {
        const task = waiting.shift()!;
        running += 1;
        void idle()
            .then(() => Promise.race([task(), new Promise<void>((resolve) => setTimeout(resolve, MOUNT_BUDGET_MS))]))
            // Each task logs its own failure; this only keeps the lane turning.
            .catch(() => undefined)
            .finally(() => {
                running -= 1;
                drain();
            });
    }
}
</script>

<script setup lang="ts">
import { logger } from "@/lib/logger";
import { copySnapshot, settled, snapshotShadowHost } from "@/lib/static-snapshot";
import { embedRenderer } from "@/state/plugins";
import { keepPicture, rememberedPicture, storedPicture } from "@/state/tab-pictures";
import { onBeforeUnmount, onMounted, ref, useTemplateRef, watch, type Component } from "vue";

/**
 * A tab's card in the phone's tab grid: a small, read-only picture of what the tab holds.
 *
 * The picture is the container's **embed** view — what a document shows when the same thing is quoted
 * in it — drawn at a phone page's width and scaled down to the card, so a document reads as a page and
 * a calendar as a calendar.
 *
 * **It is a picture, not a view.** The embed is mounted once, off to the side of the card, allowed to
 * settle, copied as static DOM (`static-snapshot.ts`) and taken down again, so a card on screen holds
 * no plugin app, no subscription and no observer. Nothing updates while the grid is open; opening it
 * again shows the last picture at once and takes a new one in the background. The last picture is
 * kept on the device too (`state/tab-pictures.ts`), so it is there at once after a reload as well.
 *
 * A card shows its kept picture and is pictured afresh when it first comes within half a screen of the
 * viewport, and the pictures are taken two at a time on idle (above), so opening a grid of forty tabs
 * costs the few in view; a card that goes away mid-picture stops waiting for it. A tab
 * with no container — the start page, a plugin's own view — shows its icon.
 */

const props = defineProps<{ containerId: string | null; icon: Component }>();

/** The width the embed is laid out at before it is scaled to the card: about a phone's page. */
const STAGE_WIDTH = 360;

const frame = useTemplateRef<HTMLElement>("frame");
const stage = useTemplateRef<HTMLElement>("stage");
const scale = ref(0.5);
const shown = ref(false);

/** Whether this opening of the grid has taken its picture yet. */
let fresh = false;
let visible = false;
/** Whether the card has come near the screen, which is when it shows the picture kept from before. */
let seen = false;
let pending = false;
let generation = 0;
let alive = true;

function show(snapshot: HTMLElement): void {
    stage.value?.replaceChildren(copySnapshot(snapshot));
    shown.value = true;
}

function showRemembered(): void {
    const containerId = props.containerId;
    const remembered = containerId ? rememberedPicture(containerId) : undefined;
    if (remembered) {
        show(remembered);
        return;
    }
    stage.value?.replaceChildren();
    shown.value = false;
    if (!containerId) {
        return;
    }
    // Nothing in memory, which after a reload is every card: the one kept on the device, unless a
    // fresh picture beat it here.
    const mine = generation;
    void storedPicture(containerId).then((stored) => {
        if (stored && alive && mine === generation && !fresh) {
            show(stored);
        }
    });
}

function picture(): void {
    const containerId = props.containerId;
    if (!containerId || fresh || pending || !visible) {
        return;
    }
    pending = true;
    const mine = generation;
    enqueue(async () => {
        const host = frame.value;
        // Scrolled away before its turn came: asked again when it comes back.
        if (!host || !alive || !visible || mine !== generation) {
            pending = false;
            return;
        }
        // Laid out like the picture, where the picture will be, and not seen: a view measures the
        // box it is given, so it has to be given the real one.
        const work = document.createElement("div");
        work.style.cssText = `position:absolute;top:0;left:0;width:${STAGE_WIDTH}px;transform:scale(${scale.value});transform-origin:top left;opacity:0;pointer-events:none`;
        work.inert = true;
        host.append(work);
        let dispose: (() => void) | undefined;
        try {
            dispose = await embedRenderer()(containerId, work, {
                mode: "embed",
                chrome: "none",
                caption: false,
                readonly: true
            });
            await settled(work, undefined, () => !alive || mine !== generation);
            if (alive && mine === generation) {
                const snapshot = snapshotShadowHost(work);
                keepPicture(containerId, snapshot);
                show(snapshot);
                fresh = true;
            }
        } catch (error) {
            logger.debug(`tab preview for ${containerId} failed`, error);
        } finally {
            dispose?.();
            work.remove();
            pending = false;
        }
    });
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
            visible = entry?.isIntersecting ?? false;
            // Copying a kept picture is a DOM tree per card, and a card far down a long grid may
            // never be scrolled to: it is done when the card first comes near, not when it mounts.
            if (visible && !seen) {
                seen = true;
                showRemembered();
            }
            picture();
        },
        { rootMargin: "50% 0px" }
    );
    visibility.observe(element);
});

watch(
    () => props.containerId,
    () => {
        generation += 1;
        fresh = false;
        if (seen) {
            showRemembered();
        }
        picture();
    }
);

onBeforeUnmount(() => {
    alive = false;
    visibility?.disconnect();
    resize?.disconnect();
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
