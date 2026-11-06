<script setup lang="ts">
import MessageBody from "./MessageBody.vue";
import ReactionPicker from "./ReactionPicker.vue";
import { Button } from "@note/ui/button";
import { Popover, PopoverTrigger } from "@note/ui/popover";
import StatusDot from "./StatusDot.vue";
import ReactionMark from "./ReactionMark.vue";
import { avatarColours, initialsOf } from "../lib/avatar";
import { faceBackground, pictureLoaded } from "../lib/face";
import { startChatDrag } from "../lib/drag";
import { rememberReaction } from "../lib/frequent";
import { intendReaction, reactionAnswered, withPending } from "../lib/pending-reactions";
import { fullLabel, speakerName, timeLabel, type MessageInfo, type SheetReactions } from "../lib/config";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { CircleAlert, Clock, Loader2 } from "@lucide/vue";
import { computed, nextTick, ref, useTemplateRef } from "vue";

/**
 * One message, drawn the way a chat client draws one: a face, a name, a handle, a time, the words,
 * what people thought of it, and how many replies it has.
 *
 * All of it, because each part answers a question the others do not — the picture is how a person is
 * recognised at a glance, the display name is who they are, the handle is who to address, the time is
 * whether this is still happening. A transcript with only a name and a body is a log file.
 *
 * Consecutive messages from one person are a **run**: the second and third keep the words and drop
 * the header, with the time appearing on hover in the gutter. That is what every chat does, and it is
 * what makes a conversation read as speech rather than as rows.
 */
const props = defineProps<{
    ctx: ContainerContext;
    container: Container;
    info: MessageInfo;
    /** The message's markdown, read by the conversation before it drew any of this. */
    body: string;
    /** True when this continues the message above: same person, minutes apart. */
    run: boolean;
    /** `username → blobId` for the mirrored faces, and the container they are reached through. */
    avatars: Record<string, string>;
    serverId: string;
    /** `username → the person container and what they are doing`, for the dot and the profile. */
    people?: Map<string, { containerId: string; status: string; name?: string }>;
    /** This account's own handle on that server, so its own reactions can be shown as pressed. */
    self: string;
    /** Highlighted, because it is the message a thread panel is open on. */
    active?: boolean;
    /**
     * Lit up, because it is the message the box at the bottom is currently rewriting.
     *
     * Louder than `active` on purpose: a thread panel is visible beside the message it belongs to,
     * so that highlight only has to say "this one" — but a correction is a keystroke away from
     * replacing what this says, and the only other sign of it is three words above the box.
     */
    correcting?: boolean;
    /**
     * Just arrived at, by clicking a quote of this message. Lit for a moment and then not: it answers
     * "which one did I land on", which is a question that stops being asked the instant it is seen.
     */
    flash?: boolean;
    /**
     * Whether the server would still take a correction to this one — decided by the conversation,
     * which holds the policy and a clock that ticks (`Conversation.vue`). It only governs whether the
     * pencil is *offered*; the server checks again, and its clock is the one that counts.
     */
    canEdit?: boolean;
    /**
     * Sent from here and not a message yet (ADR 0025): the container is the draft and the body what was
     * written. Nothing can be done to it upstream — there is no upstream message to react to or thread
     * under — so the actions give way to where it is, and to Retry and Edit when it did not go.
     * `sent` is RocketChat having it while Note is still filing it: said no more, and no longer dimmed.
     */
    pending?: { state: "sending" | "queued" | "waiting" | "sent" | "failed"; error?: string };
}>();

