<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import type { ContainerContext } from "@note/plugin-api";

/**
 * One of the calendar's own entries, mounted as the page it is.
 *
 * `ui.embed` rather than `<EventView>` directly, even though the event's view is a component in this
 * very bundle: the view needs a `ContainerContext` **for the event**, and a plugin cannot make one —
 * the context carries the live container row, the permission, the view state and the plugin's own
 * services, all of which belong to the shell. `ui.embed` is the door it opens for exactly this, and
 * asking through it means the card gets the same access decision as any other embed, in the same
 * guard, rather than a second answer computed in a plugin.
 *
 * `mode: "full"` because that is what this is — the whole page, in a card the calendar is holding
 * open — and the type's `render` answers it with `EventView` (`embed` is the two-line summary, which
 * is not what a card that replaces the page should show). `chrome: "none"` because the card *is* the
 * frame; the shell's caption strip inside it would name the event under a card that is already about
 * that event.
 */
const props = defineProps<{ ctx: ContainerContext; containerId: string }>();

const emit = defineEmits<{
    /** False when there is nothing to draw — the entry was deleted, or is not ours to read. */
    ready: [boolean];
}>();

const holder = ref<HTMLElement>();
let dispose: (() => void) | undefined;

onMounted(async () => {
    if (!holder.value) {
        return;
    }
    try {
        dispose = await props.ctx.ui.embed(props.containerId, holder.value, { mode: "full", chrome: "none" });
        // The shell draws a placeholder for a container that has been deleted or was never ours, and
        // says which on the element it was given. Inside a document that placeholder is right; here it
        // is a card the reader asked to see an appointment in, so the card goes instead.
        emit("ready", holder.value.dataset.noteEmbedState !== "unavailable");
    } catch (error) {
        props.ctx.log.warn("could not draw the event in a card", { error: String(error) });
        emit("ready", false);
    }
});

onBeforeUnmount(() => dispose?.());
</script>

<template>
    <!-- `h-full`, and the card above supplies a definite height for it to resolve against: an embed
         host is given no height of its own, and a view that fits itself to its box would be drawn
         into no pixels. -->
    <div ref="holder" class="h-full min-h-0"></div>
</template>
