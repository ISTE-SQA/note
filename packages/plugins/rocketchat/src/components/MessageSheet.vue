<script setup lang="ts">
import ReactionGrid from "./ReactionGrid.vue";
import ReactionMark from "./ReactionMark.vue";
import type { SheetReactions } from "../lib/config";
import { BottomSheet } from "@note/ui/sheet";
import { canDrawEmoji, EMOJI_SECTIONS, emojiFor, type Emoji } from "../lib/emoji";
import { frequentReactions } from "../lib/frequent";
import { iconSvg, type MenuItem } from "@note/editor-document";
import { Plus } from "@lucide/vue";
import { computed, ref, useTemplateRef, watch, watchEffect } from "vue";

/**
 * A message's actions as a sheet from the bottom edge, which is what the long press opens on a phone.
 *
 * The **same `MenuItem[]`** the right-click menu is built from (`Conversation.openMessageMenu`), so
 * there is one list of what may be done to a message and two ways of drawing it. Anything added to
 * the menu is in here without being added twice, and — more to the point — cannot be added to one and
 * forgotten in the other, which is how the ⋯ button and the right-click menu drifted apart in every
 * chat client that has ever had both.
 *
 * Rows are 48px and full width because the thing choosing one is a thumb, and because a menu's
 * geometry — which is sized for a pointer landing on a 6px-tall line of text — is exactly what does
 * not work here.
 *
 * ### Reacting, which is not one of those items
 *
 * On a desktop the smiley is on the hover toolbar and never in the menu. A finger has no hover, so on
 * a phone that toolbar never appears and **reacting had no door at all** — the sheet could quote,
 * reply, edit and copy, and a phone could read every reaction in a room and leave none.
 *
 * So the sheet opens with the row every phone chat client opens with: the emoji this person actually
 * uses, in one tap, and a `＋` for the rest. The row is the fast path and is most of what is ever
 * used; `＋` swaps the sheet's body for the whole grid rather than floating a popover over it,
 * because a 300px panel hovering above a sheet is not a shape a phone has.
 */
const props = defineProps<{
    open: boolean;
    items: MenuItem[];
    title: string;
    reactions?: SheetReactions;
}>();
const emit = defineEmits<{ "update:open": [boolean] }>();

/** Whether `＋` has been tapped: the same sheet, showing the whole grid instead of the actions. */
const browsing = ref(false);

/**
 * Whether a finger has come down **on the sheet** since it opened.
 *
 * The sheet opens under a finger that is still on the glass: the long press is timed by the row, and
 * the sheet rises over the bottom of the screen — which is where the newest messages are, the ones
 * anybody corrects. Lifting that finger can then arrive as a click on whatever row of the sheet is
 * under it. Measured in an emulated Pixel 7: a long press on the last message, released, started a
 * correction of it, because "Edit" is the first action and was exactly where the finger had been.
 *
 * So a click counts only once a press has started inside the sheet. A click with `detail` 0 is the
 * keyboard's, which is always meant.
 */
const armed = ref(false);
watch(
    () => props.open,
    (open) => {
        armed.value = false;
        if (!open) {
            browsing.value = false;
        }
    }
);

function meant(event: MouseEvent): boolean {
    return armed.value || event.detail === 0;
}

/**
 * How many go in the quick row. Six fits a 360px screen at 44px a tap with the `＋` beside it, and
 * the seventh would be the first to be cut off on the narrowest phone rather than the widest.
 */
const QUICK = 6;

/**
 * The row above the actions: what this person reaches for, and a sensible six before they have
 * reached for anything.
 *
 * `frequentReactions` is empty on a machine that has never reacted — a new phone, a cleared browser —
 * and an empty row there would mean the fast path only exists once you have already used the slow
 * one. `emoji.ts`'s own first section is called Reactions and is in that order for this reason, so
 * its first six are the fallback. Anything the frequent list contributes is dropped from the padding,
 * so the row never shows the same face twice.
 */
const quick = computed<Emoji[]>(() => {
    const chosen = frequentReactions(QUICK);
    const seen = new Set(chosen.map((emoji) => emoji.shortcode));
    const defaults = (EMOJI_SECTIONS[0]?.emoji ?? [])
        .map((emoji) => emojiFor(emoji.shortcode))
        .filter((emoji): emoji is Emoji => emoji !== undefined && !seen.has(emoji.shortcode));
    return [...chosen, ...defaults].slice(0, QUICK);
});

/** The name where this machine has no glyph — the same fallback the grid makes, for the same reason. */
function label(emoji: Emoji): string {
    return canDrawEmoji(emoji.char) ? emoji.char : emoji.shortcode.replace(/^:|:$/g, "").replace(/_/g, " ");
}

function react(shortcode: string, event?: MouseEvent): void {
    if (event && !meant(event)) {
        return;
    }
    props.reactions?.pick(shortcode);
    emit("update:open", false);
}

/**
 * The icons are the editor menu's, drawn as DOM rather than as components: `MenuItem.icon` is one of
 * that set's names and `iconSvg` is what turns one into an `<svg>`. Mapping the names onto lucide
 * components instead would be a second table to keep in step, and the two sets are not the same.
 */
const icons = useTemplateRef<HTMLElement[]>("icons");
watchEffect(() => {
    const boxes = icons.value ?? [];
    props.items.forEach((item, index) => boxes[index]?.replaceChildren(iconSvg(item.icon)));
});

