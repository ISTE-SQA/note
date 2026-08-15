<script setup lang="ts">
import MailActions from "./MailActions.vue";
import MailDraft from "./MailDraft.vue";
import MailEntry from "./MailEntry.vue";
import { readMessage, type MessageInfo } from "./config";
import { markRead } from "./read";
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
/**
 * The unsent replies in this conversation, in the order they were started.
 *
 * Children like the messages are, so they arrive with the same listing and are gone the moment one is
 * sent or discarded. More than one is allowed on purpose: a forward and a reply are two different
 * unsent mails about the same conversation, and refusing the second would be this view deciding what
 * somebody is allowed to be in the middle of.
 */
const drafts = shallowRef<Container[]>([]);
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

/**
 * `quiet` for a reload nobody asked for — the mirror storing a reply, or this conversation being
 * marked read a moment after it was opened. Putting "Loading…" up in place of a mail somebody has
 * just clicked on is the whole of what "it reloads when I open it" looked like.
 */
async function load(options: { quiet?: boolean } = {}): Promise<void> {
    if (!options.quiet) {
        loading.value = true;
    }
    failure.value = "";
    try {
        const page = await props.ctx.containers.children(props.ctx.containerId, { limit: 200 });
        const rows = page.items
            .filter((container) => container.type === "mail-message")
            .map((container) => ({ container, info: readMessage(container), open: false }));
        rows.sort((left, right) => Date.parse(left.info.date) - Date.parse(right.info.date));
        drafts.value = page.items.filter((container) => container.type === "mail-draft");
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

        /**
         * Opening a conversation reads **all** of it (`read.ts`) — not only the message the view
         * happens to have expanded.
         *
         * That is what a conversation is: the folder lists one row for it, the row is bold when
         * anything in it is unread, and a reader who opens it and finds it still bold has been told
         * nothing they can act on. It is also what every mail client that groups by conversation does,
         * and the reason this is one call on the thread rather than one per message: a thread of
         * fifteen is a single `STORE` upstream.
         */
        if (rows.some((row) => !row.info.seen)) {
            markRead(props.ctx, props.ctx.containerId);
        }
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
    /**
     * Reloading when something under this conversation changes.
     *
     * Coalesced, because the changes arrive in bursts: marking a thread read writes one revision per
     * message, and a mirror pass storing a reply writes the message and then its attachments. Each of
     * those is a change on this thread, and reloading once per revision is a conversation that spends
     * the second re-reading itself rather than drawing.
     */
    let pending: ReturnType<typeof setTimeout> | undefined;
    const stop = props.ctx.containers.onChanged((event) => {
        if (event.parentId !== props.ctx.containerId) {
            return;
        }
        clearTimeout(pending);
        pending = setTimeout(() => void load({ quiet: true }), 200);
    });
    props.ctx.onDispose(() => {
        clearTimeout(pending);
        stop();
    });
});
</script>

<template>
    <div class="mail-thread" :data-mode="ctx.mode" data-slot="mail-thread">
        <!--
            Only when this thread *is* the page. Embedded — in the folder's reading pane, or in
            somebody's document — the header around it already names the conversation, and a heading
            underneath repeating it is the same words twice.
        -->
        <!-- The conversation scrolls; the box you answer it in does not. -->
        <div class="mail-scroll">
            <h1 v-if="ctx.mode === 'full'" class="mail-subject">{{ ctx.container.value.title }}</h1>

            <p v-if="failure" class="mail-note mail-note-bad">{{ failure }}</p>
            <p v-else-if="loading" class="mail-note">Loading…</p>
            <p v-else-if="entries.length === 0" class="mail-note">This thread has no messages yet.</p>

            <!--
                The same mail as `MailMessage.vue` draws, several times over: a conversation is a stack
                of messages, not a stack of boxes. Unopened ones are a line each.
            -->
            <MailEntry
                v-for="entry in entries"
                :key="entry.container.id"
                :ctx="ctx"
                :container="entry.container"
                :info="entry.info"
                :open="entry.open"
                collapsible
                detailed
                @toggle="toggle(entry)"
            />

            <!--
                Every unsent reply, inside the conversation it belongs to and below the messages it
                answers. It is a container, so it is still here tomorrow and in the tree meanwhile.
            -->
            <MailDraft
                v-for="draft in drafts"
                :key="draft.id"
                :ctx="ctx"
                :draft="draft"
                @sent="load({ quiet: true })"
                @discarded="load({ quiet: true })"
            />
        </div>

        <!--
            Answering the *last* message, because that is the state of the conversation: a reply to the
            first mail of a thread that has moved on answers something everybody stopped talking about,
            and threads it under the wrong parent at the far end.
        -->
        <MailActions
            v-if="last"
            :ctx="ctx"
            :container="last.container"
            :info="last.info"
            :subject="ctx.container.value.title"
            :has-draft="drafts.length > 0"
            @started="load({ quiet: true })"
        />
    </div>
</template>
