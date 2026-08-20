<script setup lang="ts">
import NotificationRow from "@/components/notifications/NotificationRow.vue";
import { Button } from "@note/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@note/ui/dialog";
import { ScrollArea } from "@note/ui/scroll-area";
import { Skeleton } from "@note/ui/skeleton";
import { requestConfirmation } from "@/state/confirm";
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
import { BellOff, Loader2 } from "@lucide/vue";
import { useIntersectionObserver } from "@vueuse/core";
import { computed, onMounted, useTemplateRef, watch, type ComponentPublicInstance } from "vue";

/**
 * The in-app notification centre (Note.md §9): a panel anchored to the side rail's bell.
 *
 * It is a `Dialog` positioned as a left-hand panel rather than a popover, for two reasons. The first
 * is that `popover` is not among the shadcn-vue components installed in this project and only the
 * project owner runs the CLI (CLAUDE.md §3), so hand-writing one is not an option. The second is that
 * this component does not own the bell: the rail mounts it, and a component that anchors itself to an
 * element it cannot see would depend on the rail's stacking context and its overflow. A dialog is
 * self-positioning, brings its own focus trap, escape handling and outside-click, and can be mounted
 * anywhere in the shell.
 *
 * Nothing is passed in. `centreOpen` is the store's, because the rail's bell toggles it and so does
 * opening a notification.
 */

onMounted(() => {
    // The rail's badge is a lie until the first page has been fetched, and the rail should not have
    // to know that. One fetch per tab; the socket keeps it current afterwards.
    void ensureNotificationsLoaded();
});

// Retries a first load that failed, which is the only thing `ensureNotificationsLoaded` still does
// after it has succeeded once.
watch(centreOpen, (open) => {
    if (open) {
        void ensureNotificationsLoaded();
    }
});

// --- the next page ------------------------------------------------------------------------------

/**
 * Paging by scrolling, the same way the start page's results do. The button that used to sit here
 * asked a second time for what arriving at the bottom of the list had already asked, and it had the
 * further problem of being the thing at the end of the list — so reaching the last notification meant
 * reaching a button rather than more notifications.
 *
 * `root` is the panel's own scroller rather than the viewport: this list is inside a dialog, and a
 * dialog is not the window.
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

/** Read as well as unread, and everything below the fold — so it is asked about first. */
async function confirmClear(): Promise<void> {
    const agreed = await requestConfirmation("Clear all notifications?", {
        description: "Every notification is deleted, including the ones further down than you have scrolled.",
        confirmLabel: "Clear all"
    });
    if (agreed) {
        await clearAll();
    }
}

/** Nothing loaded and nothing further to load: there is nothing for either button to act on. */
const empty = computed(() => notifications.value.length === 0 && !hasMore.value);
</script>

<template>
    <Dialog v-model:open="centreOpen">
        <DialogContent
            class="top-0 bottom-0 left-0 flex h-full w-full max-w-[calc(100%-2rem)] translate-x-0 translate-y-0 flex-col gap-0 rounded-none border-y-0 border-l-0 p-0 sm:max-w-96"
            data-testid="notification-centre"
        >
            <DialogHeader class="flex-row items-center gap-2 border-b px-4 py-3 text-left">
                <DialogTitle class="text-base">Notifications</DialogTitle>
                <span
                    v-if="unreadCount > 0"
                    class="rounded-full bg-primary px-1.5 py-0.5 text-xs font-medium text-primary-foreground"
                    data-testid="notification-unread-badge"
                >
                    {{ unreadCount }}
                </span>
                <DialogDescription class="sr-only">
                    What your workflows have told you about, newest first.
                </DialogDescription>

                <!-- `mr-6` keeps the pair clear of the dialog's own close button. -->
                <div class="mr-6 ml-auto flex items-center gap-1">
                    <Button
                        size="sm"
                        variant="ghost"
                        class="px-2"
                        :disabled="unreadCount === 0"
                        data-testid="notification-mark-all"
                        @click="markAllRead()"
                    >
                        Mark all read
                    </Button>
                    <Button
                        size="sm"
                        variant="ghost"
                        class="px-2"
                        :disabled="empty"
                        data-testid="notification-clear-all"
                        @click="confirmClear()"
                    >
                        Clear all
                    </Button>
                </div>
            </DialogHeader>

            <ScrollArea ref="listArea" class="min-h-0 flex-1">
                <div data-testid="notification-list">
                    <template v-if="loading && notifications.length === 0">
                        <Skeleton v-for="index in 3" :key="index" class="mx-4 my-3 h-14" />
                    </template>

                    <div
                        v-else-if="notifications.length === 0"
                        class="flex flex-col items-center gap-2 px-6 py-16 text-center"
                        data-testid="notification-empty"
                    >
                        <BellOff class="size-6 text-muted-foreground" />
                        <p class="text-sm text-muted-foreground">Nothing here yet.</p>
                        <p class="max-w-60 text-xs text-muted-foreground">
                            Nothing notifies you on its own. Add a <em>Notify</em> step to a workflow and this is where
                            it lands.
                        </p>
                    </div>

                    <NotificationRow
                        v-for="notification in notifications"
                        :key="notification.id"
                        :notification="notification"
                    />

                    <!--
                        The next page, asked for by arriving at it rather than by pressing a button
                        that says so. The sentinel sits a screenful below the last row (`rootMargin`),
                        so the request is already in flight by the time the end of the list is on
                        screen.
                    -->
                    <div
                        v-if="hasMore"
                        ref="sentinel"
                        class="flex justify-center py-4 text-xs text-muted-foreground"
                        data-testid="notification-more"
                    >
                        <Loader2 v-if="loading" class="size-4 animate-spin" />
                    </div>
                </div>
            </ScrollArea>
        </DialogContent>
    </Dialog>
</template>
