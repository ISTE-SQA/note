<script setup lang="ts">
import { Button } from "@note/ui/button";
import { startDraft } from "../lib/draft";
import type { MessageInfo } from "../lib/config";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import type { ComposeMode } from "../lib/compose";
import { CONTENT } from "@note/editor-document";
import { roleOf, type FolderRole } from "../lib/folders";
import { computed, onMounted, ref } from "vue";

/**
 * Reply, reply all, forward — the three buttons, and nothing else.
 *
 * They used to open a box. They now make a **container**: answering a mail creates a `mail-draft`
 * inside the conversation the mail is in, which since ADR 0090 is every mail. Nothing is created or
 * moved to make room for it (`draft.ts`), and so nothing navigates — the reader is already looking at
 * the conversation the composer has just appeared in.
 *
 * **Under every message, and every press makes one.** A conversation draws these beneath each mail it
 * has open rather than once at the bottom aimed at the last one, because the mail you are reading is
 * the one you answer — and a draft already being written is no reason to refuse a forward of
 * something else in the same thread. There is deliberately no "you already have a reply open" guard
 * here: what a person is in the middle of is theirs to decide, and the thread stacks the results.
 */
const props = defineProps<{
    ctx: ContainerContext;
    /** The message being answered — the one these buttons are drawn under. */
    container: Container;
    info: MessageInfo;
    /** The conversation's subject, which is the thread's title and not necessarily this message's. */
    subject: string;
}>();

const emit = defineEmits<{ started: [Container] }>();

const busy = ref(false);
const failure = ref("");
const canEdit = computed(() => props.ctx.permission.value !== "view");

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
        const started = await startDraft(props.ctx, {
            message: props.container,
            info: props.info,
            subject: props.subject,
            mode,
            ...(mode === "forward" ? { body: await originalBody() } : {})
        });
        emit("started", started.draft);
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

/**
 * What the folder this conversation sits in is for, so the buttons can say what they will do: Delete in
 * Trash deletes for good, and a mail in Junk is offered Not junk rather than Junk.
 */
const role = ref<FolderRole>();
onMounted(async () => {
    try {
        const thread = props.container.parentId ? await props.ctx.containers.get(props.container.parentId) : undefined;
        const folder = thread?.parentId ? await props.ctx.containers.get(thread.parentId) : undefined;
        role.value = folder ? roleOf(folder) : undefined;
    } catch {
        // The buttons still work without it; they only cannot tell Trash from anywhere else.
    }
});

/**
 * Delete, Junk and Not junk (ADR 0164). The service moves the mail on the server and takes it out of
 * this conversation; where it went arrives with the next check, a moment later.
 */
async function move(action: "trash" | "junk" | "notJunk"): Promise<void> {
    if (busy.value || !canEdit.value) {
        return;
    }
    const forGood = action === "trash" && role.value === "trash";
    if (forGood) {
        const sure = await props.ctx.ui.confirm("Delete this mail for good?", {
            description: "It is removed from the server, not moved to Trash. This cannot be undone.",
            confirmLabel: "Delete"
        });
        if (!sure) {
            return;
        }
    }
    busy.value = true;
    failure.value = "";
    try {
        await props.ctx.rpc({ containerId: props.container.id, action });
        const said = forGood
            ? "Deleted"
            : action === "trash"
              ? "Moved to Trash"
              : action === "junk"
                ? "Moved to Junk"
                : "Moved to Inbox";
        props.ctx.ui.toast(said, { kind: "success" });
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        busy.value = false;
    }
}
</script>

<template>
    <div class="flex flex-wrap items-center gap-2 pt-1" data-slot="mail-actions">
        <p v-if="failure" class="px-[0.1rem] py-2 text-destructive">{{ failure }}</p>
        <template v-if="canEdit">
            <Button variant="outline" size="sm" type="button" :disabled="busy" @click="begin('reply')">Reply</Button>
            <Button variant="outline" size="sm" type="button" :disabled="busy" @click="begin('replyAll')"
                >Reply all</Button
            >
            <Button variant="outline" size="sm" type="button" :disabled="busy" @click="begin('forward')"
                >Forward</Button
            >
            <Button variant="outline" size="sm" type="button" :disabled="busy" @click="move('trash')">{{
                role === "trash" ? "Delete for good" : "Delete"
            }}</Button>
            <Button
                v-if="role === 'junk'"
                variant="outline"
                size="sm"
                type="button"
                :disabled="busy"
                @click="move('notJunk')"
                >Not junk</Button
            >
            <Button
                v-else-if="role !== 'trash' && role !== 'sent' && role !== 'drafts'"
                variant="outline"
                size="sm"
                type="button"
                :disabled="busy"
                @click="move('junk')"
                >Junk</Button
            >
        </template>
    </div>
</template>
