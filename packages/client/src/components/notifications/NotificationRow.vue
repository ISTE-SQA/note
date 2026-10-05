<script setup lang="ts">
import { notificationIcon, notificationTint } from "@/components/notifications/appearance";
import { leaveDuration, swipeOpacity, swipeOutcome, VelocityTracker } from "@/lib/swipe-dismiss";
import { dismiss, openNotification, runAction } from "@/state/notifications";
import { Badge } from "@note/ui/badge";
import { Button } from "@note/ui/button";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@note/ui/hover-card";
import { ScrollArea } from "@note/ui/scroll-area";
import { RelativeTime } from "@note/ui/time";
import type { Notification, NotificationAction } from "@note/protocol";
import { X } from "@lucide/vue";
import { useResizeObserver } from "@vueuse/core";
import { computed, onBeforeUnmount, ref, useTemplateRef } from "vue";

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
 * ### The glyph, and the line that used to be under the title
 *
 * Every row carried `Note itself · workflow.notify` as its last line. That is the mute key of §9 —
 * the pair the settings dialog matches a rule against — and as a *label* it was a lie by the time it
 * shipped: since ADR 0053 nothing notifies on its own initiative, so the kind is `workflow.notify` on
 * every row there is. A line that says the same fourteen characters under every notification is a
 * line nobody reads and everybody has to look past. It is gone; the mute key — one per workflow since
 * ADR 0053 — lives in the settings dialog, which is where a person acts on it.
 *
 * What is in its place is a **glyph**, and the glyph is the emitter's to choose (`appearance.ts`):
 * a lucide name and one of the eight palette colours, set on the workflow's Notify step or wired
 * into it from a step that worked out how much this one matters. So the thing that distinguishes one
 * row from another is now something somebody chose, rather than something the platform repeated.
 *
 * The time went with it, to the bottom right corner — where it costs no line of its own and is flush
 * with the row's edge. It is not in the *top* right because the dismiss button is, and a control that
 * only appears on hover must not reserve a timestamp's width on every row that nobody is pointing at.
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
/**
 * `swipe`: the phone's Activity screen, which is a page of its own and gives the row the page's ground
 * to slide over. Every row can be flicked away wherever it is drawn; this only decides the paint.
 */
const props = defineProps<{ notification: Notification; swipe?: boolean }>();

const unread = computed(() => props.notification.readAt === null);

/** The emitter's glyph, its default, and the colour to draw it in. See `appearance.ts`. */
const icon = computed(() => notificationIcon(props.notification));
const tint = computed(() => notificationTint(props.notification));

/**
 * `createdAt`, the moment the list is sorted by (`byNewest`, and the server's keyset). It used to be
 * `updatedAt`, for a deduplicated row whose last emission would be its interesting moment — but the
 * server never deduplicates, and marking a row read moves its `updatedAt`, so a row read an hour later
 * said "now" from halfway down the list and the centre looked out of order. The wording and the clock
 * behind it are {@link RelativeTime}'s, which every timestamp in the shell shares.
 */

const body = useTemplateRef<HTMLElement>("body");
const clamped = ref(false);

/**
 * Whether this row is too short to show the dismiss button and the timestamp at once.
 *
 * They share the right-hand corner — the X at the top of it, the time at the bottom — and on a row
 * with a body there is a line between them, so both stay visible while the pointer is on the row. A
 * row that is only a title is *one line tall*, and there the two are the same place: the X is drawn
 * over the time, and a 24px chip does not quite cover the word "now", so a stub of it sticks out
 * beside the button. Measured at 4px for "now" and more for "5 min", which reads as a rendering
 * fault rather than as a control.
 *
 * So on those rows the time steps aside instead of being half-covered. A row with neither a body nor
 * actions is the one-line case; a title long enough to wrap makes it two lines and this then gives up
 * the timestamp for the moment the pointer is on it, which is the whole cost of not measuring.
 */
const tight = computed(() => props.notification.body === null && props.notification.actions.length === 0);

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

// --- the swipe ------------------------------------------------------------------------------------

