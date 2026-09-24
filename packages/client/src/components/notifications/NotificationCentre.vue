<script setup lang="ts">
import NotificationRow from "@/components/notifications/NotificationRow.vue";
import {
    centreOpen,
    clearAll,
    ensureNotificationsLoaded,
    hasMore,
    loadMore,
    loading,
    markAllRead,
    notifications,
    unreadCount
} from "@/state/notifications";
import { Badge } from "@note/ui/badge";
import { Button } from "@note/ui/button";
import { ScrollArea } from "@note/ui/scroll-area";
import { Skeleton } from "@note/ui/skeleton";
import { BellOff, Loader2, X } from "@lucide/vue";
import { useIntersectionObserver } from "@vueuse/core";
import { computed, onMounted, useTemplateRef, type ComponentPublicInstance } from "vue";

/**
 * The in-app notification centre (Note.md §9): the tray behind the side rail's bell.
 *
 * It is only the panel. The bell, and the `Popover` that anchors this to it, are
 * {@link NotificationBell} — which is what makes the button and the thing it opens one component
 * with one open state, rather than two that have to find each other across the shell.
 *
 * ### It used to be a `Dialog`
 *
 * A modal one, positioned to the left edge with thirteen utility classes undoing the component:
 * `top-0 bottom-0 left-0 translate-x-0 translate-y-0 rounded-none border-y-0 border-l-0 p-0`, plus a
 * `DialogHeader` forced from `flex-col` to `flex-row`. Using a component and then removing what makes
 * it that component is not using the component, and three things followed from it that nobody chose:
 * the whole shell went to 80% black behind a list of notices; the panel started at x=0, so it covered
 * the rail — including the bell that opened it, which its own `aria-expanded` claimed was a toggle
 * and which could not be clicked while open; and the close control was reka's raw `DialogClose`, a
 * bare 16×16 glyph at `opacity-70` with no hover surface, sitting `absolute top-4 right-4` — four
 * pixels off the header's other buttons, which is why the header carried an `mr-6` to dodge it.
 *
 * A popover is the shape this always was: `PopoverContent` brings the collision-aware placement, the
 * Escape stack and the click-outside, and brings no overlay and no focus trap, so the shell behind it
 * stays readable and the bell stays a toggle. The reason recorded for not using one — that `popover`
 * was not installed and only the project owner runs the shadcn CLI — was untrue on both counts
 * (`packages/ui/src/components/ui/popover`, and CLAUDE.md §3 says to run the CLI).
 */

/**
 * `screen`: the phone's Activity screen (`MobileActivity`), which is a whole screen rather than a
 * popover. Its own header carries the title and the bulk actions, so this one is left out, and the list
 * is bounded by the screen instead of by the popover's available height.
 */
const props = defineProps<{ screen?: boolean }>();

onMounted(() => {
    // Retries a first load that failed, which is the only thing `ensureNotificationsLoaded` still
    // does after it has succeeded once. The tray is mounted by the popover, so this runs on every
    // open; the fetch that keeps the *badge* honest is the bell's, because the bell is always here.
    void ensureNotificationsLoaded();
});

// --- the next page ------------------------------------------------------------------------------

/**
 * Paging by scrolling, the same way the start page's results do. The button that used to sit here
 * asked a second time for what arriving at the bottom of the list had already asked, and it had the
 * further problem of being the thing at the end of the list — so reaching the last notification meant
 * reaching a button rather than more notifications.
 *
 * `root` is the tray's own scroller rather than the viewport: this list is inside a popover, and a
 * popover is not the window.
 */
const listArea = useTemplateRef<ComponentPublicInstance>("listArea");
const sentinel = useTemplateRef<HTMLElement>("sentinel");

const scroller = computed(() => {
    const root = listArea.value?.$el as HTMLElement | undefined;
    return (root?.querySelector("[data-slot=scroll-area-viewport]") as HTMLElement | null) ?? null;
});

useIntersectionObserver(
    sentinel,
    ([entry]) => {
        if (entry?.isIntersecting) {
            void loadMore();
        }
    },
    { root: scroller, rootMargin: "400px" }
);

// --- clearing -----------------------------------------------------------------------------------

/*
 * **Clearing asks nothing.** It used to, on the argument that it deletes read notifications and
 * everything below the fold as well as what is on screen — which is true, and is not the same as
 * being worth a dialog. What it throws away is a list of things that have already happened and have
 * already been delivered; the notification is the interruption, and the row is its receipt. Losing a
 * receipt to a mis-click costs nothing that the container it points at does not still hold, and the
 * button sits behind a popover that has to be opened first.
 *
 * The honest place for the warning is the label, which says "all" and means it.
 */

