<script setup lang="ts">
import Composer from "../components/Composer.vue";
import CommandForm from "../components/CommandForm.vue";
import { readCommands, type ChatCommand } from "../lib/commands";
import { readDraft } from "../lib/draft";
import { useFormRequests } from "../lib/forms";
import { containerFromDrag, isContainerDrag } from "@note/editor-document";
import type { ContainerContext } from "@note/plugin-api";
import { computed, ref, shallowRef, useTemplateRef, watch, watchEffect } from "vue";

/**
 * An unsent message opened on its own — from the tree, or from search after the agent left one.
 *
 * The composer is the same component the room draws, pointed at the same room and told **which** of
 * its drafts this one is. So opening the draft and opening the room put you in front of the same box,
 * which is the point — a draft is not a second kind of thing — and the arrows in it still reach the
 * others.
 *
 * The `draftId` is what was missing. The box used to find a draft by room and thread key alone, so a
 * room holding two of them drew the first for both tree rows: two different titles, one body, and a
 * person reviewing what the agent wrote before sending it was reading one message and sending
 * another. The container this view *is* is the least ambiguous thing on the screen.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const fields = computed(() => readDraft(props.ctx.container.value));
const roomId = ref("");

watchEffect(() => {
    roomId.value = props.ctx.container.value.parentId ?? "";
});

/**
 * The server's slash commands (ADR 0231), so a draft the agent wrote as `/poll …` is shown as the
 * command it is and opens its form here — reviewing it is the reason somebody opened it on its own.
 */
const commands = shallowRef<ChatCommand[]>([]);
/** A step up that failed: logged, and the draft is shown without the server's commands. */
function unclimbed(error: unknown): undefined {
    props.ctx.log.debug("could not walk up from a draft to its server", { error: String(error) });
    return undefined;
}
watch(
    roomId,
    async (room) => {
        let current = room ? await props.ctx.containers.get(room).catch(unclimbed) : undefined;
        for (let step = 0; step < 4 && current && current.type !== "rocketchat-server"; step += 1) {
            current = current.parentId ? await props.ctx.containers.get(current.parentId).catch(unclimbed) : undefined;
        }
        commands.value =
            current?.type === "rocketchat-server" ? readCommands(current.config as Record<string, unknown>) : [];
    },
    { immediate: true }
);

const { draftId: formDraftId, open: formOpen } = useFormRequests(roomId);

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
            :draft-id="ctx.containerId"
            :commands="commands"
            placeholder="Write a message…"
        />
        <p v-else class="mt-[0.4rem] px-4 text-destructive select-none">This draft is not in a room.</p>
        <!-- The form a command in this draft opened (ADR 0231). -->
        <CommandForm v-if="formDraftId" v-model:open="formOpen" :ctx="ctx" :room-id="roomId" :draft-id="formDraftId" />
    </div>
</template>