const emit = defineEmits<{
    openThread: [Container];
    shown: [];
    /** Quote this message: it goes into the box below as an embed of itself (`quote.ts`). */
    quote: [Container];
    /** A quote drawn inside this message was clicked: take the reader to what it quotes. */
    jump: [containerId: string];
    /** Correct this message: the box below takes it over. */
    edit: [Container];
    /**
     * Right-clicked, with the pointer's place on screen. The menu itself is the conversation's,
     * because what may be done to a message depends on the server's editing policy and on which
     * account this is — neither of which a row knows, and both of which it would have to be told.
     */
    menu: [
        {
            x: number;
            y: number;
            above?: number;
            onClose?: () => void;
            /** Opened by a finger, so the actions belong in a sheet at the bottom rather than at the point. */
            touch?: boolean;
            /**
             * Reacting, for the sheet — which is the **only** way to a reaction on a phone.
             *
             * The smiley is on the hover toolbar, and a finger has no hover: the bar is drawn by
             * `group-hover/message` and a touch device never enters that state, so without this a
             * phone can read reactions and never leave one. It is passed rather than re-implemented
             * because everything reacting needs is here — what this account has already left, the
             * in-flight guard, and the RPC — and none of it is the sheet's business.
             */
            reactions?: SheetReactions;
        }
    ];
    /** Somebody's name or face was clicked: the conversation draws the card, beside where it happened. */
    person: [{ containerId: string; anchor: { x: number; y: number; width: number; height: number } }];
    /** A reaction on this message was just asked for: the chip it adds has to come into sight. */
    reacted: [];
    /** A message that did not go: send it again. */
    retry: [];
    /** A message that did not go: back into the box it was written in. */
    takeBack: [];
    /** A message that did not go: thrown away. */
    discard: [];
}>();

/** A message sent from here that has not arrived yet, and is not refused either. */
const onItsWay = computed(
    () => props.pending?.state === "sending" || props.pending?.state === "queued" || props.pending?.state === "waiting"
);
/** What the row says while it is on its way — one wording wherever it is drawn. */
const pendingLabel = computed(() => {
    const state = props.pending?.state;
    return {
        text: state === "sending" ? "Sending…" : state === "waiting" ? "Not sent yet, trying again" : "Waiting to send",
        attrs: {
            class: "inline-flex items-center gap-[0.3rem] text-[0.75rem] text-muted-foreground select-none",
            "data-tip": state === "waiting" ? props.pending?.error : undefined
        }
    };
});

const busy = ref("");
/** Whether the reaction palette is open. One message at a time, by construction. */
const picking = ref(false);

/**
 * Whether the hover bar has been built — **the first time it could be seen**, not with the row.
 *
 * The bar is a popover, its trigger, the palette and four buttons: seven components per message,
 * every one of them invisible until a pointer is over that row. A room opens fifty rows at once, so
 * building every bar up front was three hundred and fifty components mounted in the frame the reader
 * is waiting on, for the one or two rows anybody will hover. It is built on the way in instead — a
 * pointer entering the row, or focus arriving in it — which is before `group-hover` can show it.
 *
 * Tabbing forward into a row used to land on the bar, which comes first in it. Focus arriving from
 * before the row is therefore handed to the bar once it exists, so the order a keyboard walks is the
 * one it always was.
 */
const barBuilt = ref(false);
const bar = useTemplateRef<HTMLElement>("bar");

function buildBar(event: PointerEvent | FocusEvent): void {
    if (barBuilt.value) {
        return;
    }
    barBuilt.value = true;
    if (!(event instanceof FocusEvent)) {
        return;
    }
    const row = event.currentTarget as HTMLElement;
    const came = event.relatedTarget;
    if (
        came instanceof Node &&
        !row.contains(came) &&
        came.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING
    ) {
        void nextTick(() => bar.value?.querySelector<HTMLElement>("button")?.focus());
    }
}

/** The reactions as drawn: the mirror's, with what this account has just asked for laid over them. */
const reactions = computed(() => withPending(props.container.id, props.info.reactions, props.self));

/** What this account has already reacted with, so the palette can show those as pressed. */
const reacted = computed(() =>
    reactions.value.filter((reaction) => mine(reaction.usernames)).map((reaction) => reaction.emoji)
);

/** The ⋯ opens the same menu the right-click does, under the button rather than at the pointer. */
/**
 * The ⋯ button's menu: under the button, and out of the toolbar's way when it cannot go under it.
 *
 * Two things, both of which were wrong at the foot of a room. A menu with no room below it flips
 * about the point it was given — which here is *below the button*, so it landed on top of the bar it
 * was opened from; `above` gives it the top of the bar to clear instead. And the bar is
 * `z-10` inside the message's own stacking context while the menu is `z-7` in the view's, so the bar
 * drew over the open menu: it is taken off screen while the menu is up, which is what a bar of hover
 * actions is for anyway — the menu has all of them in it.
 */
