<script setup lang="ts">
import MessageBody from "./MessageBody.vue";
import ReactionMark from "./ReactionMark.vue";
import { avatarColours, initialsOf } from "./avatar";
import { startChatDrag } from "./drag";
import { fullLabel, speakerName, timeLabel, type MessageInfo } from "./config";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, ref } from "vue";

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
    /** This account's own handle on that server, so its own reactions can be shown as pressed. */
    self: string;
    /** Highlighted, because it is the message a thread panel is open on. */
    active?: boolean;
}>();

const emit = defineEmits<{ openThread: [Container]; shown: [] }>();

const busy = ref("");

const name = computed(() => speakerName(props.info));
const avatarUrl = computed(() => {
    const blobId = props.avatars[props.info.username];
    return blobId && props.serverId ? props.ctx.blobs.contentUrl(blobId, props.serverId) : "";
});
const colours = computed(() => avatarColours(props.info.username, props.info.authorName));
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
    try {
        await props.ctx.rpc({
            containerId: props.container.id,
            action: "react",
            payload: { emoji, on }
        });
    } catch (error) {
        props.ctx.ui.toast(error instanceof Error ? error.message : "That reaction did not go through", {
            kind: "error"
        });
    } finally {
        busy.value = "";
    }
}
</script>

<template>
    <article
        class="chat-message"
        data-slot="chat-message"
        :data-run="run || undefined"
        :data-active="active || undefined"
        draggable="true"
        @dragstart="startChatDrag($event, container.id, container.title)"
    >
        <div class="chat-message-gutter">
            <!-- The initials are the picture's own backdrop rather than a state before it: a face that
                 fades up out of a coloured square with the right letters in it never flashes, and an
                 account with no photograph simply keeps the square. -->
            <span
                v-if="!run"
                class="chat-avatar chat-avatar-initials"
                :style="{ background: colours.background, color: colours.foreground }"
            >
                <span aria-hidden="true">{{ initialsOf(info.authorName, info.username) }}</span>
                <img v-if="avatarUrl" class="chat-avatar-photo" :src="avatarUrl" :alt="name" />
            </span>
            <!-- The run's own timestamp, in the space the avatar would take. Shown on hover, because
                 a column of times beside every line is noise until the moment somebody wants one. -->
            <span v-else class="chat-run-time" :data-tip="fullLabel(info.at)">{{ timeLabel(info.at) }}</span>
        </div>

        <div class="chat-message-main">
            <p v-if="!run" class="chat-meta">
                <span class="chat-author">{{ name }}</span>
                <span v-if="info.username" class="chat-handle">&#64;{{ info.username }}</span>
                <span class="chat-when" :data-tip="fullLabel(info.at)">{{ timeLabel(info.at) }}</span>
                <span v-if="info.editedAt" class="chat-edited" data-tip="Edited on the server">edited</span>
            </p>

            <MessageBody
                :ctx="ctx"
                :container="container"
                :body="body"
                :has-file="info.hasFile"
                @shown="emit('shown')"
            />

            <ul v-if="info.reactions.length > 0" class="chat-reactions">
                <li v-for="reaction in info.reactions" :key="reaction.emoji">
                    <button
                        class="chat-reaction"
                        type="button"
                        :data-mine="mine(reaction.usernames) || undefined"
                        :disabled="busy === reaction.emoji"
                        :data-tip="reaction.usernames.join(', ')"
                        @click="react(reaction.emoji, !mine(reaction.usernames))"
                    >
                        <ReactionMark :emoji="reaction.emoji" />
                        <span class="chat-reaction-count">{{ reaction.usernames.length }}</span>
                    </button>
                </li>
            </ul>

            <button
                v-if="info.replyCount > 0"
                class="chat-thread-link"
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
