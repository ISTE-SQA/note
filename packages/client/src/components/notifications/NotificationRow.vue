<script setup lang="ts">
import { sourceName } from "@/components/notifications/source";
import { dismiss, openNotification, runAction } from "@/state/notifications";
import { Badge } from "@note/ui/badge";
import { Button } from "@note/ui/button";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@note/ui/hover-card";
import { ScrollArea } from "@note/ui/scroll-area";
import { RelativeTime } from "@note/ui/time";
import type { Notification, NotificationAction } from "@note/protocol";
import { X } from "@lucide/vue";
import { useResizeObserver } from "@vueuse/core";
import { computed, ref, useTemplateRef } from "vue";

/**
 * One notification in the centre (Note.md §9).
 *
 * The row itself is the "open" affordance — a notification is about a container, and clicking the
 * thing you were told about is the gesture people already have.
 *
 * ### One button, not a button inside a button
 *
 * The row used to be a `div` with `role="button"` and a `tabindex`, with the dismiss control and up
 * to four action buttons nested inside it. That is not a thing a browser or a screen reader can make
 * sense of: an interactive element inside another interactive element has no defined activation, the
 * inner buttons had to `@click.stop` their way out of the outer one's handler, and the row itself
 * — a `div` — had no focus ring of its own to show where the keyboard was.
 *
 * The title is now the button, and it stretches over the row with an `::after`. That is one real
 * `<button>` with the platform's own activation, focus and ring behaviour; the dismiss and the
 * actions are its **siblings**, lifted over the stretched layer with `z-10` rather than escaping it
 * with `stopPropagation`. `RelativeTime` is lifted too, because its exact-moment tooltip is a
 * `data-tip` hover (ADR 0018) and a layer over the top of it would swallow every pointer that
 * reached for it.
 *
 * ### The rest of the body, on hover
 *
 * A body is up to two thousand characters and a row shows two lines of it, so most of what a
 * workflow said was only reachable by opening the thing it was about. A `HoverCard` says the rest
 * without moving anything: un-clamping the paragraph in place would push every row below it down
 * while the pointer is resting on one, which in a list is the worst moment to move something.
 *
 * It opens **only when there is more to show**. `clamped` is measured rather than guessed — a
 * paragraph with `line-clamp-2` overflows its own box, so `scrollHeight > clientHeight` is the
 * question, asked again whenever the element resizes. A card that appears and repeats what is
 * already legible is a card that teaches people to ignore it.
 */
const props = defineProps<{ notification: Notification }>();

const unread = computed(() => props.notification.readAt === null);

/** A plugin id is not a name. See `source.ts` — the registry knows what to call this. */
const source = computed(() => sourceName(props.notification.source));

/**
 * `updatedAt` rather than `createdAt`: a deduplicated row's interesting moment is the last emission
 * it absorbed, not the first. The wording and the clock behind it are {@link RelativeTime}'s, which
 * every timestamp in the shell shares.
 */

const body = useTemplateRef<HTMLElement>("body");
const clamped = ref(false);

// Fires once when the element arrives, which is what makes this survive being mounted inside a
// popover that is still animating open: a transform does not change either number, but a row that
// has not been laid out yet has both at zero.
useResizeObserver(body, ([entry]) => {
    const element = entry?.target as HTMLElement | undefined;
    clamped.value = element !== undefined && element.scrollHeight > element.clientHeight + 1;
});

function act(action: NotificationAction): void {
    void runAction(props.notification, action);
}
</script>

