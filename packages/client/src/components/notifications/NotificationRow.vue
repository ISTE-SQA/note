<script setup lang="ts">
import { Button } from "@/components/ui/button";
import { dismiss, openNotification, runAction } from "@/state/notifications";
import type { Notification, NotificationAction } from "@note/protocol";
import { X } from "@lucide/vue";
import { computed } from "vue";

/**
 * One notification in the centre (Note.md §9).
 *
 * The row itself is the "open" affordance — a notification is about a container, and clicking the
 * thing you were told about is the gesture people already have. Its buttons therefore stop the click
 * from reaching the row, so dismissing something never opens it on the way out.
 */
const props = defineProps<{ notification: Notification }>();

const unread = computed(() => props.notification.readAt === null);

/**
 * `updatedAt` rather than `createdAt`: a deduplicated row's interesting moment is the last emission
 * it absorbed, not the first. Not ticking on a timer is deliberate — the centre is unmounted while it
 * is closed, so every open recomputes these, and a panel full of per-row intervals buys nothing.
 */
const when = computed(() => relative(props.notification.updatedAt));

const absolute = computed(() => new Date(props.notification.updatedAt).toLocaleString());

const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ["year", 31_536_000_000],
    ["month", 2_592_000_000],
    ["week", 604_800_000],
    ["day", 86_400_000],
    ["hour", 3_600_000],
    ["minute", 60_000]
];

function relative(iso: string): string {
    const delta = Date.parse(iso) - Date.now();
    if (Number.isNaN(delta)) {
        return "";
    }
    for (const [unit, size] of units) {
        if (Math.abs(delta) >= size) {
            return formatter.format(Math.round(delta / size), unit);
        }
    }
    return "just now";
}

function act(action: NotificationAction): void {
    void runAction(props.notification, action);
}
</script>

<template>
    <div
        class="group flex cursor-pointer items-start gap-3 border-b px-4 py-3 text-left hover:bg-accent hover:text-accent-foreground"
        role="button"
        tabindex="0"
        data-testid="notification-row"
        :data-notification-id="notification.id"
        :data-unread="unread ? 'true' : 'false'"
        @click="openNotification(notification)"
        @keydown.enter.prevent="openNotification(notification)"
        @keydown.space.prevent="openNotification(notification)"
    >
        <!-- The unread mark is a dot rather than a background wash: rows sit next to each other and a
             tinted row reads as "selected" in every other list in this shell. -->
        <span
            class="mt-1.5 size-2 shrink-0 rounded-full"
            :class="unread ? 'bg-primary' : 'bg-transparent'"
            :aria-label="unread ? 'Unread' : undefined"
        />

        <div class="min-w-0 flex-1">
            <div class="flex items-baseline gap-2">
                <span class="truncate text-xs text-muted-foreground">
                    {{ notification.source }} · {{ notification.kind }}
                </span>
                <span
                    v-if="notification.count > 1"
                    class="rounded bg-muted px-1 text-xs text-muted-foreground"
                    data-testid="notification-count"
                >
                    ×{{ notification.count }}
                </span>
                <span class="ml-auto shrink-0 text-xs text-muted-foreground" :title="absolute">{{ when }}</span>
            </div>

            <p class="mt-0.5 truncate text-sm" :class="unread ? 'font-medium' : 'text-muted-foreground'">
                {{ notification.title }}
            </p>

            <p v-if="notification.body" class="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                {{ notification.body }}
            </p>

            <div v-if="notification.actions.length > 0" class="mt-2 flex flex-wrap gap-2">
                <Button
                    v-for="action in notification.actions"
                    :key="action.id"
                    size="xs"
                    variant="outline"
                    data-testid="notification-action"
                    :data-action-id="action.id"
                    @click.stop="act(action)"
                >
                    {{ action.label }}
                </Button>
            </div>
        </div>

        <Button
            size="icon-xs"
            variant="ghost"
            class="shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
            aria-label="Dismiss"
            data-testid="notification-dismiss"
            @click.stop="dismiss(notification.id)"
        >
            <X />
        </Button>
    </div>
</template>
