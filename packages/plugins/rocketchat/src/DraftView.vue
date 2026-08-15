<script setup lang="ts">
import Composer from "./Composer.vue";
import { readDraft } from "./draft";
import type { ContainerContext } from "@note/plugin-api";
import { computed, ref, watchEffect } from "vue";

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
</script>

<template>
    <div class="chat-draft" data-slot="chat-draft">
        <p class="chat-note">Not sent yet.</p>
        <Composer
            v-if="roomId"
            :ctx="ctx"
            :room-id="roomId"
            :thread-id="fields.threadId || undefined"
            placeholder="Write a message…"
        />
        <p v-else class="chat-note chat-note-bad">This draft is not in a room.</p>
    </div>
</template>