/**
 * Sideways, either way, dismisses — the gesture every phone's notification shade has, and the only
 * one here: the dismiss button appears on hover, and a finger does not hover.
 *
 * It is Android's, and the numbers and the reasons for them are in `lib/swipe-dismiss.ts`. The row
 * follows the finger one to one once the movement is plainly sideways (`touch-pan-y` leaves vertical
 * movement to the list's scroller), fading as it goes. Let go and it leaves in the direction it was
 * going if it was **flicked** or had been dragged a third of the way; short of both it springs back.
 * The flick is the point: a quick short throw is enough, where it used to take a long drag.
 *
 * **Everywhere, and with anything that can swipe** (2026-10-06). It was the phone's only, for a finger
 * only, on the grounds that a mouse has the button — but the button is a hover target in a corner, and
 * a laptop has a gesture for "away" in the trackpad under the hand, which is what reaching for the
 * centre on the desktop app was missing. So:
 *
 * - **A finger or a mouse** drags the row. Until the movement is plainly sideways a mouse is still
 *   selecting text, as it would anywhere; once it is, the selection is dropped and the row is the
 *   drag's. The click a mouse produces at the end of a drag is swallowed the same way a finger's is.
 * - **Two fingers on a trackpad** arrive as horizontal `wheel` events, and move the row by their
 *   deltas. There is no lift to wait for, so the gesture ends when the deltas stop
 *   ({@link WHEEL_SETTLE_MS}), and the momentum the platform adds after the fingers leave counts as
 *   distance — which is what makes a quick two-finger flick enough, as a finger's is.
 */
const SWIPE_SLOP = 8;
const SPRING_MS = 200;
const row = useTemplateRef<HTMLElement>("row");
const offset = ref(0);
/** Whether the finger has the row, which is when it moves without a transition. */
const dragging = ref(false);
const leaving = ref(false);
/** The transition the row is let go with: a spring back, or a leave at the finger's own speed. */
const release = ref(`transform ${SPRING_MS}ms ease-out, opacity ${SPRING_MS}ms ease-out`);
const tracker = new VelocityTracker();
let start: { x: number; y: number; id: number; sideways: boolean } | undefined;
/** Set by a swipe, read by the click that a touch can still produce after it, which it swallows. */
let swallowClick = false;

/** How long after the last horizontal `wheel` event a trackpad swipe counts as over. */
const WHEEL_SETTLE_MS = 140;
/** A `wheel` in lines (Firefox, some mice) is about this many pixels a line. */
const WHEEL_LINE_PX = 16;
let wheel: { timer: number } | undefined;

function width(): number {
    return row.value?.offsetWidth || 320;
}

function onPointerDown(event: PointerEvent): void {
    if (leaving.value || wheel || (event.pointerType === "mouse" && event.button !== 0)) {
        return;
    }
    start = { x: event.clientX, y: event.clientY, id: event.pointerId, sideways: false };
    tracker.reset();
    tracker.add(event.timeStamp, event.clientX, event.clientY);
}

function onPointerMove(event: PointerEvent): void {
    if (!start || event.pointerId !== start.id) {
        return;
    }
    tracker.add(event.timeStamp, event.clientX, event.clientY);
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (!start.sideways) {
        // Whichever way the finger first goes past the slop decides it, as Android's does: down is
        // the scroller's (which will also cancel this pointer), sideways is the row's. Before
        // either it can still be a tap.
        if (Math.abs(dy) > SWIPE_SLOP && Math.abs(dy) >= Math.abs(dx)) {
            start = undefined;
            return;
        }
        if (Math.abs(dx) <= SWIPE_SLOP || Math.abs(dx) <= Math.abs(dy)) {
            return;
        }
        start.sideways = true;
        dragging.value = true;
        row.value?.setPointerCapture(event.pointerId);
        if (event.pointerType === "mouse") {
            // The press began a text selection in the body, which the row is now carrying away.
            window.getSelection()?.removeAllRanges();
        }
    }
    offset.value = dx;
}

