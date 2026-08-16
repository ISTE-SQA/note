<script setup lang="ts">
import MessageBody from "./MessageBody.vue";
import { avatarColours, initialsOf } from "./avatar";
import ReactionMark from "./ReactionMark.vue";
import { fullLabel, readAvatars, readMessage, speakerName } from "./config";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, onMounted, ref, shallowRef } from "vue";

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
const body = ref("");

const avatarUrl = computed(() => {
    const blobId = readAvatars(server.value)[info.value.username];
    return blobId && server.value ? props.ctx.blobs.contentUrl(blobId, server.value.id) : "";
});
const colours = computed(() => avatarColours(info.value.username, info.value.authorName));

onMounted(async () => {
    body.value = await props.ctx.containers.content(props.ctx.container.value.id).catch(() => "");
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
    <article class="chat-single flex gap-[0.65rem] px-4 py-3" data-slot="chat-message">
        <div class="flex flex-none basis-9 justify-center pt-[0.3rem]">
            <!-- Initials underneath, photograph over them: see `MessageRow`, where the same square
                 stops a transcript flashing as its faces arrive. -->
            <span
                class="relative flex size-9 items-center justify-center overflow-hidden rounded-[calc(var(--radius)-1px)] bg-muted text-[0.8125rem] font-semibold object-cover"
                :style="{ background: colours.background, color: colours.foreground }"
            >
                <span aria-hidden="true">{{ initialsOf(info.authorName, info.username) }}</span>
                <img
                    v-if="avatarUrl"
                    class="absolute inset-0 size-full object-cover"
                    :src="avatarUrl"
                    :alt="speakerName(info)"
                />
            </span>
        </div>
        <div class="min-w-0 flex-1">
            <p class="mt-1 flex items-baseline gap-[0.4rem]">
                <span class="font-semibold">{{ speakerName(info) }}</span>
                <span v-if="info.username" class="text-[0.75rem] text-muted-foreground">&#64;{{ info.username }}</span>
                <span class="text-[0.75rem] text-muted-foreground tabular-nums">{{ fullLabel(info.at) }}</span>
                <button
                    v-if="room"
                    class="inline-flex cursor-pointer items-center gap-[0.3rem] rounded-md border-0 bg-none mt-[0.3rem] px-[0.4rem] py-[0.1rem] text-[0.8125rem] text-primary hover:bg-accent"
                    type="button"
                    :data-tip="`Open ${room.title}`"
                    @click="ctx.ui.open(room!.id)"
                >
                    in {{ room.title }}
                </button>
            </p>
            <MessageBody :ctx="ctx" :container="ctx.container.value" :body="body" :has-file="info.hasFile" />
            <ul v-if="info.reactions.length > 0" class="mt-[0.3rem] flex list-none flex-wrap gap-[0.3rem] p-0">
                <li v-for="reaction in info.reactions" :key="reaction.emoji">
                    <span
                        class="group/reaction inline-flex cursor-pointer items-center gap-1 rounded-full border border-border bg-background px-[0.4rem] py-[0.05rem] text-[0.75rem]/[1.35rem] not-disabled:hover:border-primary data-[mine]:border-primary data-[mine]:bg-[color-mix(in_oklab,var(--primary)_15%,var(--background))]"
                        :data-tip="reaction.usernames.join(', ')"
                    >
                        <ReactionMark :emoji="reaction.emoji" />
                        <span class="tabular-nums">{{ reaction.usernames.length }}</span>
                    </span>
                </li>
            </ul>
        </div>
    </article>
</template>
