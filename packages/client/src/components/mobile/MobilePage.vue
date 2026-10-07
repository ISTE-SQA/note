<script setup lang="ts">
import EditorPane from "@/components/layout/EditorPane.vue";
import StartPage from "@/components/start/StartPage.vue";
import { leaves } from "@/lib/layout-tree";
import { activeGroupId, activeLayout, layoutReady } from "@/state/layout";
import { keyboardBarShown } from "@/state/keyboard";
import { barsHidden, frontPane, frontTab, mobileScreen } from "@/state/mobile";
import { Skeleton } from "@note/ui/skeleton";
import { computed, onBeforeUnmount, useTemplateRef, watch } from "vue";

/**
 * The page: one tab, filling the screen between the header and the bottom bar.
 *
 * Every pane of the workspace is mounted, stacked, and only the one holding the tab in front is shown
 * — hidden the way `EditorPane` hides a background tab, keeping its layout box, so its tabs stay alive
 * and keep their scroll positions when the front moves to another pane. The panes are the desktop's
 * own, without their tab strips; the layout underneath is never divided or rearranged from here.
 *
 * **Scrolling down puts the bars away, scrolling up brings them back.** A view scrolls inside its own
 * shadow root, and a `scroll` event is not composed — nothing outside the root ever hears it. What
 * does cross is the gesture that starts a scroll, `touchstart` or `wheel`, and its composed path names
 * the element that is about to scroll. That element is adopted and listened to directly, so the
 * decision is made from real scroll positions — momentum included — and a finger dragged across a
 * canvas that does not scroll moves nothing.
 *
 * The page grows into the room the bars leave, rather than being drawn under them from the start,
 * because a view's first line would otherwise sit under the header at the top of its scroll. Growing
 * moves the content, so the scroller is moved back by the same amount in the same frame (the watcher
 * on `barsHidden` below): the bars slide, and the text under the finger stays where it was. Without it
 * a row jumps 52px at the moment the bars go, which a per-frame probe of a row's position shows.
 */
const HIDE_AFTER = 48;
const SHOW_AFTER = 24;
const NEAR_TOP = 64;

const root = useTemplateRef<HTMLElement>("root");

const panes = computed(() => (activeLayout.value ? leaves(activeLayout.value) : []));

/**
 * What is below the page: the bar (or the keyboard's tools), or nothing once the bars are away.
 * Handed down as `--page-inset-bottom` for a plugin's bottom sheet (`ContainerHost`), which has to stop
 * where the page does — stopping at the bar's height with the bar gone left the chat's composer
 * showing, undimmed, under a message's long-press sheet.
 */
const pageBottom = computed(() => (barsHidden.value && !keyboardBarShown.value ? "0px" : "var(--mobile-bar)"));

let scroller: HTMLElement | undefined;
let last = 0;
let anchor = 0;
let direction: 1 | -1 | 0 = 0;
/**
 * Until when the scroller's movement is the layout settling after the bars moved, not the person.
 *
 * A window rather than one scroll event, because the page's own correction is not the only scroll the
 * bars cause. The view inside answers its box changing size too, a frame or two later: a chat still
 * pinned to its newest message (`Conversation.vue`, within 120px of it) scrolls back to its end from a
 * `ResizeObserver`. Scrolling up from the end brought the bars out, the shrunken chat jumped down to
 * its end, that read as a scroll down past `HIDE_AFTER` and put them away again — measured at sixteen
 * flips in four seconds, the reader unable to get more than a few rows up ("it always jumps back when
 * it tries to hide the bottom stuff", 2026-09-23, a room with the composer focused).
 */
let settlingUntil = 0;
const SETTLE = 250;

function scrollsVertically(element: HTMLElement): boolean {
    if (element.scrollHeight <= element.clientHeight + 1) {
        return false;
    }
    const overflow = getComputedStyle(element).overflowY;
    return overflow === "auto" || overflow === "scroll" || overflow === "overlay";
}

/** The first element on the gesture's way down that can scroll vertically, adopted as the scroller. */
function adopt(event: Event): void {
    for (const node of event.composedPath()) {
        if (node === root.value) {
            return;
        }
        if (node instanceof HTMLElement && scrollsVertically(node)) {
            if (node !== scroller) {
                release();
                scroller = node;
                last = anchor = node.scrollTop;
                direction = 0;
                node.addEventListener("scroll", onScroll, { passive: true });
            }
            return;
        }
    }
}

