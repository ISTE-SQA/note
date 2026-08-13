<script setup lang="ts">
import Composer from "./Composer.vue";
import MessageRow from "./MessageRow.vue";
import RoomMark from "./RoomMark.vue";
import { continues, dayLabel, readAvatars, readMessage, readRoom, sameDay, type MessageInfo } from "./config";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, nextTick, onMounted, ref, shallowRef, watch } from "vue";

/**
 * One room: its transcript, its threads and the box you write in (§7.7).
 *
 * The transcript is the channel's messages in order, grouped into runs and broken by day — and it
 * holds only what was said *in the room*. A threaded reply is not in it, because in RocketChat it is
 * not in the channel either: it hangs off the message it answers, and a mirror that flattened the two
 * together would show four people talking past each other.
 *
 * So a message with replies carries a count, and clicking it opens the thread beside the transcript,
 * which is exactly what RocketChat's own client does and for the same reason: the reply belongs to
 * its parent, and the channel carries on underneath.
 */
const props = withDefaults(
    defineProps<{
        ctx: ContainerContext;
        /** The room container. Its own id when this *is* the room's view; a chosen one in the rail. */
        roomId: string;
        /** The room's own strip: its name, its topic and "check now". */
        showHeader?: boolean;
    }>(),
    // Spelled out, and load-bearing: Vue casts an *absent* boolean prop to `false`, so leaving this
    // implicit is how the header went missing everywhere the rail draws a conversation.
    { showHeader: true }
);

interface Entry {
    container: Container;
    info: MessageInfo;
    run: boolean;
    /** The divider above this message, on the first message of each day. */
    day: string;
}

const room = shallowRef<Container>();
const server = shallowRef<Container>();
const messages = shallowRef<{ container: Container; info: MessageInfo }[]>();
const loading = ref(true);
const failure = ref("");
const refreshing = ref(false);

/** Which message's thread is open beside the transcript. View state: it survives a pane being split. */
const threadOf = props.ctx.view.ref<string | undefined>(`thread:${props.roomId}`, undefined);
const log = ref<HTMLElement>();

const info = computed(() => (room.value ? readRoom(room.value) : undefined));
const avatars = computed(() => readAvatars(server.value));
const self = computed(() => {
    const config = (server.value?.config as Record<string, unknown> | null) ?? {};
    return typeof config.username === "string" ? config.username : "";
});

/** The channel itself: everything that is not a reply inside a thread. */
const transcript = computed<Entry[]>(() => {
    const rows = (messages.value ?? []).filter((entry) => !entry.info.threadId);
    return rows.map((entry, index) => ({
        container: entry.container,
        info: entry.info,
        run: continues(rows[index - 1]?.info, entry.info),
        day: index === 0 || !sameDay(rows[index - 1]!.info.at, entry.info.at) ? dayLabel(entry.info.at) : ""
    }));
});

const threadParent = computed(() => (messages.value ?? []).find((entry) => entry.container.id === threadOf.value));

/** A thread is its parent and everything whose `threadId` names it, oldest first. */
const threadReplies = computed<Entry[]>(() => {
    const parentId = threadParent.value?.info.messageId;
    if (!parentId) {
        return [];
    }
    const rows = (messages.value ?? []).filter((entry) => entry.info.threadId === parentId);
    return rows.map((entry, index) => ({
        container: entry.container,
        info: entry.info,
        run: continues(rows[index - 1]?.info, entry.info),
        day: ""
    }));
});

async function load(): Promise<void> {
    failure.value = "";
    try {
        const [container, page] = await Promise.all([
            props.ctx.containers.get(props.roomId),
            props.ctx.containers.children(props.roomId, { limit: 300 })
        ]);
        room.value = container;
        messages.value = page.items
            .filter((child) => child.type === "rocketchat-message")
            .map((child) => ({ container: child, info: readMessage(child) }))
            .sort((left, right) => Date.parse(left.info.at) - Date.parse(right.info.at));
        void loadServer(container);
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        loading.value = false;
    }
}

/**
 * The server this room is under, for the faces and for our own handle.
 *
 * Walked rather than counted: a room is two levels under its server now that the sections are
 * containers, and it was one before them. Both trees exist.
 */
async function loadServer(from: Container): Promise<void> {
    let current: Container | undefined = from;
    for (let step = 0; step < 4 && current?.parentId; step += 1) {
        current = await props.ctx.containers.get(current.parentId).catch(() => undefined);
        if (current?.type === "rocketchat-server") {
            server.value = current;
            return;
        }
    }
}

/** "Check now": the platform forwards it to this plugin's service, which reads the server (ADR 0010). */
async function refresh(): Promise<void> {
    refreshing.value = true;
    try {
        await props.ctx.rpc({ containerId: props.roomId, action: "refresh" });
        await load();
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        refreshing.value = false;
    }
}