function onPointerUp(event: PointerEvent): void {
    if (!start || event.pointerId !== start.id) {
        return;
    }
    const velocity = tracker.release(event.timeStamp, event.clientX, event.clientY);
    const sideways = start.sideways;
    start = undefined;
    dragging.value = false;
    if (!sideways) {
        return;
    }
    // A touch that moved usually produces no click at all, so this must not outlive the gesture and
    // eat the next honest tap.
    swallowClick = true;
    window.setTimeout(() => (swallowClick = false), 400);
    letGo(velocity);
}

/** The end of a swipe, however it was made: leave towards a side, or spring back. */
function letGo(velocity: { x: number; y: number }): void {
    const rowWidth = width();
    const side = swipeOutcome({ offset: offset.value, width: rowWidth, velocity });
    if (side === 0) {
        release.value = `transform ${SPRING_MS}ms ease-out, opacity ${SPRING_MS}ms ease-out`;
        offset.value = 0;
        return;
    }
    // Linear, at the finger's own speed: an easing would start faster than the flick and then brake,
    // and the row would look launched rather than let go.
    const duration = leaveDuration(offset.value, rowWidth, velocity.x);
    release.value = `transform ${duration}ms linear, opacity ${duration}ms linear`;
    leaving.value = true;
    offset.value = side * rowWidth;
    // After the row has left rather than while it is leaving: the store drops it at once, and a row
    // that vanishes mid-flight looks like a glitch instead of a gesture that finished.
    window.setTimeout(() => void dismiss(props.notification.id), duration);
}

/**
 * A two-finger swipe on a trackpad. Only one that is mostly sideways, and only from its first event:
 * a scroll down the list that drifts is still the list's, and a swipe that drifts is still the row's.
 */
function onWheel(event: WheelEvent): void {
    if (leaving.value || start) {
        return;
    }
    if (!wheel && (event.deltaX === 0 || Math.abs(event.deltaX) <= Math.abs(event.deltaY))) {
        return;
    }
    event.preventDefault();
    const scale = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? WHEEL_LINE_PX : 1;
    if (!wheel) {
        tracker.reset();
        tracker.add(event.timeStamp, 0, 0);
        wheel = { timer: 0 };
        dragging.value = true;
    }
    window.clearTimeout(wheel.timer);
    // Content follows the fingers, as a scroll does: fingers moving left are a positive `deltaX`.
    offset.value -= event.deltaX * scale;
    tracker.add(event.timeStamp, offset.value, 0);
    wheel.timer = window.setTimeout(endWheel, WHEEL_SETTLE_MS);
}

function endWheel(): void {
    wheel = undefined;
    dragging.value = false;
    // The speed over the last events, not at the moment the silence was noticed: by then the deltas
    // have been still for longer than a finger may rest, and every swipe would read as a slow drag.
    letGo(tracker.velocity());
}

onBeforeUnmount(() => window.clearTimeout(wheel?.timer));

function onPointerCancel(): void {
    start = undefined;
    dragging.value = false;
    if (!leaving.value) {
        release.value = `transform ${SPRING_MS}ms ease-out, opacity ${SPRING_MS}ms ease-out`;
        offset.value = 0;
    }
}

function onClickCapture(event: MouseEvent): void {
    if (swallowClick) {
        swallowClick = false;
        event.preventDefault();
        event.stopPropagation();
    }
}

/**
 * At rest the row keeps the transition and nothing else: dropping the whole style the moment the
 * offset reached 0 dropped the transition with it, so the row snapped home instead of springing. And
 * not a `translateX(0)` either — a transform on every row would make each one a stacking context
 * for nothing.
 */
const swipeStyle = computed(() => {
    if (offset.value === 0 && !leaving.value && !dragging.value) {
        return { transition: release.value };
    }
    return {
        transform: `translateX(${offset.value}px)`,
        opacity: String(swipeOpacity(offset.value, width())),
        transition: dragging.value ? "none" : release.value
    };
});
</script>

