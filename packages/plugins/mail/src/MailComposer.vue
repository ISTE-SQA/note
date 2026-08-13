<script setup lang="ts">
import { draftFor, parseAddresses, type ComposeMode } from "./compose";
import { text, type MessageInfo } from "./config";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { CONTENT, NoteEditor } from "@note/editor-document";
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef } from "vue";

/**
 * Answering a mail: reply, reply all, forward (§7.6).
 *
 * It hangs off **one message** — the one being answered — rather than off a thread, because that is
 * what it needs and because both shapes of a conversation have to be able to open it: a mail sitting on
 * its own in a folder is answered exactly like the last message of a thread, and a composer that only
 * existed inside `MailThread` would have made "reply" a thing you could only do to mail somebody had
 * already replied to.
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
const props = defineProps<{
    ctx: ContainerContext;
    /** The message being answered. Its container, because a forward reads its body and its files. */
    container: Container;
    info: MessageInfo;
    /** The conversation's subject, which is the thread's title and not necessarily this message's. */
    subject: string;
}>();

const sending = ref(false);
const sent = ref(false);
const failure = ref("");

/**
 * The shell floats the agent's button over the bottom right corner of the pane, which is where Send
 * is. Reserving this box moves the button above it (ADR 0016) — and only as far as this box actually
 * reaches, so in a wide pane the corner beside a narrow composer stays the shell's.
 */
const box = useTemplateRef<HTMLElement>("box");
let release: (() => void) | undefined;
onMounted(() => {
    if (box.value) {
        release = props.ctx.ui.reserve(box.value);
    }
});
onBeforeUnmount(() => release?.());

/**
 * A half-written reply belongs to the **view**, not to this component (`ctx.view`).
 *
 * Everything below is what somebody has typed or chosen and has not sent yet, and the instance drawing
 * it is rebuilt by things that have nothing to do with the reply: splitting a pane changes the shape of
 * the layout tree, so the shell reconstructs the subtree at that position. Losing a paragraph to that
 * is exactly the kind of thing that teaches people not to trust a text box.
 */
const view = props.ctx.view;
const draft = view.ref("draft", "");
const composing = view.ref("composing", false);
const mode = view.ref<ComposeMode>("mode", "reply");
const toField = view.ref("to", "");
const ccField = view.ref("cc", "");
const subjectField = view.ref("subject", "");
/** File containers that go with a forward. Empty for a reply, which sends only what was typed. */
const forwarded = view.ref<string[]>("forwarded", []);

/** This account's own address, so a reply-all does not copy it back to itself. */
const myAddress = ref("");
const placeholder = computed(() => (mode.value === "forward" ? "Add a note…" : "Write a reply…"));

/**
 * The account this message lives in, found by walking up.
 *
 * Not a fixed number of steps, because there is no fixed number: a mail in a thread is three levels
 * under its account and a mail on its own is two. Walking until the type says `mail-account` is the
 * only version of this that is right for both, and it is bounded because the mirror never nests mail
 * deeper than that.
 */
async function accountId(): Promise<string | undefined> {
    let current: Container | undefined = props.container;
    for (let step = 0; step < 5 && current; step += 1) {
        if (current.type === "mail-account") {
            return current.id;
        }
        const parentId: string | null = current.parentId;
        current = parentId ? await props.ctx.containers.get(parentId) : undefined;
    }
    return undefined;
}

/**
 * This account's own address, read from the account container's config.
 *
 * Needed before a reply-all can be correct, and read when the composer mounts rather than at send
 * time: a composer that has already listed the recipients must not change them under the send button.
 */
async function readMyAddress(): Promise<void> {
    try {
        const account = await accountId();
        if (account) {
            myAddress.value = text(await props.ctx.containers.get(account), "address");
        }
    } catch {
        // Without it a reply-all copies this account as well: noisier, never wrong in a way that
        // loses anything, and not worth an error message about.
    }
}

/** Opens the composer in one of its three modes. */
async function compose(next: ComposeMode): Promise<void> {
    mode.value = next;
    failure.value = "";

    // For a forward the original body has to be in hand before the draft can quote it.
    let body = "";
    if (next === "forward") {
        try {
            const handle = await props.ctx.document(props.container.id);
            await handle.ready;
            body = handle.doc.getText(CONTENT).toString();
        } catch {
            // A forward of a message whose body will not load still goes, with the headers quoted and
            // the attachments attached. Better than refusing to open the composer at all.
        }
    }

    const prepared = draftFor(next, props.info, { subject: props.subject, body, mine: myAddress.value });
    toField.value = prepared.to.join(", ");
    ccField.value = prepared.cc.join(", ");
    subjectField.value = prepared.subject;
    draft.value = prepared.body;
    forwarded.value = next === "forward" ? await attachmentsOf() : [];
    composing.value = true;
}

/**
 * The files a forward carries.
 *
 * The sender's attachments only: a picture fetched out of the body on this reader's say-so is a file
 * of this message too (`loadImages`), and forwarding it as an enclosure would send somebody a
 * newsletter with its own layout bolted on the end as sixteen loose images.
 */
async function attachmentsOf(): Promise<string[]> {
    try {
        const page = await props.ctx.containers.children(props.container.id, { limit: 50 });
        return page.items
            .filter((child) => child.type === "file" && !text(child, "remoteUrl"))
            .map((child) => child.id);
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
            throw new Error("This message is not inside a mail account");
        }
        // A forward starts a conversation with somebody who was not in this one, so it carries no
        // threading headers; a reply carries the id of what it answers so their client groups it.
        const threading =
            mode.value === "forward"
                ? {}
                : {
                      inReplyTo: props.info.messageId,
                      references: props.info.messageId ? [props.info.messageId] : []
                  };
        await props.ctx.rpc({
            containerId: account,
            action: "send",
            payload: {
                to,
                cc: parseAddresses(ccField.value),
                subject: subjectField.value,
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

onMounted(() => void readMyAddress());
</script>

<template>
    <!-- The reservation is the content, not the bar (ADR 0017): the shell keeps one distance from
         every reserved box, and measuring this one from the outside of the bar's padding would put
         the agent's button further from this composer than from the one next to it. -->
    <section class="mail-compose">
        <div ref="box" class="mail-compose-body">
            <p v-if="failure" class="mail-note mail-note-bad">{{ failure }}</p>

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
                guess you cannot correct before sending is worse than no guess. A forward starts with
                the field empty, because it has nobody to guess.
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
                    <input v-model="subjectField" class="mail-filter" type="text" />
                </label>
                <p v-if="forwarded.length > 0" class="mail-compose-head">
                    Carrying {{ forwarded.length }} {{ forwarded.length === 1 ? "attachment" : "attachments" }}.
                </p>

                <!-- The product's own editor, unbound: a draft belongs to whoever is writing it.
                 `note-composer` is the editor's class for "this is a box, not a page" — it drops the
                 40vh of scroll room a document reserves under its last line, and the reading measure
                 that would otherwise centre a reply in the middle of a wide pane. -->
                <div class="mail-compose-editor">
                    <NoteEditor v-model="draft" class="note-composer" :placeholder="placeholder" />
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
        </div>
    </section>
</template>