/** A section heading is a property of the item below it, and is drawn when it changes. */
const rows = computed(() =>
    props.items.map((item, index) => ({
        item,
        heading: item.section && item.section !== props.items[index - 1]?.section ? item.section : undefined
    }))
);

function choose(item: MenuItem, event: MouseEvent): void {
    if (item.disabled || !meant(event)) {
        return;
    }
    // Closed first: an action that opens something of its own — a thread, a discussion dialog — would
    // otherwise open it behind a sheet that is still holding the focus trap.
    emit("update:open", false);
    void item.run();
}
</script>

<template>
    <BottomSheet
        :open="open"
        :title="browsing ? 'React with' : title"
        :show-title="browsing"
        :class="browsing && 'h-[70vh]'"
        @update:open="emit('update:open', $event)"
    >
        <!--
            The whole grid, in the sheet's own body. Nothing is focused on the way in: a search box
            focused here slides the keyboard up over the sheet and takes most of the grid with it,
            which is the opposite of what tapping `＋` asked for. The box is still there to tap.
        -->
        <ReactionGrid v-if="browsing" class="h-full" touch :mine="reactions?.mine ?? []" @pick="react" />

        <div v-else class="flex flex-col pb-2" @pointerdown.capture="armed = true">
            <!--
                Who reacted with what. A desktop reads it off the chip's hover tooltip, and a finger
                never hovers — so on a phone the names were nowhere. One line per emoji; tapping it
                adds or takes back this account's own, as the chip under the message does.
            -->
            <ul
                v-if="reactions && reactions.present.length > 0"
                class="m-0 flex list-none flex-col border-b border-border px-1 pt-1 pb-2"
                aria-label="Reactions"
                data-slot="sheet-reactions"
            >
                <li v-for="reaction in reactions.present" :key="reaction.emoji">
                    <button
                        type="button"
                        class="flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-md border-0 bg-transparent px-3 py-1.5 text-left active:bg-accent data-[mine]:bg-[color-mix(in_oklab,var(--primary)_10%,transparent)]"
                        :data-mine="reaction.mine || undefined"
                        :data-emoji="reaction.emoji"
                        @click="react(reaction.emoji, $event)"
                    >
                        <span class="flex w-7 shrink-0 justify-center text-[1.25rem] leading-none">
                            <ReactionMark :emoji="reaction.emoji" />
                        </span>
                        <span class="w-5 shrink-0 text-sm tabular-nums text-muted-foreground">
                            {{ reaction.names.length }}
                        </span>
                        <span class="min-w-0 flex-1 text-sm text-popover-foreground">
                            {{ reaction.names.join(", ") }}
                        </span>
                    </button>
                </li>
            </ul>

            <div
                v-if="reactions"
                class="flex items-center gap-1 border-b border-border px-3 pt-1 pb-3"
                role="group"
                aria-label="React with"
            >
                <button
                    v-for="emoji in quick"
                    :key="emoji.shortcode"
                    type="button"
                    class="flex h-11 flex-1 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 text-[1.375rem] leading-none active:bg-accent data-[mine]:bg-[color-mix(in_oklab,var(--primary)_15%,transparent)]"
                    :class="canDrawEmoji(emoji.char) ? '' : 'text-[0.6875rem] text-muted-foreground'"
                    :data-mine="reactions.mine.includes(emoji.shortcode) || undefined"
                    :data-emoji="emoji.shortcode"
                    :aria-label="emoji.shortcode.replace(/^:|:$/g, '').replace(/_/g, ' ')"
                    @click="react(emoji.shortcode, $event)"
                >
                    {{ label(emoji) }}
                </button>
                <!--
                    An icon and not a `＋`. The fullwidth plus was drawn as an empty circle on the box
                    this was checked on: the emoji beside it come from the emoji font, and a glyph
                    that is *not* an emoji has only the text font to come from — which here has no
                    U+FF0B. Every other control in this product is a lucide icon for the same reason.
                -->
                <button
                    type="button"
                    class="flex size-11 flex-none cursor-pointer items-center justify-center rounded-full border-0 bg-muted p-0 text-muted-foreground active:bg-accent"
                    aria-label="More reactions"
                    data-slot="more-reactions"
                    @click="meant($event) && (browsing = true)"
                >
                    <Plus class="size-5" />
                </button>
            </div>

            <div class="flex flex-col" role="menu" :aria-label="title">
                <template v-for="(row, index) in rows" :key="index">
                    <p v-if="row.heading" class="px-4 pt-3 pb-1 text-xs font-medium text-muted-foreground">
                        {{ row.heading }}
                    </p>
                    <button
                        type="button"
                        role="menuitem"
                        class="flex h-12 w-full cursor-pointer items-center gap-3 border-0 bg-transparent px-4 text-left text-[0.9375rem] text-popover-foreground active:bg-accent disabled:cursor-default disabled:opacity-45"
                        :disabled="row.item.disabled"
                        @click="choose(row.item, $event)"
                    >
                        <span
                            ref="icons"
                            class="flex size-5 shrink-0 items-center justify-center text-muted-foreground [&>svg]:size-5"
                            aria-hidden="true"
                        />
                        <span class="min-w-0 flex-1 truncate">{{ row.item.label }}</span>
                        <span v-if="row.item.checked" class="text-primary" aria-hidden="true">✓</span>
                    </button>
                </template>
            </div>
        </div>
    </BottomSheet>
</template>