/** Nothing loaded and nothing further to load: there is nothing for either button to act on. */
const empty = computed(() => notifications.value.length === 0 && !hasMore.value);

function close(): void {
    centreOpen.value = false;
}
</script>

<template>
    <div class="flex min-h-0 flex-col" data-testid="notification-panel">
        <!-- `h-10` is not decoration: the list's bound below is the popover's available height less
             this row, and a header of a stated height is what makes that subtraction checkable. -->
        <header v-if="!props.screen" class="flex h-10 shrink-0 items-center gap-2 border-b px-3 select-none">
            <h2 class="text-sm font-semibold">Notifications</h2>
            <!--
                Unread is brand-coloured wherever it is counted — here and on the bell — so the number
                in the header and the number on the tile are plainly the same number. It is the `Badge`
                component rather than the fourth hand-rolled pill in this feature.
            -->
            <Badge
                v-if="unreadCount > 0"
                class="border-transparent bg-brand px-1.5 py-0 text-brand-foreground"
                data-testid="notification-unread-badge"
            >
                {{ unreadCount }}
            </Badge>

            <div class="ml-auto flex items-center gap-1">
                <Button
                    size="xs"
                    variant="ghost"
                    :disabled="unreadCount === 0"
                    data-testid="notification-mark-all"
                    @click="markAllRead()"
                >
                    Mark all read
                </Button>
                <Button
                    size="xs"
                    variant="ghost"
                    :disabled="empty"
                    data-testid="notification-clear-all"
                    @click="clearAll()"
                >
                    Clear all
                </Button>
                <!--
                    The close control, as every other close control in this shell is drawn: the
                    `Button` component, ghost, an icon size — a real hit area with a hover surface and
                    the project's focus ring. Compare `ContainerSearchPanel`, which closes the same way.
                -->
                <Button
                    size="icon-xs"
                    variant="ghost"
                    class="ml-1"
                    aria-label="Close notifications"
                    data-tip="Close"
                    data-testid="notification-close"
                    @click="close"
                >
                    <X />
                </Button>
            </div>
        </header>

        <!--
            `scroll-area-bounded` (`@note/ui/base.css`), because a `ScrollArea` under a box sized by
            `max-height` does not scroll: reka's viewport is `height: 100%`, a percentage resolves only
            against a definite height, and a `max-h` chain has none — so the viewport takes its
            *content's* height and `overflow-hidden` above it clips the rest away silently. Measured
            here at 45 notifications: an 841px box holding a 2744px viewport, `scrollHeight` equal to
            `clientHeight`, nothing to scroll and every row loaded at once because the paging sentinel
            was inside the visible part of it.

            The bound has to be a definite length, and floating-ui hands us one: the height it decided
            this popover may have, less what is not the list — the `h-10` header, its bottom border,
            and the popover's own border top and bottom, which the available height is measured over.
        -->
        <ScrollArea
            ref="listArea"
            :class="props.screen ? 'min-h-0 flex-1' : 'scroll-area-bounded min-h-0 flex-1'"
            :style="
                props.screen
                    ? undefined
                    : '--scroll-area-bound: calc(var(--reka-popover-content-available-height) - 2.5rem - 3px)'
            "
        >
            <ul data-testid="notification-list">
                <template v-if="loading && notifications.length === 0">
                    <li v-for="index in 3" :key="index"><Skeleton class="mx-3 my-2.5 h-14" /></li>
                </template>

                <li
                    v-else-if="notifications.length === 0"
                    class="flex select-none flex-col items-center gap-2 px-6 py-12 text-center"
                    data-testid="notification-empty"
                >
                    <BellOff class="size-6 text-muted-foreground" />
                    <p class="text-sm text-muted-foreground">Nothing here yet.</p>
                    <p class="max-w-60 text-xs text-muted-foreground">
                        Nothing notifies you on its own. Add a <em>Notify</em> step to a workflow and this is where it
                        lands.
                    </p>
                </li>

                <NotificationRow
                    v-for="notification in notifications"
                    :key="notification.id"
                    :notification="notification"
                    :swipe="props.screen"
                />

                <!--
                    The next page, asked for by arriving at it rather than by pressing a button that
                    says so. The sentinel sits a screenful below the last row (`rootMargin`), so the
                    request is already in flight by the time the end of the list is on screen.
                -->
                <li
                    v-if="hasMore"
                    ref="sentinel"
                    class="flex justify-center py-4 text-xs text-muted-foreground"
                    data-testid="notification-more"
                >
                    <Loader2 v-if="loading" class="size-4 animate-spin" />
                </li>
            </ul>
        </ScrollArea>
    </div>
</template>
