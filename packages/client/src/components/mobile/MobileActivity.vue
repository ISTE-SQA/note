<script setup lang="ts">
import MobileScreen from "@/components/mobile/MobileScreen.vue";
import NotificationCentre from "@/components/notifications/NotificationCentre.vue";
import { centreOpen, clearAll, hasMore, markAllRead, notifications, unreadCount } from "@/state/notifications";
import { Badge } from "@note/ui/badge";
import { Button } from "@note/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@note/ui/dropdown-menu";
import { CheckCheck, Ellipsis, Trash2 } from "@lucide/vue";
import { computed, onBeforeUnmount, onMounted } from "vue";

/**
 * The notification tray as a full screen. Called Activity on the phone, because "Inbox" is what the
 * mail plugin calls a mailbox and a bottom bar has no room for "Notifications".
 *
 * It holds `centreOpen` for as long as it is on screen, which is what the store means by "the list is in
 * front of somebody": it is what stops a native notification from being raised for a row already on
 * screen, and opening a row closes the centre — which `MobileShell` reads as "go to the page".
 */
onMounted(() => {
    centreOpen.value = true;
});
onBeforeUnmount(() => {
    centreOpen.value = false;
});

const empty = computed(() => notifications.value.length === 0 && !hasMore.value);
</script>

<template>
    <MobileScreen title="Activity" :scroll="false" testid="mobile-activity-screen">
        <template #title>
            <span class="inline-flex items-center gap-2">
                Activity
                <Badge
                    v-if="unreadCount > 0"
                    class="border-transparent bg-brand px-1.5 py-0 text-brand-foreground"
                    data-testid="mobile-unread-badge"
                >
                    {{ unreadCount }}
                </Badge>
            </span>
        </template>
        <template #actions>
            <DropdownMenu>
                <DropdownMenuTrigger as-child>
                    <Button
                        variant="ghost"
                        size="icon"
                        class="size-11 shrink-0 text-muted-foreground"
                        aria-label="Activity menu"
                    >
                        <Ellipsis class="size-5" />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" class="w-48">
                    <DropdownMenuItem :disabled="unreadCount === 0" @select="markAllRead()">
                        <CheckCheck class="text-muted-foreground" />
                        Mark all read
                    </DropdownMenuItem>
                    <DropdownMenuItem :disabled="empty" @select="clearAll()">
                        <Trash2 class="text-muted-foreground" />
                        Clear all
                    </DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
        </template>

        <NotificationCentre screen class="min-h-0 flex-1 border-t" />
    </MobileScreen>
</template>
