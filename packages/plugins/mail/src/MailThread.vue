<script setup lang="ts">
import MailBody from "./MailBody.vue";
import { readMessage, senderLabel, whenLabel, type MessageInfo } from "./config";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { NoteEditor } from "@note/editor-document";
import { computed, onMounted, ref, shallowRef } from "vue";

/**
 * A conversation: its messages in the order they happened, and a composer under them.
 *
 * **The composer is the document editor** (§7.6). Not a textarea that looks like one — the real
 * `NoteEditor`, in its plain `v-model` mode, so a reply is written with the same live preview, slash
 * commands and paste handling as anything else in this product. It is not CRDT-bound, because a draft
 * that has not been sent is one person's, in one browser, and giving it a container would put an
 * unfinished reply in the tree and in everybody's search results.
 *
 * **Sending is a platform action.** The button calls this plugin's service through the platform, which
 * checks that this user may edit the account first. There is no path to it from the agent: §8's limit
 * is that the agent may draft and may never send, and it is kept by there being no send tool at all.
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

const draft = ref("");
const sending = ref(false);
const composing = ref(false);
const sent = ref(false);

const last = computed(() => entries.value.at(-1));
/** Everyone the last message came from and went to, minus nobody: a reply goes back to the thread. */
const replyTo = computed(() => {
    const info = last.value?.info;
    if (!info) {
        return [];
    }
    return [info.from, ...info.to].filter((address, index, all) => address && all.indexOf(address) === index);
});
const subject = computed(() => {
    const title = props.ctx.container.value.title;
    return /^re:/i.test(title) ? title : `Re: ${title}`;
});

async function load(): Promise<void> {
    loading.value = true;
    failure.value = "";
    try {
        const page = await props.ctx.containers.children(props.ctx.containerId, { limit: 200 });
        const rows = page.items.map((container) => ({ container, info: readMessage(container), open: false }));
        rows.sort((left, right) => Date.parse(left.info.date) - Date.parse(right.info.date));
        // The last message open, the rest collapsed — a thread is read from the bottom, and one that
        // opens with fifteen expanded mails is one you have to scroll to the end of before reading.
        const lastRow = rows.at(-1);
        if (lastRow) {
            lastRow.open = true;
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
    entries.value = [...entries.value];
}

/** The account this thread lives in: folder → account. What the send action is checked against. */
async function accountId(): Promise<string | undefined> {
    const folderId = props.ctx.container.value.parentId;
    if (!folderId) {
        return undefined;
    }
    const folder = await props.ctx.containers.get(folderId);
    return folder.parentId ?? undefined;
}

async function send(): Promise<void> {
    if (sending.value || draft.value.trim().length === 0) {
        return;
    }
    sending.value = true;
    failure.value = "";
    try {
        const account = await accountId();
        if (!account) {
            throw new Error("This thread is not inside a mail account");
        }
        const info = last.value?.info;
        await props.ctx.rpc({
            containerId: account,
            action: "send",
            payload: {
                to: replyTo.value,
                subject: subject.value,
                markdown: draft.value,
                // Threading at the far end: their client groups the reply with what it answers.
                inReplyTo: info?.messageId,
                references: info?.messageId ? [info.messageId] : []
            }
        });
        draft.value = "";
        composing.value = false;
        sent.value = true;
        props.ctx.ui.toast("Sent", { kind: "success" });
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        sending.value = false;
    }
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
    <div class="mail-thread" data-slot="mail-thread">
        <!--
            Only when this thread *is* the page. Embedded — in the folder's reading pane, or in
            somebody's document — the shell has already drawn a caption with the subject in it, and a
            heading underneath repeating it is the same words twice with a badge between them.
        -->
        <h1 v-if="ctx.mode === 'full'" class="mail-thread-subject">{{ ctx.container.value.title }}</h1>

        <p v-if="failure" class="mail-note mail-note-bad">{{ failure }}</p>
        <p v-else-if="loading" class="mail-note">Loading…</p>
        <p v-else-if="entries.length === 0" class="mail-note">This thread has no messages yet.</p>

        <article v-for="entry in entries" :key="entry.container.id" class="mail-message">
            <button class="mail-message-head" type="button" @click="toggle(entry)">
                <span class="mail-message-from">{{ senderLabel(entry.info) }}</span>
                <span class="mail-message-to">to {{ entry.info.to.join(", ") || "—" }}</span>
                <span class="mail-message-when">{{ whenLabel(entry.info.date) }}</span>
            </button>
            <MailBody v-if="entry.open" :ctx="ctx" :container="entry.container" :info="entry.info" />
        </article>

        <section v-if="entries.length > 0" class="mail-compose">
            <button v-if="!composing" class="mail-button" type="button" @click="composing = true">
                {{ sent ? "Reply again" : "Reply" }}
            </button>
            <template v-else>
                <p class="mail-compose-head">
                    To {{ replyTo.join(", ") }} · <span class="mail-compose-subject">{{ subject }}</span>
                </p>
                <!-- The product's own editor, unbound: a draft belongs to whoever is writing it. -->
                <div class="mail-compose-editor">
                    <NoteEditor v-model="draft" placeholder="Write a reply…" />
                </div>
                <div class="mail-compose-actions">
                    <button class="mail-button" type="button" :disabled="sending" @click="send">
                        {{ sending ? "Sending…" : "Send" }}
                    </button>
                    <button class="mail-button mail-button-quiet" type="button" @click="composing = false">
                        Cancel
                    </button>
                </div>
            </template>
        </section>
    </div>
</template>