function menuAt(event: MouseEvent): { x: number; y: number; above: number; onClose: () => void } {
    const button = event.currentTarget as HTMLElement;
    const box = button.getBoundingClientRect();
    const bar = button.closest<HTMLElement>("[data-slot=message-actions]")?.getBoundingClientRect();
    menuOpen.value = true;
    return {
        x: box.right - 8,
        y: box.bottom + 4,
        above: (bar ?? box).top - 4,
        onClose: () => {
            menuOpen.value = false;
        }
    };
}

/**
 * A right-click, which anchors at the pointer: there is nothing at that point to keep clear of, and
 * the flip about it is right. The bar still goes, for the other half of the reason — it is drawn over
 * the menu, and everything on it is in the menu.
 */
function menuAtPointer(event: MouseEvent): { x: number; y: number; onClose: () => void } {
    menuOpen.value = true;
    return {
        x: event.clientX,
        y: event.clientY,
        onClose: () => {
            menuOpen.value = false;
        }
    };
}

/** Whether this message's menu is up, which is what takes the hover bar off screen. */
const menuOpen = ref(false);

/**
 * A finger held on a message opens the same actions — and, crucially, **stops the browser selecting
 * the words underneath**, which is what a long press means to a phone otherwise.
 *
 * Not left to the `contextmenu` event, although Android does eventually send one. By the time it
 * arrives the selection has been made and the blue handles are up, and cancelling the event takes the
 * menu away without taking those back; a person then has a paragraph highlighted and no actions. So
 * the press is timed here and the selection is refused for the whole of it: `pressing` puts
 * `user-select: none` on the row from the first touch, before there is anything to select.
 *
 * 450ms is reka's `ContextMenuTrigger` rounded down a little (it uses 700, which for a menu that
 * replaces *nothing* is a long time to hold a finger still and wonder). `SLOP` is the same 8px the
 * shell's own long-press uses: past that the finger is scrolling the transcript, and a gesture that
 * survived a scroll would open a menu over a message that has moved.
 */
const LONG_PRESS_MS = 450;
const SLOP = 8;

const pressing = ref(false);
let held: ReturnType<typeof setTimeout> | undefined;
let from: { x: number; y: number } | undefined;

/** When a finger last landed on this row, so a `contextmenu` can tell a long press from a right-click. */
let touchedAt = 0;

function onPointerDown(event: PointerEvent): void {
    if (event.pointerType !== "touch" || props.pending) {
        return;
    }
    touchedAt = Date.now();
    // A tap on a button, a link, a reaction chip or a face is that control's, not the row's.
    if ((event.target as Element | null)?.closest("button, a, [data-slot=message-actions]")) {
        return;
    }
    pressing.value = true;
    from = { x: event.clientX, y: event.clientY };
    const { clientX: x, clientY: y } = event;
    held = setTimeout(() => {
        held = undefined;
        menuOpen.value = true;
        // The one piece of feedback a finger gets that a mouse does not need: nothing has moved on
        // screen yet, and without it the menu appears to arrive from nowhere.
        navigator.vibrate?.(8);
        emit("menu", {
            x,
            y,
            touch: true,
            onClose: endPress,
            reactions: sheetReactions()
        });
    }, LONG_PRESS_MS);
}

function onPointerMove(event: PointerEvent): void {
    if (!from || !held) {
        return;
    }
    if (Math.abs(event.clientX - from.x) > SLOP || Math.abs(event.clientY - from.y) > SLOP) {
        endPress();
    }
}

/**
 * Also the menu's `onClose`: the selection stays refused while the sheet is up, because letting go of
 * the finger to reach for an action would otherwise hand the words back to the browser mid-gesture.
 */
function endPress(): void {
    if (held !== undefined) {
        clearTimeout(held);
        held = undefined;
    }
    from = undefined;
    pressing.value = false;
    menuOpen.value = false;
}

/**
 * Android sends `contextmenu` after the press we have already answered. It is cancelled either way —
 * the row's own menu is what a right-click means here — but it must not open a second one.
 */
