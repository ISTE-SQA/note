<script setup lang="ts">
import MessageBody from "./MessageBody.vue";
import { avatarColours, initialsOf } from "./avatar";
import { emojiFor, fullLabel, readAvatars, readMessage, speakerName } from "./config";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, onMounted, shallowRef } from "vue";

/**
 * One message on its own — what a search hit opens, and what an embed of one in a document is.
 *
 * It says who, when and where, because out of the room it has lost all three: in the conversation the
 * run of messages above it supplies the person and the channel header supplies the place, and here
 * there is nothing above it.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const info = computed(() => readMessage(props.ctx.container.value));
const room = shallowRef<Container>();
const server = shallowRef<Container>();

const avatarUrl = computed(() => {
    const blobId = readAvatars(server.value)[info.value.username];
    return blobId && server.value ? props.ctx.blobs.contentUrl(blobId, server.value.id) : "";
});
const colours = computed(() => avatarColours(info.value.username, info.value.authorName));

onMounted(async () => {
    let current: Container | undefined = props.ctx.container.value;
    for (let step = 0; step < 4 && current?.parentId; step += 1) {
        current = await props.ctx.containers.get(current.parentId).catch(() => undefined);
        if (current?.type === "rocketchat-channel") {
            room.value = current;
        }
        if (current?.type === "rocketchat-server") {
            server.value = current;
            return;
        }
    }
});
</script>

<template>
    <article class="chat-single" data-slot="chat-message">
        <div class="chat-message-gutter">
            <img v-if="avatarUrl" class="chat-avatar" :src="avatarUrl" :alt="speakerName(info)" />
            <span
                v-else
                class="chat-avatar chat-avatar-initials"
                aria-hidden="true"
                :style="{ background: colours.background, color: colours.foreground }"
                >{{ initialsOf(info.authorName, info.username) }}</span
            >
        </div>
        <div class="chat-message-main">
            <p class="chat-meta">
                <span class="chat-author">{{ speakerName(info) }}</span>
                <span v-if="info.username" class="chat-handle">&#64;{{ info.username }}</span>
                <span class="chat-when">{{ fullLabel(info.at) }}</span>
                <button
                    v-if="room"
                    class="chat-room-link"
                    type="button"
                    :title="`Open ${room.title}`"
                    @click="ctx.ui.open(room!.id)"
                >
                    in {{ room.title }}
                </button>
            </p>
            <MessageBody :ctx="ctx" :container="ctx.container.value" />
            <ul v-if="info.reactions.length > 0" class="chat-reactions">
                <li v-for="reaction in info.reactions" :key="reaction.emoji">
                    <span class="chat-reaction" :title="reaction.usernames.join(', ')">
                        <span class="chat-reaction-emoji">{{ emojiFor(reaction.emoji) }}</span>
                        <span class="chat-reaction-count">{{ reaction.usernames.length }}</span>
                    </span>
                </li>
            </ul>
        </div>
    </article>
</template>