<template>
    <HoverCard :open-delay="400" :close-delay="100">
        <HoverCardTrigger as-child>
            <li
                class="group relative flex items-start gap-2.5 border-b px-3 py-2.5 last:border-b-0 hover:bg-accent/50"
                data-testid="notification-row"
                :data-notification-id="notification.id"
                :data-unread="unread ? 'true' : 'false'"
            >
                <!--
                    The unread mark is a dot rather than a background wash: rows sit next to each other
                    and a tinted row reads as "selected" in every other list in this shell.
                    Brand-coloured, because that is what unread is on the rail's bell — one colour for
                    one idea.
                -->
                <span
                    class="mt-1.5 size-2 shrink-0 rounded-full"
                    :class="unread ? 'bg-brand' : 'bg-transparent'"
                    :aria-label="unread ? 'Unread' : undefined"
                />

                <div class="min-w-0 flex-1">
                    <div class="flex items-start gap-2">
                        <!--
                            The whole row, as one button. `after:inset-0` is what makes the hit area
                            the row rather than the words; the ring is drawn on that same layer, so
                            tabbing to a notification outlines the notification.
                        -->
                        <button
                            type="button"
                            class="min-w-0 flex-1 text-left text-sm outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
                            :class="unread ? 'font-medium' : 'text-muted-foreground'"
                            data-testid="notification-open"
                            @click="openNotification(notification)"
                        >
                            {{ notification.title }}
                        </button>

                        <Badge
                            v-if="notification.count > 1"
                            variant="secondary"
                            class="relative z-10 px-1.5 py-0"
                            data-testid="notification-count"
                            :aria-label="`Raised ${notification.count} times`"
                        >
                            ×{{ notification.count }}
                        </Badge>
                    </div>

                    <p
                        v-if="notification.body"
                        ref="body"
                        class="mt-0.5 line-clamp-2 text-xs text-muted-foreground"
                        data-testid="notification-body"
                        :data-clamped="clamped ? 'true' : 'false'"
                    >
                        {{ notification.body }}
                    </p>

                    <!--
                        Who said it and when, under what they said. It was above the title — so the
                        first thing read on every row was `dev.note.document · export.ready`, which is
                        the mute key (§9) and not news. The kind stays because it is the other half of
                        that key and the only classification a source gives, but it is the last thing
                        on the row now.
                    -->
                    <p class="mt-1 flex items-baseline gap-1.5 text-xs text-muted-foreground">
                        <span class="truncate">{{ source }} · {{ notification.kind }}</span>
                        <RelativeTime :value="notification.updatedAt" class="relative z-10 ml-auto shrink-0" />
                    </p>

                    <div v-if="notification.actions.length > 0" class="relative z-10 mt-2 flex flex-wrap gap-2">
                        <Button
                            v-for="action in notification.actions"
                            :key="action.id"
                            size="xs"
                            variant="outline"
                            data-testid="notification-action"
                            :data-action-id="action.id"
                            @click="act(action)"
                        >
                            {{ action.label }}
                        </Button>
                    </div>
                </div>

                <!--
                    Ghost on a row that also lights up on hover: the row's wash is `accent/50` so that
                    the button's own `accent` still reads on top of it. At full strength the two were
                    the same colour and pointing at the dismiss showed nothing.
                -->
                <Button
                    size="icon-xs"
                    variant="ghost"
                    class="relative z-10 shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                    aria-label="Dismiss"
                    data-tip="Dismiss"
                    data-testid="notification-dismiss"
                    @click="dismiss(notification.id)"
                >
                    <X />
                </Button>
            </li>
        </HoverCardTrigger>

        <!--
            To the right, because the tray is against the left edge of the window and the rest of it
            is empty. `z-[60]` puts it over the tray it belongs to rather than under it — the shell's
            ladder is 50 for a popup, and this one is opened from inside one.
        -->
        <HoverCardContent
            v-if="clamped"
            side="right"
            align="start"
            :side-offset="12"
            :collision-padding="8"
            class="z-[60] w-96 p-0"
            data-testid="notification-preview"
        >
            <div class="border-b px-3 py-2">
                <p class="text-sm font-medium">{{ notification.title }}</p>
                <p class="mt-0.5 text-xs text-muted-foreground">{{ source }} · {{ notification.kind }}</p>
            </div>
            <!--
                Bounded in a `vh`, and never in a percentage: a `ScrollArea` under a box sized by
                `max-height` does not scroll at all — see `@note/ui/base.css`. Two thousand characters
                is the protocol's ceiling for a body, which is taller than some windows.
            -->
            <ScrollArea class="scroll-area-bounded" style="--scroll-area-bound: min(50vh, 24rem)">
                <p class="px-3 py-2 text-sm whitespace-pre-line">{{ notification.body }}</p>
            </ScrollArea>
        </HoverCardContent>
    </HoverCard>
</template>
