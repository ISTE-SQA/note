<script setup lang="ts">
import { ancestorOfType, draftConfig, readDraft } from "./draft";
import { parseAddresses } from "./compose";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { CONTENT, NoteEditor, containerCommands, containerDrop, exportEmbeds } from "@note/editor-document";
import type { DocumentHandle } from "@note/plugin-api";
import type { RenderMode } from "@note/protocol";
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from "vue";

/**
 * An unsent mail (§7.6) — the composer, and the view of a `mail-draft` container.
 *
 * One component for both, because they are the same thing: the draft under a conversation is drawn
 * inside the thread, and the same draft opened from the tree is drawn on its own. Nothing here reads
 * `ctx.containerId` for the body; it takes the draft as a prop, and the type's own view passes the
 * container it is.
 *
 * **The body is the document editor over the draft's own CRDT.** Not a `v-model` string this time,
 * which is what it was for as long as a draft was view state — so the reply is synchronised, survives
 * the tab, and above all can hold a **container**: `/embed`, `/reference` and a drop from the sidebar
 * all work here exactly as they do on a page, because they are the editor's and not the document
 * plugin's (`editor/containers.ts`).
 *
 * **What a mail cannot carry is exported rather than dropped.** An embed is not text; on the way out
 * it is rendered to a picture by the platform (D13), attached, and replaced in the body by a link
 * back to the container. The picture is the record of what was sent; the link is where the work is.
 *
 * **Sending is a platform action.** The button calls this plugin's service through the platform,
 * which checks that this user may edit the account first. There is no path to it from the agent: §8's
 * limit is that the agent may draft and may never send, and it is kept by there being no send tool at
 * all — the agent can make one of these containers and fill it in, and that is the whole of what it
 * can do.
 */
const props = defineProps<{
    ctx: ContainerContext;
    /** The draft container. Its own view passes `ctx.container.value`; a thread passes its child. */
    draft: Container;
}>();

const emit = defineEmits<{ sent: []; discarded: [] }>();

const handle = shallowRef<DocumentHandle>();
const fields = ref(readDraft(props.draft));
const sending = ref(false);
const progress = ref("");
const failure = ref("");
const canEdit = computed(() => props.ctx.permission.value !== "view");

/** Comma-separated, because that is how a person types recipients and how they read them back. */
const toField = ref(fields.value.to.join(", "));
const ccField = ref(fields.value.cc.join(", "));
const subjectField = ref(fields.value.subject);
const showCc = ref(fields.value.cc.length > 0);

const embed = (containerId: string, element: HTMLElement, options?: { mode?: RenderMode; readonly?: boolean }) =>
    props.ctx.ui.embed(containerId, element, options);
const extensions = [containerDrop(props.ctx)];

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

watch(
    () => props.draft.id,
    async (id) => {
        fields.value = readDraft(props.draft);
        toField.value = fields.value.to.join(", ");
        ccField.value = fields.value.cc.join(", ");
        subjectField.value = fields.value.subject;
        showCc.value = fields.value.cc.length > 0;
        const opened = await props.ctx.document(id);
        await opened.ready;
        handle.value = opened;
    },
    { immediate: true }
);

// --- the headers, which are configuration and are written as they are typed ------------------------

let timer: ReturnType<typeof setTimeout> | undefined;

function scheduleHeaders(): void {
    if (!canEdit.value) {
        return;
    }
    clearTimeout(timer);
    timer = setTimeout(() => void writeHeaders(), 500);
}

async function writeHeaders(): Promise<void> {
    fields.value = {
        ...fields.value,
        to: parseAddresses(toField.value),
        cc: parseAddresses(ccField.value),
        subject: subjectField.value
    };
    try {
        await props.ctx.containers.update(props.draft.id, {
            // The subject is the container's title as well: it is what the tree, the folder listing
            // and search all show, and a draft called "Untitled" among five replies is unfindable.
            title: subjectField.value.trim() || "Draft",
            config: draftConfig(fields.value)
        });
    } catch (error) {
        props.ctx.log.warn("could not save the draft's headers", { error: String(error) });
    }
}

props.ctx.onDispose(() => {
    clearTimeout(timer);
    if (canEdit.value) {
        void writeHeaders();
    }
});

// --- sending ---------------------------------------------------------------------------------------

/** The markdown in the draft, read from the CRDT rather than kept beside it. */
function body(): string {
    return handle.value ? handle.value.doc.getText(CONTENT).toString() : "";
}

