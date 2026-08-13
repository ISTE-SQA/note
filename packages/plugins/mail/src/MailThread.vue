<script setup lang="ts">
import MailBody from "./MailBody.vue";
import { avatarColours, initialsOf } from "./avatar";
import { draftFor, parseAddresses, type ComposeMode } from "./compose";
import { readMessage, senderLabel, text, whenLabel, type MessageInfo } from "./config";
import { startMailDrag } from "./drag";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { CONTENT, NoteEditor } from "@note/editor-document";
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

/** The three ways to answer a mail (§7.6), and the fields each of them starts from. */
const mode = ref<ComposeMode>("reply");
const toField = ref("");
const ccField = ref("");
const subject = ref("");
/** File containers that go with a forward. Empty for a reply, which sends only what was typed. */
const forwarded = shallowRef<string[]>([]);

const last = computed(() => entries.value.at(-1));
/** This account's own address, so a reply-all does not copy it back to itself. */
const myAddress = ref("");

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

/**
 * This account's own address, read from the account container's config.
 *
 * Needed before a reply-all can be correct, and read once when the thread opens rather than at send
 * time: a composer that has already listed the recipients must not change them under the send button.
 */
async function readMyAddress(): Promise<void> {
    try {
        const account = await accountId();
        if (!account) {
            return;
        }
        myAddress.value = text(await props.ctx.containers.get(account), "address");
    } catch {
        // Without it a reply-all copies this account as well: noisier, never wrong in a way that
        // loses anything, and not worth an error message about.
    }
}

/**
 * Opens the composer in one of its three modes.
 *
 * Which message is answered matters: it is the **last** one in the thread, because that is the state
 * of the conversation — replying to the first message of a thread that has moved on sends an answer
 * to something everyone has stopped talking about, and threads it under the wrong parent.
 */
async function compose(next: ComposeMode): Promise<void> {
    const entry = last.value;
    if (!entry) {
        return;
    }
    mode.value = next;
    failure.value = "";

    // For a forward the original body has to be in hand before the draft can quote it.
    let body = "";
    if (next === "forward") {
        try {
            const handle = await props.ctx.document(entry.container.id);
            await handle.ready;
            body = handle.doc.getText(CONTENT).toString();
        } catch {
            // A forward of a message whose body will not load still goes, with the headers quoted and
            // the attachments attached. Better than refusing to open the composer at all.
        }
    }

    const prepared = draftFor(next, entry.info, {
        subject: props.ctx.container.value.title,
        body,
        mine: myAddress.value
    });
    toField.value = prepared.to.join(", ");
    ccField.value = prepared.cc.join(", ");
    subject.value = prepared.subject;
    draft.value = prepared.body;
    forwarded.value = next === "forward" ? await attachmentsOf(entry.container.id) : [];
    composing.value = true;
}

/** The file children of a message: what a forward carries with it. */
async function attachmentsOf(containerId: string): Promise<string[]> {
    try {
        const page = await props.ctx.containers.children(containerId, { limit: 50 });
        return page.items.filter((child) => child.type === "file").map((child) => child.id);
    } catch {
        return [];
    }
}

async function send(): Promise<void> {
    if (sending.value || draft.value.trim().length === 0) {
        return;
    }
    const to = parseAddresses(toField.value);
    if (to.length === 0) {
        failure.value = "This needs somebody to send it to.";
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
        // A forward starts a conversation with somebody who was not in this one, so it carries no
        // threading headers; a reply carries the id of what it answers so their client groups it.
        const threading =
            mode.value === "forward"
                ? {}
                : { inReplyTo: info?.messageId, references: info?.messageId ? [info.messageId] : [] };
        await props.ctx.rpc({
            containerId: account,
            action: "send",
            payload: {
                to,
                cc: parseAddresses(ccField.value),
                subject: subject.value,
                markdown: draft.value,
                attachmentIds: forwarded.value,
                ...threading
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
    void readMyAddress();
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

        <section v-if="entries.length > 0" class="mail-compose">
            <div v-if="!composing" class="mail-compose-actions">
                <button class="mail-button" type="button" @click="compose('reply')">
                    {{ sent ? "Reply again" : "Reply" }}
                </button>
                <button class="mail-button" type="button" @click="compose('replyAll')">Reply all</button>
                <button class="mail-button" type="button" @click="compose('forward')">Forward</button>
            </div>
            <template v-else>
                <!--
                    Editable, and pre-filled rather than fixed: reply-all guesses the recipients and a
                    guess you cannot correct before sending is worse than no guess. A forward starts
                    with the field empty and focused, because it has nobody to guess.
                -->
                <label class="mail-field">
                    <span class="mail-field-label">To</span>
                    <input
                        v-model="toField"
                        class="mail-filter"
                        type="text"
                        autocomplete="off"
                        placeholder="somebody@example.com"
                    />
                </label>
                <label v-if="mode !== 'reply'" class="mail-field">
                    <span class="mail-field-label">Cc</span>
                    <input v-model="ccField" class="mail-filter" type="text" autocomplete="off" />
                </label>
                <label class="mail-field">
                    <span class="mail-field-label">Subject</span>
                    <input v-model="subject" class="mail-filter" type="text" />
                </label>
                <p v-if="forwarded.length > 0" class="mail-compose-head">
                    Carrying {{ forwarded.length }} {{ forwarded.length === 1 ? "attachment" : "attachments" }}.
                </p>

                <!-- The product's own editor, unbound: a draft belongs to whoever is writing it. -->
                <div class="mail-compose-editor">
                    <NoteEditor v-model="draft" :placeholder="mode === 'forward' ? 'Add a note…' : 'Write a reply…'" />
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
