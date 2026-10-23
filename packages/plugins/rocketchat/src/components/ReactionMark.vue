<script setup lang="ts">
import { canDrawEmoji, emojiFor } from "../lib/emoji";
import { useCustomEmoji } from "../lib/custom-emoji";
import { computed } from "vue";

/**
 * What somebody reacted with.
 *
 * **The character, when we know it.** RocketChat sends a shortcode — `:thumbsup:` — and this turns it
 * back into the emoji everyone else on that server is looking at (`emoji.ts`). An earlier version of
 * this file drew a dozen of them as Lucide line icons instead, on the grounds that a machine without a
 * colour emoji font shows hollow boxes; the trouble with that answer is that it can only ever express
 * the dozen, and a chat where the other end has thousands is a chat where most reactions arrive as a
 * word. Every desktop and phone this product runs on has an emoji font.
 *
 * The drawings are kept as the *second* answer, so the common few still look like the rest of the
 * product's iconography where they were already recognised, and a name nobody has a picture or a
 * character for — a custom emoji an administrator uploaded — still falls back to its own words:
 * `sob`, `ok hand`, which is something a person can read rather than a box.
 */
const props = defineProps<{ emoji: string }>();

/** RocketChat's names, several of which mean the same thing, mapped onto the drawings below. */
const MARKS: Record<string, string> = {
    ":+1:": "up",
    ":thumbsup:": "up",
    ":-1:": "down",
    ":thumbsdown:": "down",
    ":heart:": "heart",
    ":heartpulse:": "heart",
    ":fire:": "fire",
    ":rocket:": "rocket",
    ":eyes:": "eyes",
    ":tada:": "tada",
    ":white_check_mark:": "check",
    ":heavy_check_mark:": "check",
    ":ballot_box_with_check:": "check",
    ":x:": "cross",
    ":warning:": "warning",
    ":smile:": "smile",
    ":grinning:": "smile",
    ":joy:": "smile",
    ":slight_smile:": "smile",
    ":wink:": "smile",
    ":thinking:": "think",
    ":bug:": "bug"
};

// The character when this machine has a font that can draw one, and the line drawing when it
// cannot — see `canDrawEmoji`. Neither is a guess about the reader's system.
const glyph = computed(() => {
    const char = emojiFor(props.emoji)?.char;
    // The character when this machine has a glyph for *this* emoji, and the line drawing when it does
    // not — see `canDrawEmoji`. Neither is a guess about the reader's system.
    return char && canDrawEmoji(char) ? char : "";
});
const mark = computed(() => MARKS[props.emoji] ?? "");
/** A custom emoji the server's administrator uploaded, drawn from its mirrored picture. */
const custom = useCustomEmoji();
const picture = computed(() => (glyph.value ? undefined : custom.value.url(props.emoji)));
/** `:ok_hand:` → `ok hand`: the name, which is what the person pressing it saw. */
const name = computed(() => props.emoji.replace(/^:|:$/g, "").replace(/_/g, " "));
</script>

<template>
    <!-- No tooltip of its own: the reaction around it says **who** reacted, and a tip on the emoji
         is the one the shell shows while the pointer is over it — which is most of the chip — so the
         emoji's name hid the list of people. The name stays for a screen reader. -->
    <span class="inline-flex items-center text-muted-foreground group-data-[mine]/reaction:text-primary">
        <span v-if="glyph || mark || picture" class="sr-only">{{ name }}</span>
        <!-- Sized like the icons it sits beside rather than like the text around it, and with a line
             height that stops the taller characters pushing the pill out of shape. -->
        <span v-if="glyph" class="text-[0.95rem] leading-none" aria-hidden="true">{{ glyph }}</span>
        <img
            v-else-if="picture"
            :src="picture"
            alt=""
            aria-hidden="true"
            draggable="false"
            decoding="async"
            class="h-[1.05rem] w-auto max-w-[2.5rem] object-contain"
            data-slot="custom-emoji"
        />
        <svg v-else-if="mark" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" fill="none">
            <g stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <template v-if="mark === 'up' || mark === 'down'">
                    <g :transform="mark === 'down' ? 'rotate(180 12 12)' : undefined">
                        <path d="M7 10v12" />
                        <path
                            d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"
                        />
                    </g>
                </template>
                <path
                    v-else-if="mark === 'heart'"
                    d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"
                />
                <path
                    v-else-if="mark === 'fire'"
                    d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.07-2.14-.22-4.05 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.15.43-2.29 1-3a2.5 2.5 0 0 0 2.5 2.5Z"
                />
                <template v-else-if="mark === 'rocket'">
                    <path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91 0Z" />
                    <path
                        d="M12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2Z"
                    />
                    <path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5" />
                </template>
                <template v-else-if="mark === 'eyes'">
                    <path d="M2 12s3-6 10-6 10 6 10 6-3 6-10 6-10-6-10-6Z" />
                    <circle cx="12" cy="12" r="2.5" />
                </template>
                <path
                    v-else-if="mark === 'tada'"
                    d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"
                />
                <path v-else-if="mark === 'check'" d="M20 6 9 17l-5-5" />
                <path v-else-if="mark === 'cross'" d="M18 6 6 18M6 6l12 12" />
                <template v-else-if="mark === 'warning'">
                    <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
                    <path d="M12 9v4M12 17h.01" />
                </template>
                <template v-else-if="mark === 'smile'">
                    <circle cx="12" cy="12" r="10" />
                    <path d="M8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01" />
                </template>
                <template v-else-if="mark === 'think'">
                    <circle cx="12" cy="12" r="10" />
                    <path d="M8 15h8M9 9h.01M15 9h.01" />
                </template>
                <template v-else>
                    <path d="M14.12 3.88 16 2M21 5a4 4 0 0 1-3.55 3.97M22 13h-4M8 2l1.88 1.88" />
                    <path d="M6.53 9C6.19 8.4 6 7.7 6 7a6 6 0 0 1 12 0c0 .7-.19 1.4-.53 2" />
                    <path d="M12 20v-9M6.26 11a4 4 0 0 0-2.26 3.6V16a8 8 0 0 0 16 0v-1.4a4 4 0 0 0-2.26-3.6" />
                    <path d="M3 21a4 4 0 0 1 3.55-3.97M6 13H2" />
                </template>
            </g>
        </svg>
        <span v-else class="text-[0.7rem] tracking-[0.01em]">{{ name }}</span>
    </span>
</template>