async function send(): Promise<void> {
    if (sending.value || !canEdit.value) {
        return;
    }
    await writeHeaders();
    const to = parseAddresses(toField.value);
    if (to.length === 0) {
        failure.value = "This needs somebody to send it to.";
        return;
    }
    const markdown = body();
    if (!markdown.trim()) {
        failure.value = "There is nothing in this one yet.";
        return;
    }

    sending.value = true;
    failure.value = "";
    try {
        const account = await ancestorOfType(props.ctx, props.draft, "mail-account");
        if (!account) {
            throw new Error("This draft is not inside a mail account");
        }

        // Every embedded container becomes a file on the way out, stored under the draft — which is
        // where it belongs and, more to the point, a container this plugin's service may read: the
        // send handler is given ids and fetches the bytes server-side rather than making this browser
        // upload a forwarded attachment twice (ADR 0010).
        const outbound = await exportEmbeds(props.ctx, markdown, {
            storeIn: props.draft.id,
            format: "png",
            asFiles: true,
            onProgress: (label) => (progress.value = `Rendering ${label}…`)
        });
        progress.value = outbound.attachments.length > 0 ? "Sending with attachments…" : "Sending…";

        await props.ctx.rpc({
            containerId: account.id,
            action: "send",
            payload: {
                to,
                cc: parseAddresses(ccField.value),
                subject: subjectField.value,
                markdown: outbound.text,
                attachmentIds: [
                    ...fields.value.attachmentIds,
                    ...outbound.attachments.map((attachment) => attachment.containerId)
                ],
                // A forward starts a conversation with somebody who was not in this one, so it carries
                // no threading headers; a reply carries the id of what it answers so their client
                // groups it.
                ...(fields.value.mode === "forward"
                    ? {}
                    : { inReplyTo: fields.value.inReplyTo, references: fields.value.references })
            }
        });

        // Gone once it has gone. What was sent comes back through the mirror as a message in the Sent
        // folder, which is the copy that is a record; a draft left behind here would be a second one
        // that quietly stops matching it.
        await props.ctx.containers.remove(props.draft.id);
        props.ctx.ui.toast("Sent", { kind: "success" });
        emit("sent");
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        sending.value = false;
        progress.value = "";
    }
}

async function discard(): Promise<void> {
    const sure = await props.ctx.ui.confirm("Throw this draft away?", {
        description: "It has not been sent. This cannot be undone from here.",
        confirmLabel: "Discard"
    });
    if (!sure) {
        return;
    }
    try {
        await props.ctx.containers.remove(props.draft.id);
        emit("discarded");
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    }
}
</script>

<template>
    <!-- The reservation is the content, not the bar (ADR 0017): the shell keeps one distance from
         every reserved box, and measuring this one from the outside of the bar's padding would put
         the agent's button further from this composer than from the one next to it. -->
    <section class="mail-compose" data-slot="mail-draft">
        <div ref="box" class="mail-compose-body">
            <!-- Said once, plainly, at the top: this is not a message, it has not gone anywhere, and
                 it will still be here tomorrow. The tree says the same thing with a pencil. -->
            <p class="mail-draft-mark">
                <span class="mail-draft-badge">Draft</span>
                <span>Not sent yet.</span>
            </p>

            <p v-if="failure" class="mail-note mail-note-bad">{{ failure }}</p>

            <label class="mail-field">
                <span class="mail-field-label">To</span>
                <input
                    v-model="toField"
                    class="mail-filter"
                    type="text"
                    autocomplete="off"
                    placeholder="somebody@example.com"
                    :readonly="!canEdit"
                    @input="scheduleHeaders"
                />
                <button
                    v-if="!showCc && canEdit"
                    class="mail-button mail-button-quiet"
                    type="button"
                    @click="showCc = true"
                >
                    Cc
                </button>
            </label>
            <label v-if="showCc" class="mail-field">
                <span class="mail-field-label">Cc</span>
                <input
                    v-model="ccField"
                    class="mail-filter"
                    type="text"
                    autocomplete="off"
                    :readonly="!canEdit"
                    @input="scheduleHeaders"
                />
            </label>
            <label class="mail-field">
                <span class="mail-field-label">Subject</span>
                <input
                    v-model="subjectField"
                    class="mail-filter"
                    type="text"
                    :readonly="!canEdit"
                    @input="scheduleHeaders"
                />
            </label>
            <p v-if="fields.attachmentIds.length > 0" class="mail-compose-head">
                Carrying {{ fields.attachmentIds.length }}
                {{ fields.attachmentIds.length === 1 ? "attachment" : "attachments" }}.
            </p>

            <!-- The product's own editor, over this draft's own document: the same live preview, slash
                 commands, paste handling and embeds as any page. `note-composer` is the editor's class
                 for "this is a box, not a page" — it drops the 40vh of scroll room a document reserves
                 under its last line, and the reading measure that would otherwise centre a reply in
                 the middle of a wide pane. -->
            <div class="mail-compose-editor">
                <NoteEditor
                    v-if="handle"
                    :doc="handle.doc"
                    :presence="handle.presence"
                    :user="{ id: ctx.platform.user.id, name: ctx.platform.user.displayName }"
                    :embed="embed"
                    :commands="containerCommands(ctx)"
                    :extensions="extensions"
                    :readonly="!canEdit"
                    class="note-composer"
                    placeholder="Write a reply, or press / for commands"
                />
            </div>

            <div class="mail-compose-actions">
                <button
                    class="mail-button mail-button-primary"
                    type="button"
                    :disabled="sending || !canEdit"
                    @click="send"
                >
                    {{ sending ? "Sending…" : "Send" }}
                </button>
                <button
                    v-if="canEdit"
                    class="mail-button mail-button-quiet"
                    type="button"
                    :disabled="sending"
                    @click="discard"
                >
                    Discard
                </button>
                <span v-if="progress" class="mail-hint">{{ progress }}</span>
            </div>
        </div>
    </section>
</template>