function release(): void {
    scroller?.removeEventListener("scroll", onScroll);
    scroller = undefined;
}

function onScroll(): void {
    if (!scroller) {
        return;
    }
    const top = scroller.scrollTop;
    if (performance.now() < settlingUntil) {
        last = anchor = top;
        direction = 0;
        return;
    }
    const delta = top - last;
    last = top;
    if (delta === 0 || mobileScreen.value !== "page") {
        return;
    }
    if (top < NEAR_TOP) {
        barsHidden.value = false;
        anchor = top;
        return;
    }
    const heading: 1 | -1 = delta > 0 ? 1 : -1;
    if (heading !== direction) {
        direction = heading;
        anchor = top - delta;
    }
    if (direction === 1 && !barsHidden.value && top - anchor > HIDE_AFTER && roomToHide(scroller)) {
        barsHidden.value = true;
    } else if (direction === -1 && barsHidden.value && anchor - top > SHOW_AFTER) {
        barsHidden.value = false;
    }
}

/**
 * Whether the scroller could still scroll past `NEAR_TOP` with the bars away.
 *
 * Putting the bars away makes the scroller taller by both of them, which is that much less it can
 * scroll. A list only a little longer than the screen — the library, whose sort and filter rows are
 * just enough to make it scroll at all — was clamped to its top by that, the clamp brought the bars
 * back, and the list jumped between the two for as long as the finger moved. Such a list keeps them.
 *
 * **Nor at the end.** The watcher below moves the scroller back by the header only; the bar's share
 * of the growth is room at the bottom, which only exists when there is that much content left below.
 * At the end there is not, so the browser clamps the scroll and everything drops by the bar's height
 * just as the bars slide away — a jump at exactly the moment the reader got to the last line.
 */
function roomToHide(element: HTMLElement): boolean {
    const page = root.value;
    const gain = page?.parentElement ? page.parentElement.clientHeight - page.clientHeight : 0;
    const range = element.scrollHeight - element.clientHeight;
    const below = range - element.scrollTop;
    return range - gain > NEAR_TOP + HIDE_AFTER && below >= gain - headHeight();
}

/**
 * The header's height, read from the variable the shell sets, so the scroller moves by exactly what the
 * page grew at its top. The bottom edge needs nothing: growing downwards moves no content.
 */
function headHeight(): number {
    const element = root.value;
    if (!element) {
        return 0;
    }
    const value = getComputedStyle(element).getPropertyValue("--mobile-head").trim();
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    return value.endsWith("rem") ? parseFloat(value) * rem : parseFloat(value) || 0;
}

watch(
    barsHidden,
    (hidden) => {
        const target = scroller;
        if (!target?.isConnected) {
            return;
        }
        settlingUntil = performance.now() + SETTLE;
        target.scrollTop = target.scrollTop + (hidden ? -headHeight() : headHeight());
    },
    { flush: "post" }
);

/** A new tab or a new screen starts with the bars out: they are how you get anywhere from here. */
watch([() => frontTab.value?.id, activeGroupId, mobileScreen], () => {
    barsHidden.value = false;
    release();
});

onBeforeUnmount(release);
</script>

<template>
    <div
        ref="root"
        class="absolute inset-x-0 bg-background"
        :style="{
            top: barsHidden ? '0px' : 'var(--mobile-head)',
            bottom: pageBottom,
            '--page-inset-bottom': pageBottom
        }"
        data-testid="mobile-page"
        :data-bars-hidden="barsHidden || undefined"
        @touchstart.capture.passive="adopt"
        @wheel.capture.passive="adopt"
    >
        <template v-if="activeLayout && frontPane">
            <EditorPane
                v-for="pane in panes"
                :key="pane.id"
                bare
                :pane="pane"
                class="absolute inset-0"
                :class="pane.id === frontPane.id ? '' : 'invisible opacity-0'"
                :inert="pane.id !== frontPane.id"
                :aria-hidden="pane.id === frontPane.id ? undefined : 'true'"
            />
        </template>
        <div v-else-if="!layoutReady" class="flex flex-col gap-3 p-6">
            <Skeleton class="h-6 w-48" />
            <Skeleton class="h-4 w-full" />
            <Skeleton class="h-4 w-2/3" />
        </div>
        <!-- `+`: the start page with no workspace behind it (§6.1), as `LayoutRoot` shows it. -->
        <StartPage v-else class="absolute inset-0" autofocus data-new-workspace />
    </div>
</template>
