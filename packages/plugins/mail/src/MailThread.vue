<script setup lang="ts">
import MailBody from "./MailBody.vue";
import MailComposer from "./MailComposer.vue";
import { avatarColours, initialsOf } from "./avatar";
import { readMessage, senderLabel, whenLabel, type MessageInfo } from "./config";
import { startMailDrag } from "./drag";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, onMounted, ref, shallowRef } from "vue";

/**
 * A conversation: its messages in the order they happened, and a composer under them.
 *
 * A thread only exists once a mail has been answered (`mirror.ts`) — a single message sits in its
 * folder as itself and is drawn by `MailMessage.vue`. So this view can assume what it always wanted to
 * assume: that there is more than one thing here, and that the last of them is the state of the
 * conversation.
 */
const props = defineProps<{ ctx: ContainerContext }>();

interface Entry {
    container: Container;
    info: MessageInfo;
    open: boolean;
}

const entries = shallowRef<Entry[]>([]);
const loading = ref(true);
const failure = ref("");

/**
 * Which messages the reader has opened, kept in the view rather than here (`ctx.view`).
 *
 * The instance is rebuilt whenever the layout tree changes shape around it — splitting a pane is
 * enough — and a conversation that collapses itself back to its last message because a window was
 * rearranged has thrown away the reading somebody was doing.
 */
const opened = props.ctx.view.ref<string[]>("opened", []);

const last = computed(() => entries.value.at(-1));

async function load(): Promise<void> {
    loading.value = true;
    failure.value = "";
    try {
        const page = await props.ctx.containers.children(props.ctx.containerId, { limit: 200 });
        const rows = page.items
            .filter((container) => container.type === "mail-message")
            .map((container) => ({ container, info: readMessage(container), open: false }));
        rows.sort((left, right) => Date.parse(left.info.date) - Date.parse(right.info.date));
        if (opened.value.length > 0) {
            // Reading already under way: put back exactly what was open.
            for (const row of rows) {
                row.open = opened.value.includes(row.container.id);
            }
        } else {
            // The last message open, the rest collapsed — a thread is read from the bottom, and one
            // that opens with fifteen expanded mails is one you have to scroll to the end of before
            // reading.
            const lastRow = rows.at(-1);
            if (lastRow) {
                lastRow.open = true;
                opened.value = [lastRow.container.id];
            }
        }
        entries.value = rows;
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        loading.value = false;
    }
}

function toggle(entry: Entry): void {
    entry.open = !entry.open;
    opened.value = entry.open
        ? [...opened.value, entry.container.id]
        : opened.value.filter((id) => id !== entry.container.id);
    entries.value = [...entries.value];
}

onMounted(() => {
    void load();
    const stop = props.ctx.containers.onChanged((event) => {
        if (event.parentId === props.ctx.containerId) {
            void load();
        }
    });
    props.ctx.onDispose(stop);
});
</script>

<template>
    <div class="mail-thread" :data-mode="ctx.mode" data-slot="mail-thread">
        <!--
            Only when this thread *is* the page. Embedded — in the folder's reading pane, or in
            somebody's document — the header around it already names the conversation, and a heading
            underneath repeating it is the same words twice.
        -->
        <h1 v-if="ctx.mode === 'full'" class="mail-thread-subject">{{ ctx.container.value.title }}</h1>

        <p v-if="failure" class="mail-note mail-note-bad">{{ failure }}</p>
        <p v-else-if="loading" class="mail-note">Loading…</p>
        <p v-else-if="entries.length === 0" class="mail-note">This thread has no messages yet.</p>

        <!--
            Draggable, like every other card in the platform (ADR 0012): a mail can be dropped into a
            document as an embed, onto a directory to file it, or into the agent's chat to ask about
            it. The header is the handle rather than the whole article, so that selecting text inside
            a message body is still selecting text.
        -->
        <article v-for="entry in entries" :key="entry.container.id" class="mail-message">
            <button
                class="mail-message-head"
                type="button"
                draggable="true"
                @click="toggle(entry)"
                @dragstart="startMailDrag($event, entry.container.id, entry.container.title)"
            >
                <span
                    class="mail-avatar"
                    aria-hidden="true"
                    :style="{
                        background: avatarColours(entry.info).background,
                        color: avatarColours(entry.info).foreground
                    }"
                    >{{ initialsOf(entry.info) }}</span
                >
                <span class="mail-message-from">{{ senderLabel(entry.info) }}</span>
                <span class="mail-message-to">to {{ entry.info.to.join(", ") || "—" }}</span>
                <span class="mail-message-when" :title="entry.info.date">{{ whenLabel(entry.info.date) }}</span>
            </button>
            <MailBody v-if="entry.open" :ctx="ctx" :container="entry.container" :info="entry.info" />
        </article>

        <!--
            Answering the *last* message, because that is the state of the conversation: a reply to the
            first mail of a thread that has moved on answers something everybody stopped talking about,
            and threads it under the wrong parent at the far end.
        -->
        <MailComposer
            v-if="last"
            :ctx="ctx"
            :container="last.container"
            :info="last.info"
            :subject="ctx.container.value.title"
        />
    </div>
</template>