function onContextMenu(event: MouseEvent): void {
    event.preventDefault();
    if (props.pending || pressing.value || menuOpen.value) {
        return;
    }
    // A long press this row did not time itself — one that began on a control the press leaves
    // alone — still came from a finger, and a finger gets the sheet, never the pointer's menu at a
    // point under the hand. Chrome's `contextmenu` says so itself; `touchedAt` is for a WebView that
    // sends a plain `MouseEvent`.
    if ((event as PointerEvent).pointerType === "touch" || Date.now() - touchedAt < 1_500) {
        menuOpen.value = true;
        emit("menu", {
            x: event.clientX,
            y: event.clientY,
            touch: true,
            onClose: endPress,
            reactions: sheetReactions()
        });
        return;
    }
    emit("menu", menuAtPointer(event));
}

/**
 * What the sheet needs to react — and to say **who already did**, which a desktop reads off the chip's
 * hover tooltip and a finger never gets to see. Names where the room knows them, handles otherwise.
 */
function sheetReactions(): SheetReactions {
    return {
        mine: reacted.value,
        pick,
        present: reactions.value.map((reaction) => ({
            emoji: reaction.emoji,
            mine: mine(reaction.usernames),
            names: reaction.usernames.map((username) => props.people?.get(username)?.name || `@${username}`)
        }))
    };
}

function pick(emoji: string): void {
    picking.value = false;
    const adding = !reacted.value.includes(emoji);
    if (adding) {
        // Only what was chosen, never what was taken back: undoing a reaction says nothing about
        // wanting it near to hand (`frequent.ts`).
        rememberReaction(emoji);
    }
    void react(emoji, adding);
}

const name = computed(() => speakerName(props.info));
const avatarUrl = computed(() => {
    const blobId = props.avatars[props.info.username];
    return blobId && props.serverId ? props.ctx.blobs.contentUrl(blobId, props.serverId) : "";
});
const colours = computed(() => avatarColours(props.info.username, props.info.authorName));
const person = computed(() => props.people?.get(props.info.username));

/**
 * The face and the name are ways in to the person (§7.7) — and what they open is a **card beside the
 * click**, not a tab. Reading a conversation and wondering who somebody is are the same moment, and a
 * client that answers the second by taking away the first has answered the wrong question. The card
 * offers the tab, for when that is what was wanted.
 *
 * Only when there is somewhere to go: a handle the mirror has not made a container for yet stays a
 * picture, rather than a button that looks pressable and is not.
 */
function openPerson(event: MouseEvent): void {
    const containerId = person.value?.containerId;
    if (!containerId) {
        return;
    }
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    emit("person", {
        containerId,
        anchor: { x: box.x, y: box.y, width: box.width, height: box.height }
    });
}
/**
 * A click on the face or the name opens a card; it does not *focus* the button it landed on.
 *
 * It used to, and the button then kept that focus underneath the card — so the next bare modifier
 * key, Shift for a capital letter or Win+Shift+S for a screenshot, made Chromium promote it to
 * `:focus-visible` and draw the blue ring around somebody's name: "my username has a weird bluish
 * border". Chromium re-reads that heuristic on an element that already has focus
 * (`focus-visible-turns-on-with-a-modifier`). Keeping the pointer from moving focus is the whole fix;
 * Tab still reaches the button, and a keyboard user still gets the ring they need.
 */
function keepFocusWhereItWas(event: MouseEvent): void {
    event.preventDefault();
}

const replyLabel = computed(() => `${props.info.replyCount} ${props.info.replyCount === 1 ? "reply" : "replies"}`);

/**
 * Whether this account is among the people who reacted with `emoji`.
 *
 * The handle compared against is the *chat account's*, taken from the server container, and not the
 * platform user's name: the person signed in here and the account this server is mirrored with are
 * two different identities, and only one of them can react.
 */
function mine(usernames: string[]): boolean {
    return props.self.length > 0 && usernames.includes(props.self);
}

/**
 * Toggling a reaction goes through the plugin's service like everything else that writes to
 * RocketChat (D4): the browser cannot reach that server, and the platform checks the permission on
 * the way past.
 */
