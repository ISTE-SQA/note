<script setup lang="ts">
import NotificationRow from "@/components/notifications/NotificationRow.vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import {
    centreOpen,
    ensureNotificationsLoaded,
    hasMore,
    loadMore,
    loading,
    markAllRead,
    notifications,
    unreadCount
} from "@/state/notifications";
import { BellOff } from "@lucide/vue";
import { onMounted, watch } from "vue";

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
                    What plugins and the platform have told you about, newest first.
                </DialogDescription>

                <!-- `mr-6` keeps it clear of the dialog's own close button. -->
                <Button
                    class="mr-6 ml-auto"
                    size="sm"
                    variant="ghost"
                    :disabled="unreadCount === 0"
                    data-testid="notification-mark-all"
                    @click="markAllRead()"
                >
                    Mark all read
                </Button>
            </DialogHeader>

            <ScrollArea class="min-h-0 flex-1">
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
                            Plugins send notifications through the platform — new mail, a finished export, a mention.
                            What you would rather not hear about can be muted in Settings.
                        </p>
                    </div>

                    <NotificationRow
                        v-for="notification in notifications"
                        :key="notification.id"
                        :notification="notification"
                    />

                    <div v-if="hasMore" class="p-3">
                        <Button
                            class="w-full"
                            size="sm"
                            variant="outline"
                            :disabled="loading"
                            data-testid="notification-load-more"
                            @click="loadMore()"
                        >
                            {{ loading ? "Loading…" : "Load more" }}
                        </Button>
                    </div>
                </div>
            </ScrollArea>
        </DialogContent>
    </Dialog>
</template>
