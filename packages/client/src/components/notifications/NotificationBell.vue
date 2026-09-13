<script setup lang="ts">
import NotificationCentre from "@/components/notifications/NotificationCentre.vue";
import { centreOpen, ensureNotificationsLoaded, takeFocusBack, unreadCount } from "@/state/notifications";
import { Badge } from "@note/ui/badge";
import { Popover, PopoverContent, PopoverTrigger } from "@note/ui/popover";
import { cn } from "@note/ui/lib/utils";
import { Bell } from "@lucide/vue";
import { computed, onMounted } from "vue";

/**
 * The rail's bell, and the tray it opens (Note.md §9).
 *
 * The two are one component because a popover needs its trigger. The centre used to be mounted in
 * `App.vue`, next to the shell's dialogs, with the bell a separate button in `SideRail` that toggled
 * a shared `centreOpen`. Anchoring across that gap — `PopoverAnchor` with the bell's rectangle — is
 * possible and is the wrong shape: the press that reaches the bell is then an *outside* interaction,
 * so the tray dismisses on the pointer-down and the bell's own click reopens it, and the toggle never
 * closes. `PopoverTrigger` is what knows a press was its own; giving it the real button is cheaper
 * than reproducing what it knows.
 *
 * Nothing is passed in, and nothing is emitted. `centreOpen` stays the store's, because `Alt+B`
 * (`shell-bindings.ts`) opens this too and a keybinding has no component to talk to.
 *
 * `PopoverPortal` is why living inside the rail costs nothing: the tray is teleported to the body, so
 * it is not clipped by the rail's overflow and does not share its stacking context.
 *
 * ### Why this tile's label is `data-tip` and its neighbours' are reka's `Tooltip`
 *
 * Because one element cannot be both triggers. `TooltipTrigger as-child` and `PopoverTrigger` each
 * want to own the button — its attributes and, the part that matters, the element **reference** the
 * popper positions against. Wrapped either way round, the outer one wins and the inner one is left
 * holding nothing: the bell opened, `aria-expanded` flipped, and the tray sat at
 * `translate(0, -200%)` — floating-ui's parking spot for a popup with no reference — 1598 pixels
 * above the top of the window.
 *
 * `data-tip` (ADR 0018) is the shell's other tooltip and it is an *attribute*, so it has nothing to
 * own and nothing to fight over. It draws the same label, after the same 300ms, as the tiles either
 * side of this one.
 */
const props = defineProps<{ class?: string }>();

onMounted(() => {
    // The badge is a lie until the first page has been fetched. One fetch per tab, from the thing
    // that is always mounted; the socket keeps it current afterwards and the tray retries on open.
    void ensureNotificationsLoaded();
});

/** Capped visually: past nine the exact number stops being information a badge can carry. */
const badgeLabel = computed(() => (unreadCount.value > 9 ? "9+" : String(unreadCount.value)));
</script>

<template>
    <Popover v-model:open="centreOpen">
        <PopoverTrigger
            :class="cn(props.class, 'relative data-[state=open]:bg-accent data-[state=open]:text-accent-foreground')"
            :aria-label="unreadCount > 0 ? `Notifications, ${unreadCount} unread` : 'Notifications'"
            :data-tip="unreadCount > 0 ? `Notifications (${badgeLabel})` : 'Notifications'"
            data-tip-side="right"
            data-testid="rail-notifications"
        >
            <Bell class="size-5" />
            <!--
                The same `Badge`, the same brand colour and the same number as the tray's header.
                Small and tight against the tile, which is what the size overrides say — a count on a
                40px tile is not a count in a heading.
            -->
            <Badge
                v-if="unreadCount > 0"
                class="absolute top-0.5 right-0.5 h-4 min-w-4 border-transparent bg-brand px-1 text-[0.625rem] leading-none font-semibold text-brand-foreground"
                aria-hidden="true"
                data-testid="rail-unread-badge"
            >
                {{ badgeLabel }}
            </Badge>
        </PopoverTrigger>

        <!--
            Beside the rail rather than over it, and bottom-aligned with the bell, because that is
            where the bell is. `available-height` is floating-ui's answer for this placement, so a
            long list stops at the edge of the window and scrolls inside itself; a short one is as
            tall as it needs to be.
        -->
        <PopoverContent
            side="right"
            align="end"
            :side-offset="8"
            :collision-padding="8"
            class="flex max-h-(--reka-popover-content-available-height) w-96 flex-col overflow-hidden p-0"
            aria-label="Notifications"
            data-testid="notification-centre"
            @close-auto-focus="(event: Event) => !takeFocusBack() && event.preventDefault()"
        >
            <NotificationCentre />
        </PopoverContent>
    </Popover>
</template>