async function react(emoji: string, on: boolean): Promise<void> {
    if (busy.value) {
        return;
    }
    busy.value = emoji;
    // On screen now, not when the mirror has read it back (`pending-reactions.ts`).
    intendReaction(props.container.id, emoji, on, props.info.reactions);
    emit("reacted");
    try {
        const answer = (await props.ctx.rpc({
            containerId: props.container.id,
            action: "react",
            payload: { emoji, on }
        })) as { queued?: boolean } | null;
        // `queued` is the desktop app's outbox holding it until there is a network (ADR 0042).
        reactionAnswered(props.container.id, emoji, answer?.queued ? "queued" : "delivered");
    } catch (error) {
        reactionAnswered(props.container.id, emoji, "failed");
        props.ctx.ui.toast(error instanceof Error ? error.message : "That reaction did not go through", {
            kind: "error"
        });
    } finally {
        busy.value = "";
    }
}

/**
 * A button on the bar that rides a message's top right corner.
 *
 * A constant because there are five of them and they are one control repeated — and deliberately not
 * `@note/ui`'s `Button`, which is `size-9` and a `rounded-md`: this is a 1.55rem square on a floating
 * strip and would have to override both. It is also not the strip buttons' own class: those are the
 * ghost `Button` at `size-8`, and there is no third look here. A sixth appearance for a button is the
 * thing this plugin has been careful not to grow.
 */
/**
 * A button on the bar that rides a message's top right corner.
 *
 * `@note/ui`'s ghost button with the bar's own size and radius on it, rather than the class string
 * this used to be — which spelled out the hover pair by hand and, being a bare `<button>`, had no
 * focus ring and no disabled state at all. The two overrides are what the bar genuinely differs on:
 * it is smaller than any of the named sizes and it wears the plugin's radius.
 */
const ACTION = "size-[1.55rem] rounded-[calc(var(--radius)-4px)] text-muted-foreground";

/**
 * **The size of an icon in that bar, as a class, because the attributes do not decide it.**
 *
 * `Button`'s `icon-xs` carries `[&_svg:not([class*='size-'])]:size-3`, and a presentation attribute
 * loses to any CSS rule — so `width="15"` on these five icons has been drawing them at 12px ever
 * since they became `Button`s. The `:not([class*='size-'])` is the primitive's own escape hatch:
 * naming a size here is what takes the rule off them.
 *
 * Four of them merely got smaller. The fifth was the three dots, whose whole ink is its stroke, and
 * at 12px each dot was a one-pixel smudge — "the more icon disappeared", and it had.
 */
const GLYPH = "size-[15px]";
</script>