/**
 * Keeping the newest message in sight.
 *
 * Only when the reader is already at the bottom: a conversation that yanks itself downwards while
 * somebody is reading yesterday's messages is the single most irritating thing a chat client does.
 */
const STICK_WITHIN = 120;

function atBottom(): boolean {
    const element = log.value;
    return !element || element.scrollHeight - element.scrollTop - element.clientHeight < STICK_WITHIN;
}

async function stickToBottom(force = false): Promise<void> {
    const wasAtBottom = force || atBottom();
    await nextTick();
    if (wasAtBottom && log.value) {
        log.value.scrollTop = log.value.scrollHeight;
    }
}

watch(
    () => transcript.value.length,
    () => void stickToBottom()
);
watch(
    () => props.roomId,
    () => {
        loading.value = true;
        messages.value = undefined;
        void load().then(() => stickToBottom(true));
    }
);

onMounted(() => {
    void load().then(() => stickToBottom(true));
    // The service creates containers as it mirrors, and updates them when a reaction lands. Both
    // arrive here as a change on this room's children.
    const stop = props.ctx.containers.onChanged((event) => {
        if (event.parentId === props.roomId || event.containerId === props.roomId) {
            void load();
        }
    });
    props.ctx.onDispose(stop);
});
</script>

<template>
    <div class="chat-conversation" data-slot="chat-conversation">
        <header v-if="showHeader" class="chat-head">
            <h1 class="chat-title">
                <RoomMark class="chat-title-mark" :kind="info?.kind ?? 'c'" :discussion="Boolean(info?.parentRoomId)" />
                {{ room?.title ?? "" }}
            </h1>
            <p v-if="info?.topic" class="chat-topic">{{ info.topic }}</p>
            <button
                class="chat-icon-button"
                type="button"
                :disabled="refreshing"
                :data-busy="refreshing || undefined"
                aria-label="Check for new messages now"
                title="Check now — the server checks on its own every half minute"
                @click="refresh"
            >
                <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                    <path
                        d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                    />
                </svg>
            </button>
        </header>

        <div class="chat-columns">
            <div class="chat-main">
                <div ref="log" class="chat-log">
                    <p v-if="failure" class="chat-note chat-note-bad">{{ failure }}</p>
                    <p v-else-if="loading" class="chat-note">Loading…</p>
                    <p v-else-if="transcript.length === 0" class="chat-note">
                        Nothing mirrored here yet. “Check now” asks the server.
                    </p>

                    <template v-for="entry in transcript" :key="entry.container.id">
                        <p v-if="entry.day" class="chat-day">
                            <span>{{ entry.day }}</span>
                        </p>
                        <MessageRow
                            :ctx="ctx"
                            :container="entry.container"
                            :info="entry.info"
                            :run="entry.run && !entry.day"
                            :avatars="avatars"
                            :server-id="server?.id ?? ''"
                            :self="self"
                            :active="entry.container.id === threadOf"
                            @open-thread="threadOf = $event.id"
                        />
                    </template>
                </div>

                <Composer :ctx="ctx" :room-id="roomId" @sent="stickToBottom(true)" />
            </div>

            <!-- The thread panel: the message that started it, its replies, and a box that answers
                 into the thread rather than into the room. -->
            <aside v-if="threadParent" class="chat-thread" aria-label="Thread">
                <header class="chat-thread-head">
                    <span class="chat-thread-title">Thread</span>
                    <button
                        class="chat-icon-button"
                        type="button"
                        aria-label="Close the thread"
                        @click="threadOf = undefined"
                    >
                        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                            <path
                                d="M18 6 6 18M6 6l12 12"
                                fill="none"
                                stroke="currentColor"
                                stroke-width="2"
                                stroke-linecap="round"
                            />
                        </svg>
                    </button>
                </header>
                <div class="chat-thread-log">
                    <MessageRow
                        :ctx="ctx"
                        :container="threadParent.container"
                        :info="threadParent.info"
                        :run="false"
                        :avatars="avatars"
                        :server-id="server?.id ?? ''"
                        :self="self"
                    />
                    <p class="chat-day"><span>Replies</span></p>
                    <MessageRow
                        v-for="reply in threadReplies"
                        :key="reply.container.id"
                        :ctx="ctx"
                        :container="reply.container"
                        :info="reply.info"
                        :run="reply.run"
                        :avatars="avatars"
                        :server-id="server?.id ?? ''"
                        :self="self"
                    />
                </div>
                <Composer
                    :ctx="ctx"
                    :room-id="roomId"
                    :thread-id="threadParent.info.messageId"
                    placeholder="Reply in this thread…"
                />
            </aside>
        </div>
    </div>
</template>
