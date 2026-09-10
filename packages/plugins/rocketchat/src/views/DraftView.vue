<script setup lang="ts">
import Composer from "../components/Composer.vue";
import { readDraft } from "../lib/draft";
import { containerFromDrag, isContainerDrag } from "@note/editor-document";
import type { ContainerContext } from "@note/plugin-api";
import { computed, ref, useTemplateRef, watchEffect } from "vue";

/**
 * An unsent message opened on its own — from the tree, or from search after the agent left one.
 *
 * The composer is the same component the room draws, and it finds this draft the way it finds any
 * other: by looking in the room for one with this thread key. So opening the draft and opening the
 * room put you in front of the same box, which is the point — a draft is not a second kind of thing.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const fields = computed(() => readDraft(props.ctx.container.value));
const roomId = ref("");

watchEffect(() => {
    roomId.value = props.ctx.container.value.parentId ?? "";
});

/**
 * A container dropped **anywhere on the pane**, exactly as it is over a room (`Conversation`).
 *
 * The editor inside the composer has always taken a drop of its own, and that was the whole of it
 * here: a pane that is mostly not the editor — the note above the box, the space around it — refused
 * the obvious gesture, and a draft is the one thing on screen that a dropped container could
 * possibly be meant for. The box is the target because it is the only thing here.
 */
interface ComposerBox {
    accept(containerId: string, mode: "embed" | "link"): Promise<void>;
}
const composer = useTemplateRef<ComposerBox>("composer");

function overDrop(event: DragEvent): void {
    // The editor inside the composer takes a drop of its own, at the point it lands, and it is inside
    // this element: without standing back for it the container went in twice, once from each.
    if (event.defaultPrevented || !isContainerDrag(event)) {
        return;
    }
    // `preventDefault` is what makes this a drop target at all; the effect draws the badge that says
    // which of the two things shift is about to do, and is the whole of what is drawn.
    event.preventDefault();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = event.shiftKey ? "link" : "copy";
    }
}

async function onDrop(event: DragEvent): Promise<void> {
    if (event.defaultPrevented) {
        return;
    }
    const dropped = containerFromDrag(event);
    if (!dropped) {
        return;
    }
    event.preventDefault();
    await composer.value?.accept(dropped.containerId, dropped.mode);
}
</script>

<template>
    <div
        class="flex h-full flex-col gap-1 bg-background p-3 text-foreground"
        data-slot="chat-draft"
        @dragover="overDrop"
        @drop="onDrop"
    >
        <p class="mt-[0.4rem] px-4 text-muted-foreground select-none">Not sent yet.</p>
        <Composer
            v-if="roomId"
            ref="composer"
            :ctx="ctx"
            :room-id="roomId"
            :thread-id="fields.threadId || undefined"
            placeholder="Write a message…"
        />
        <p v-else class="mt-[0.4rem] px-4 text-destructive select-none">This draft is not in a room.</p>
    </div>
</template>