<template>
    <article
        class="group/message relative flex gap-[0.65rem] rounded-md px-[0.35rem] py-[0.12rem] hover:bg-[color-mix(in_oklab,var(--accent)_45%,transparent)] data-[active]:bg-secondary data-[correcting]:bg-[color-mix(in_oklab,var(--primary)_22%,var(--background))]"
        data-slot="chat-message"
        :data-container-id="container.id"
        :data-run="run || undefined"
        :data-active="active || undefined"
        :data-correcting="correcting || undefined"
        :data-flash="flash || undefined"
        :data-pending="pending?.state"
        :data-pressing="pressing || undefined"
        @contextmenu="onContextMenu"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="endPress"
        @pointercancel="endPress"
        @pointerenter="buildBar"
        @focusin="buildBar"
    >
        <!--
            What can be done to this message, where RocketChat's own client puts it: riding the top
            right corner, on hover. The right-click menu has the same actions and one or two more —
            this is the *fast* path, and the reason it exists is that the actions people use are the
            ones they use constantly, and a menu is two gestures for each of them.

            `-top-3` lifts it over the row's own top edge so that it sits between this message and
            the one above rather than on top of this one's first line, which is where the name is.
            It stays while something inside it has focus, or tabbing to a button would dismiss it.

            Untouchable while it is invisible: a finger has no hover to show it first, and a long
            press on the empty corner it covers went to its buttons instead of the message.
        -->
        <div
            v-if="!pending && barBuilt"
            ref="bar"
            class="pointer-events-none absolute -top-3 right-2 z-10 flex items-center gap-[0.1rem] rounded-md border border-border bg-popover p-[0.1rem] opacity-0 shadow-[0_6px_16px_-8px_rgb(0_0_0/35%)] group-hover/message:pointer-events-auto group-hover/message:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100"
            :class="menuOpen && 'invisible'"
            data-slot="message-actions"
        >
            <!-- The palette is anchored by the button it belongs to rather than by a rectangle
                 measured from it: `PopoverTrigger` hands floating-ui the element itself, which is
                 what keeps the two together when the transcript scrolls under an open picker. -->
            <Popover v-model:open="picking">
                <PopoverTrigger as-child>
                    <Button
                        :class="ACTION"
                        variant="ghost"
                        size="icon-xs"
                        type="button"
                        data-tip="React"
                        aria-label="React to this message"
                    >
                        <svg
                            viewBox="0 0 24 24"
                            width="15"
                            height="15"
                            :class="GLYPH"
                            aria-hidden="true"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="1.8"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                        >
                            <path d="M20.5 12a8.5 8.5 0 1 1-6-8.13" />
                            <path d="M8.5 14.5S10 16.5 12 16.5s3.5-2 3.5-2M9 9.5h.01M15 9.5h.01M18 2v6M21 5h-6" />
                        </svg>
                    </Button>
                </PopoverTrigger>
                <ReactionPicker :mine="reacted" @pick="pick" />
            </Popover>
            <Button
                :class="ACTION"
                variant="ghost"
                size="icon-xs"
                type="button"
                data-tip="Quote"
                aria-label="Quote this message"
                @click="emit('quote', container)"
            >
                <!--
                    The same filled quotation marks the right-click menu draws (`icons.ts`), and for
                    the same reason: lucide's `quote` is two open hooks, and at fifteen pixels among
                    other icons they read as "55" — which is how they were reported. Only the menu was
                    changed at the time; this bar kept its own copy of the old shape, which is the one
                    that is actually on screen while somebody is quoting.
                -->
                <svg viewBox="0 0 24 24" width="15" height="15" :class="GLYPH" aria-hidden="true" fill="currentColor">
                    <path
                        d="M6.5 6C4.6 6 3 7.6 3 9.5S4.6 13 6.5 13H7c0 2.2-1.3 3.6-3 4.2l.7 1.7C7.4 18 10 15.4 10 11V9.5C10 7.6 8.4 6 6.5 6Z"
                    />
                    <path
                        d="M17.5 6C15.6 6 14 7.6 14 9.5S15.6 13 17.5 13h.5c0 2.2-1.3 3.6-3 4.2l.7 1.7c2.7-.9 5.3-3.5 5.3-7.9V9.5C21 7.6 19.4 6 17.5 6Z"
                    />
                </svg>
            </Button>
            <Button
                :class="ACTION"
                variant="ghost"
                size="icon-xs"
                type="button"
                data-tip="Reply in a thread"
                aria-label="Reply in a thread"
                @click="emit('openThread', container)"
            >
                <svg
                    viewBox="0 0 24 24"
                    width="15"
                    height="15"
                    :class="GLYPH"
                    aria-hidden="true"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.8"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                >
                    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                </svg>
            </Button>
            <Button
                v-if="canEdit"
                :class="ACTION"
                variant="ghost"
                size="icon-xs"
                type="button"
                data-tip="Edit"
                aria-label="Edit this message"
                @click="emit('edit', container)"
            >
                <svg
                    viewBox="0 0 24 24"
                    width="15"
                    height="15"
                    :class="GLYPH"
                    aria-hidden="true"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.8"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                >
                    <path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />
                </svg>
            </Button>
            <!-- Everything else, in the menu the right-click opens — so there is one list of what may
                 be done to a message and not two that drift apart. -->
            <Button
                :class="ACTION"
                variant="ghost"
                size="icon-xs"
                type="button"
                data-tip="More"
                aria-label="More"
                @click="emit('menu', menuAt($event))"
            >
                <!--
                    Three circles rather than `M12 12h.01` three times over. That path is a line
                    a hundredth of a unit long and the dot is its round cap, so every pixel of it
                    comes from `stroke-width`, and a dot two units across is a smudge by the time
                    the icon is drawn at any size a toolbar uses. As shapes they scale with the icon
                    like every other line in this bar, at twice the weight of the strokes beside
                    them — the proportion lucide's own `ellipsis` keeps.
                -->
                <svg viewBox="0 0 24 24" width="15" height="15" :class="GLYPH" aria-hidden="true" fill="currentColor">
                    <circle cx="5" cy="12" r="1.8" />
                    <circle cx="12" cy="12" r="1.8" />
                    <circle cx="19" cy="12" r="1.8" />
                </svg>
            </Button>
        </div>

        <!-- `items-start`, or the face's box stretches to the height of the whole message and the dot
             positioned against its bottom corner lands beside the last line of the text.

             The gutter and the header line are what picks a message up, not the whole row (ADR 0012,
             and the mail plugin's header for the same reason): inside a `draggable` element Chromium
             starts a drag on press instead of a selection, so a draggable article made the words
             impossible to select. The gutter is the handle a run's continuation lines have, since
             they have no header. -->
        <div
            class="flex flex-none basis-9 cursor-grab items-start justify-center pt-[0.3rem]"
            draggable="true"
            @dragstart="startChatDrag($event, container.id, container.title)"
        >
            <!-- The initials are the picture's own backdrop rather than a state before it: a face that
                 fades up out of a coloured square with the right letters in it never flashes, and an
                 account with no photograph simply keeps the square. Once the picture has drawn the
                 colour steps aside (`lib/face.ts`), or it shows through a picture's transparent corners. -->
            <span v-if="!run" class="relative">
                <component
                    :is="person ? 'button' : 'span'"
                    :type="person ? 'button' : undefined"
                    class="relative flex size-9 items-center justify-center overflow-hidden rounded-[calc(var(--radius)-1px)] bg-muted p-0 text-[0.8125rem] font-semibold object-cover"
                    :class="person && 'cursor-pointer hover:opacity-90'"
                    :style="{ background: faceBackground(avatarUrl, colours.background), color: colours.foreground }"
                    :aria-label="person ? `Open ${name}` : undefined"
                    :data-tip="person ? name : undefined"
                    data-testid="message-avatar"
                    @mousedown="keepFocusWhereItWas"
                    @click="openPerson"
                >
                    <span aria-hidden="true">{{ initialsOf(info.authorName, info.username) }}</span>
                    <img
                        v-if="avatarUrl"
                        class="absolute inset-0 size-full object-cover"
                        :src="avatarUrl"
                        :alt="name"
                        @load="pictureLoaded(avatarUrl)"
                    />
                </component>
                <!-- The dot rides the corner of the face, exactly as it does in RocketChat's own
                     client — it is the same fact about the same person, and a reader should not have
                     to learn where this product keeps it. -->
                <StatusDot v-if="person" :status="person.status" class="absolute -right-[0.15rem] -bottom-[0.15rem]" />
            </span>
            <!-- The run's own timestamp, in the space the avatar would take. Shown on hover, because
                 a column of times beside every line is noise until the moment somebody wants one. -->
            <span
                v-else
                class="text-[0.6875rem] text-muted-foreground tabular-nums opacity-0 group-hover/message:opacity-100"
                :data-tip="fullLabel(info.at)"
                >{{ timeLabel(info.at) }}</span
            >
        </div>

        <div class="min-w-0 flex-1">
            <p
                v-if="!run"
                class="mt-1 flex cursor-grab items-baseline gap-[0.4rem]"
                draggable="true"
                @dragstart="startChatDrag($event, container.id, container.title)"
            >
                <component
                    :is="person ? 'button' : 'span'"
                    :type="person ? 'button' : undefined"
                    class="bg-transparent p-0 font-semibold"
                    :class="person && 'cursor-pointer hover:underline'"
                    data-testid="message-author"
                    @mousedown="keepFocusWhereItWas"
                    @click="openPerson"
                    >{{ name }}</component
                >
                <span v-if="info.username" class="text-[0.75rem] text-muted-foreground">&#64;{{ info.username }}</span>
                <span class="text-[0.75rem] text-muted-foreground tabular-nums" :data-tip="fullLabel(info.at)">{{
                    timeLabel(info.at)
                }}</span>
                <!-- Not for an app's message: a poll is rewritten by its app on every vote, and that is
                     the poll working rather than somebody correcting what they said (ADR 0230). -->
                <span
                    v-if="info.editedAt && info.blocks.length === 0"
                    class="select-none text-[0.75rem] text-muted-foreground italic"
                    data-tip="Edited on the server"
                    >edited</span
                >
                <span v-if="onItsWay" v-bind="pendingLabel.attrs" data-testid="message-pending">
                    <Loader2 v-if="pending!.state === 'sending'" class="size-3 animate-spin" aria-hidden="true" />
                    <Clock v-else class="size-3" aria-hidden="true" />
                    {{ pendingLabel.text }}
                </span>
            </p>

            <MessageBody
                :ctx="ctx"
                :container="container"
                :body="body"
                :has-file="info.hasFile"
                :people="people"
                :blocks="info.blocks"
                :lead="info.lead"
                :pictures="info.pictures"
                :class="pending && pending.state !== 'sent' && pending.state !== 'failed' && 'opacity-70'"
                @shown="emit('shown')"
                @jump="emit('jump', $event)"
                @person="emit('person', $event)"
            />

            <!-- A message after another of one's own has no header line to say it is on its way, and a
                 faded line alone does not say "not sent yet" — so it is said under the message instead. -->
            <p v-if="run && onItsWay" class="mt-[0.2rem]">
                <span v-bind="pendingLabel.attrs" data-testid="message-pending">
                    <Loader2 v-if="pending!.state === 'sending'" class="size-3 animate-spin" aria-hidden="true" />
                    <Clock v-else class="size-3" aria-hidden="true" />
                    {{ pendingLabel.text }}
                </span>
            </p>

            <!-- Said under the message rather than over it: what was written is still the thing to read,
                 and the reason it did not go is the next thing. -->
            <p
                v-if="pending?.state === 'failed'"
                class="mt-[0.2rem] flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.75rem] text-destructive"
                data-testid="message-failed"
            >
                <span class="inline-flex items-center gap-[0.3rem]">
                    <CircleAlert class="size-3" aria-hidden="true" />
                    Not sent{{ pending.error ? `: ${pending.error}` : "" }}
                </span>
                <Button variant="outline" size="xs" type="button" @click="emit('retry')">Retry</Button>
                <Button variant="ghost" size="xs" type="button" @click="emit('takeBack')">Edit</Button>
                <Button variant="ghost" size="xs" type="button" @click="emit('discard')">Delete</Button>
            </p>

            <ul v-if="reactions.length > 0" class="mt-[0.3rem] flex list-none flex-wrap gap-[0.3rem] p-0">
                <li v-for="reaction in reactions" :key="reaction.emoji">
                    <button
                        class="group/reaction inline-flex cursor-pointer items-center gap-1 rounded-full border border-border bg-background px-[0.4rem] py-[0.05rem] text-[0.75rem]/[1.35rem] not-disabled:hover:border-primary data-[mine]:border-primary data-[mine]:bg-[color-mix(in_oklab,var(--primary)_15%,var(--background))]"
                        type="button"
                        :data-mine="mine(reaction.usernames) || undefined"
                        :disabled="busy === reaction.emoji"
                        :data-tip="reaction.usernames.join(', ')"
                        @click="react(reaction.emoji, !mine(reaction.usernames))"
                    >
                        <ReactionMark :emoji="reaction.emoji" />
                        <span class="tabular-nums">{{ reaction.usernames.length }}</span>
                    </button>
                </li>
            </ul>

            <button
                v-if="info.replyCount > 0"
                class="inline-flex cursor-pointer items-center gap-[0.3rem] rounded-md border-0 bg-none mt-[0.3rem] px-[0.4rem] py-[0.1rem] text-[0.8125rem] text-primary hover:bg-accent"
                type="button"
                @click="emit('openThread', container)"
            >
                <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                    <path
                        d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                    />
                </svg>
                {{ replyLabel }}
            </button>
        </div>
    </article>
</template>

<style scoped>
/*
 * A finger on a message is reaching for its actions, not for its words (`onPointerDown`). The refusal
 * is on the row from the first touch rather than from the moment the menu opens, because a selection
 * the browser has already started cannot be taken back without also dismissing what replaced it.
 *
 * `user-select` propagates to descendants in every engine, which is what reaches the rendered
 * markdown — `MessageBody` writes it with `v-html`, so it carries no scope id and no rule here could
 * name it. `-webkit-touch-callout` is the other half on iOS, where the callout is a separate thing
 * from the selection and survives it being refused.
 */
[data-slot="chat-message"][data-pressing] {
    user-select: none;
    -webkit-user-select: none;
    -webkit-touch-callout: none;
}
</style>
