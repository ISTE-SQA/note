<script setup lang="ts">
import { startDraft } from "./draft";
import type { MessageInfo } from "./config";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import type { ComposeMode } from "./compose";
import { CONTENT } from "@note/editor-document";
import { computed, ref } from "vue";

/**
 * Reply, reply all, forward — the three buttons, and nothing else.
 *
 * They used to open a box. They now make a **container**: answering a mail creates a `mail-draft`
 * where the reply will go, and if the mail was sitting on its own in a folder it is promoted into a
 * conversation first (`draft.ts`). That is the whole of what "starting a reply makes a thread" means,
 * and it is the same event the mirror creates when the reply arrives from the other end.
 *
 * Which is why the thread is opened afterwards when there was not one before: the mail this was
 * clicked on has just moved, and leaving the reader looking at a message that is now one level deeper
 * would be leaving them somewhere the conversation is not.
 */
const props = defineProps<{
    ctx: ContainerContext;
    /** The message being answered — the last of a thread, or a mail on its own. */
    container: Container;
    info: MessageInfo;
    /** The conversation's subject, which is the thread's title and not necessarily this message's. */
    subject: string;
}>();

const emit = defineEmits<{ started: [Container] }>();

const busy = ref(false);
const failure = ref("");
const canEdit = computed(() => props.ctx.permission.value !== "view");

/**
 * Whether this is the folder's own reading pane (`MailList.vue`), which follows the promotion itself.
 *
 * The pane mounts a conversation through `ui.embed` into an element it owns, so `.mail-reader-body`
 * is somewhere above this instance — but not directly: the shell puts a mount point and a host of its
 * own in between, each with a shadow root, so this walks up and steps over every boundary it meets
 * rather than asking `closest`, which stops at the first one.
 *
 * That is the one thing distinguishing "the split a mail folder draws" from every other embed. A mail
 * embedded in somebody's *document* has no reader around it to follow anything, so answering one
 * there still opens the conversation in a tab.
 */
function inReadingPane(): boolean {
    let node: Node | null = props.ctx.root.host;
    while (node) {
        if (node instanceof Element && node.classList.contains("mail-reader-body")) {
            return true;
        }
        const parent: Node | null = node.parentNode;
        node = parent instanceof ShadowRoot ? parent.host : parent;
    }
    return false;
}

/** A forward quotes the original, so its body has to be in hand before the draft is made. */
async function originalBody(): Promise<string> {
    try {
        const handle = await props.ctx.document(props.container.id);
        await handle.ready;
        return handle.doc.getText(CONTENT).toString();
    } catch {
        // A forward of a message whose body will not load still goes, with the headers quoted and the
        // attachments attached. Better than refusing to start the draft at all.
        return "";
    }
}

async function begin(mode: ComposeMode): Promise<void> {
    if (busy.value || !canEdit.value) {
        return;
    }
    busy.value = true;
    failure.value = "";
    try {
        const parent = props.container.parentId ? await props.ctx.containers.get(props.container.parentId) : undefined;
        /**
         * The mail is not there any more.
         *
         * Reachable whenever a mirror is: this plugin removes what the server no longer has, so a
         * message expunged, moved or filed by a rule upstream is deleted here while somebody is
         * reading it — and answering it would try to make a conversation inside a folder that is
         * gone. The platform refuses that with "Cannot create inside a deleted container", which is
         * true and tells the reader nothing about the mail in front of them.
         */
        if (props.container.deletedAt ?? parent?.deletedAt) {
            failure.value = "This mail is no longer in the mailbox. Reload to see what is there now.";
            return;
        }
        const wasLoose = parent ? parent.type !== "mail-thread" : false;
        const started = await startDraft(props.ctx, {
            message: props.container,
            info: props.info,
            subject: props.subject,
            mode,
            ...(mode === "forward" ? { body: await originalBody() } : {})
        });
        emit("started", started.draft);
        if (wasLoose && !inReadingPane()) {
            // The mail has just been moved into the conversation this draft is in. Follow it — *in
            // this tab*, because the mail that was in it is what became the conversation, and a
            // second tab with the same subject beside the first one is the shell losing track of
            // what is on screen rather than the mail turning into a thread.
            props.ctx.ui.open(started.thread.id, { replace: true });
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // The same thing found a moment later: the check above reads the rows this view already has,
        // and a mail deleted between that read and this write fails at the server instead.
        failure.value = message.includes("deleted container")
            ? "This mail is no longer in the mailbox. Reload to see what is there now."
            : message;
    } finally {
        busy.value = false;
    }
}
</script>

<template>
    <div class="mail-reply-actions" data-slot="mail-actions">
        <p v-if="failure" class="mail-note mail-note-bad">{{ failure }}</p>
        <template v-if="canEdit">
            <button class="mail-button" type="button" :disabled="busy" @click="begin('reply')">Reply</button>
            <button class="mail-button" type="button" :disabled="busy" @click="begin('replyAll')">Reply all</button>
            <button class="mail-button" type="button" :disabled="busy" @click="begin('forward')">Forward</button>
        </template>
    </div>
</template>
