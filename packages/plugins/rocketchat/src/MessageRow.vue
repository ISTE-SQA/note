<script setup lang="ts">
import MessageBody from "./MessageBody.vue";
import StatusDot from "./StatusDot.vue";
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
    /** `username → the person container and what they are doing`, for the dot and the profile. */
    people?: Map<string, { containerId: string; status: string }>;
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
}>();

const emit = defineEmits<{
    openThread: [Container];
    shown: [];
    /**
     * Right-clicked, with the pointer's place on screen. The menu itself is the conversation's,
     * because what may be done to a message depends on the server's editing policy and on which
     * account this is — neither of which a row knows, and both of which it would have to be told.
     */
    menu: [{ x: number; y: number }];
    /** Somebody's name or face was clicked: the conversation draws the card, beside where it happened. */
    person: [{ containerId: string; anchor: { x: number; y: number; width: number; height: number } }];
}>();

const busy = ref("");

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
        class="group/message flex gap-[0.65rem] rounded-md px-[0.35rem] py-[0.12rem] hover:bg-[color-mix(in_oklab,var(--accent)_45%,transparent)] data-[active]:bg-secondary data-[correcting]:bg-[color-mix(in_oklab,var(--primary)_22%,var(--background))]"
        data-slot="chat-message"
        :data-run="run || undefined"
        :data-active="active || undefined"
        :data-correcting="correcting || undefined"
        draggable="true"
        @dragstart="startChatDrag($event, container.id, container.title)"
        @contextmenu.prevent="emit('menu', { x: $event.clientX, y: $event.clientY })"
    >
        <!-- `items-start`, or the face's box stretches to the height of the whole message and the dot
             positioned against its bottom corner lands beside the last line of the text. -->
        <div class="flex flex-none basis-9 items-start justify-center pt-[0.3rem]">
            <!-- The initials are the picture's own backdrop rather than a state before it: a face that
                 fades up out of a coloured square with the right letters in it never flashes, and an
                 account with no photograph simply keeps the square. -->
            <span v-if="!run" class="relative">
                <component
                    :is="person ? 'button' : 'span'"
                    :type="person ? 'button' : undefined"
                    class="relative flex size-9 items-center justify-center overflow-hidden rounded-[calc(var(--radius)-1px)] bg-muted p-0 text-[0.8125rem] font-semibold object-cover"
                    :class="person && 'cursor-pointer hover:opacity-90'"
                    :style="{ background: colours.background, color: colours.foreground }"
                    :aria-label="person ? `Open ${name}` : undefined"
                    :data-tip="person ? name : undefined"
                    data-testid="message-avatar"
                    @click="openPerson"
                >
                    <span aria-hidden="true">{{ initialsOf(info.authorName, info.username) }}</span>
                    <img
                        v-if="avatarUrl"
                        class="absolute inset-0 size-full object-cover"
                        :src="avatarUrl"
                        :alt="name"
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
            <p v-if="!run" class="mt-1 flex items-baseline gap-[0.4rem]">
                <component
                    :is="person ? 'button' : 'span'"
                    :type="person ? 'button' : undefined"
                    class="bg-transparent p-0 font-semibold"
                    :class="person && 'cursor-pointer hover:underline'"
                    data-testid="message-author"
                    @click="openPerson"
                    >{{ name }}</component
                >
                <span v-if="info.username" class="text-[0.75rem] text-muted-foreground">&#64;{{ info.username }}</span>
                <span class="text-[0.75rem] text-muted-foreground tabular-nums" :data-tip="fullLabel(info.at)">{{
                    timeLabel(info.at)
                }}</span>
                <span
                    v-if="info.editedAt"
                    class="text-[0.75rem] text-muted-foreground italic"
                    data-tip="Edited on the server"
                    >edited</span
                >
            </p>

            <MessageBody
                :ctx="ctx"
                :container="container"
                :body="body"
                :has-file="info.hasFile"
                @shown="emit('shown')"
            />

            <ul v-if="info.reactions.length > 0" class="mt-[0.3rem] flex list-none flex-wrap gap-[0.3rem] p-0">
                <li v-for="reaction in info.reactions" :key="reaction.emoji">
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