<template>
    <HoverCard :open-delay="400" :close-delay="100">
        <HoverCardTrigger as-child>
            <!--
                The unread mark is the **left edge of the row**, in the brand colour — the same colour
                unread is on the rail's bell and in the tray's header, so one colour still means one
                idea. A read row keeps the border and loses the colour, so nothing shifts when a row
                is read under the pointer.

                It was a dot, in the slot the glyph now occupies. Moving it to the edge is not only
                for the room: a dot and an icon side by side are two marks competing to be the thing
                you look at first, and only one of them says what the notification *is*. A tinted row
                was the other candidate and is still wrong — every other list in this shell tints a
                row to mean "selected".
            -->
            <li
                ref="row"
                class="group relative flex items-start gap-2.5 border-b border-l-2 py-2.5 pr-3 pl-2.5 last:border-b-0 hover:bg-accent/50"
                :class="[
                    unread ? 'border-l-brand' : 'border-l-transparent',
                    'touch-pan-y',
                    swipe && 'bg-background',
                    dragging && 'select-none'
                ]"
                :style="swipeStyle"
                @pointerdown="onPointerDown"
                @pointermove="onPointerMove"
                @pointerup="onPointerUp"
                @pointercancel="onPointerCancel"
                @wheel="onWheel"
                @click.capture="onClickCapture"
                data-testid="notification-row"
                :data-notification-id="notification.id"
                :data-unread="unread ? 'true' : 'false'"
            >
                <!--
                    `mt-0.5` puts the glyph on the title's cap height rather than on its box. A read
                    row's icon is dimmed with the rest of it, colour and all — `opacity` and not a
                    second set of colour tokens, because the colour is the emitter's and there is no
                    honest "faded red" to swap in for red.
                -->
                <component
                    :is="icon"
                    class="mt-0.5 size-4 shrink-0"
                    :class="unread ? '' : 'opacity-60'"
                    :style="tint"
                    aria-hidden="true"
                    data-testid="notification-icon"
                    :data-icon-color="notification.color ?? ''"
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
                            <!-- The edge says "unread" to the eye and to nothing else. -->
                            <span v-if="unread" class="sr-only">Unread. </span>
                            {{ notification.title }}
                        </button>

                        <Badge
                            v-if="notification.count > 1"
                            variant="secondary"
                            class="relative z-10 shrink-0 px-1.5 py-0"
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
                    The bottom right corner, which is where it is because of what is in the *top*
                    right: the dismiss button.

                    On the title's line, the time was pushed a button's width in from the edge — the
                    dismiss holds its column whether or not it is showing, so the timestamp sat
                    forty-odd pixels short of the row's edge and read as floating rather than as
                    aligned to anything. `self-end` drops it to the bottom of whatever the row turned
                    out to be, so it is flush right in both directions and the two never contend for
                    the same corner.

                    On a row with no body there is only one line, so bottom right and top right are
                    the same place and the dismiss covers this while the pointer is on the row. That
                    is the right way round: the time is what you want at rest, and the X is what you
                    reached for.
                -->
                <RelativeTime
                    :value="notification.createdAt"
                    class="relative z-10 shrink-0 self-end text-xs text-muted-foreground"
                    :class="tight ? 'group-hover:opacity-0' : ''"
                    :data-tight="tight ? 'true' : 'false'"
                />

                <!--
                    Ghost on a row that also lights up on hover: the row's wash is `accent/50` so that
                    the button's own `accent` still reads on top of it. At full strength the two were
                    the same colour and pointing at the dismiss showed nothing.

                    **Out of the flow**, which is the fix: in it, this reserved its width on every row
                    including the ones nobody is pointing at. On a row too short for both, the time
                    steps aside for it instead of being half-covered — see {@link tight}.
                -->
                <Button
                    size="icon-xs"
                    variant="ghost"
                    class="absolute top-2 right-2 z-10 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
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
            <!-- The same glyph and the same colour as the row it was opened from, for the same reason
                 a dialog opened from a row repeats its title: so it is plainly about that one. -->
            <div class="flex items-start gap-2 border-b px-3 py-2">
                <component :is="icon" class="mt-0.5 size-4 shrink-0" :style="tint" aria-hidden="true" />
                <p class="min-w-0 flex-1 text-sm font-medium">{{ notification.title }}</p>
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
