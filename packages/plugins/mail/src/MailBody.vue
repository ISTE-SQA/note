<script setup lang="ts">
import MailHtmlView from "./MailHtmlView.vue";
import { startMailDrag } from "./drag";
import { text, type MessageInfo } from "./config";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { CONTENT, MarkdownView } from "@note/editor-document";
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";

/**
 * One message's body and its attachments.
 *
 * **The mail is shown as it was sent** whenever the sender wrote any HTML — in an isolated frame
 * (`MailHtmlView.vue`) — because a mail that was written as a layout is not the same document once it
 * has been flattened into a column of text: an invoice, a booking, a newsletter all lose the thing that
 * made them readable.
 *
 * There was a switch here offering the converted markdown as a second view, and it is gone. The
 * markdown has not gone anywhere — it is what the platform stores, what search indexed, what the agent
 * reads, and what a copy into a document produces — but that makes it the *representation*, not a
 * second reading of the mail. Offering both asked the reader a question ("which of these two is the
 * message?") that has one answer, and put a control above every single mail to ask it.
 *
 * A plain-text mail, and anything mirrored before the HTML was kept, is rendered from that markdown
 * with the platform's own renderer. Same component, no choice to make.
 *
 * Attachments are File containers (§7.6), so they are *embedded* rather than drawn here. The file
 * plugin already knows how to preview a PDF and how to refuse to show something nobody has marked
 * safe, and mail is not the place to have a second opinion about either.
 */
const props = defineProps<{ ctx: ContainerContext; container: Container; info: MessageInfo }>();

const body = ref("");
const children = shallowRef<Container[]>([]);
const loading = ref(true);
const html = ref("");
const htmlFailure = ref("");

const htmlBlobId = computed(() => text(props.container, "htmlBlobId"));

/**
 * What the sender attached — which is not the same set as the message's files.
 *
 * A remote image the reader agreed to load is stored as a file container of this message too
 * (`loadImages`), because that is how this product keeps bytes: addressable, permissioned, and never
 * fetched from a stranger's server twice. But it is not an attachment. A newsletter has fifteen of
 * them, they are already on screen inside the message, and listing them here buries the one thing in
 * the strip that somebody actually sent — the invoice.
 */
const attachments = computed(() => children.value.filter((child) => !text(child, "remoteUrl")));

async function load(): Promise<void> {
    loading.value = true;
    try {
        const [handle, page] = await Promise.all([
            props.ctx.document(props.container.id),
            props.ctx.containers.children(props.container.id, { limit: 50 })
        ]);
        await handle.ready;
        body.value = handle.doc.getText(CONTENT).toString();
        // Files only. A message is a `document@1` container, so the document projection creates a
        // `document.section` child per heading in its body (ADR 0011) — and a newsletter with an
        // `<h1>` in it was listing "Three things happened this week" as an attachment.
        children.value = page.items.filter((child) => child.type === "file");
    } finally {
        loading.value = false;
    }
}

/**
 * Unhooked when *this* component goes, not when the container instance does: a thread collapses and
 * re-expands its messages as they are read, and `ctx.onDispose` would keep one subscription per
 * expansion for as long as the thread is open.
 */
let unsubscribe: (() => void) | undefined;

onMounted(() => {
    void load();
    // Loading a mail's images creates file containers under it. Without this the pictures appear only
    // on the next visit, because the frame is told about them through this list.
    unsubscribe = props.ctx.containers.onChanged((event) => {
        if (event.parentId === props.container.id) {
            void load();
        }
    });
});

onBeforeUnmount(() => unsubscribe?.());

/**
 * The sender's HTML, read as bytes rather than pointed at.
 *
 * `blobs.bytes` and not `contentUrl`, because the markup has to be *parsed* before it is rendered —
 * that is where the images are held back — and because the frame it ends up in is allowed to load
 * nothing but `data:` and could not fetch a URL of ours anyway.
 */
watch(
    htmlBlobId,
    async (blobId) => {
        html.value = "";
        htmlFailure.value = "";
        if (!blobId) {
            return;
        }
        try {
            const bytes = await props.ctx.blobs.bytes(blobId, props.container.id);
            html.value = new TextDecoder().decode(bytes);
        } catch (error) {
            // A mail whose HTML cannot be read is a mail that reads as text. Worth saying once, quietly,
            // rather than replacing the message with an error: the words are all still there.
            htmlFailure.value = error instanceof Error ? error.message : "The original could not be read.";
        }
    },
    { immediate: true }
);
</script>

<template>
    <div class="mail-body">
        <!--
            `htmlBlobId` and not `html`: whether this mail has an original is known from its config,
            synchronously, while the markup itself takes a fetch to arrive. Rendering the markdown in
            the meantime drew the mail twice — and because a converted body still names the sender's
            image URLs, the first of those two drew them from *this page*, where the platform's CSP
            refused them one console error at a time.
        -->
        <p v-if="loading" class="mail-note">Loading…</p>
        <MailHtmlView v-else-if="html" :ctx="ctx" :source="html" :container-id="container.id" :attachments="children" />
        <p v-else-if="htmlBlobId && !htmlFailure" class="mail-note">Loading…</p>
        <MarkdownView v-else :source="body" />

        <p v-if="htmlFailure" class="mail-note">{{ htmlFailure }}</p>

        <!--
            Draggable, like every card in this product (ADR 0012). An attachment is a container, and a
            container you cannot pick up is the one place in the platform where that stops being true —
            filing an invoice by dragging it into a directory is the whole reason a mail's files are
            containers rather than bytes on a message.
        -->
        <ul v-if="attachments.length > 0" class="mail-attachments">
            <li v-for="attachment in attachments" :key="attachment.id">
                <button
                    class="mail-attachment"
                    type="button"
                    draggable="true"
                    @click="ctx.ui.open(attachment.id)"
                    @dragstart="startMailDrag($event, attachment.id, attachment.title)"
                >
                    {{ attachment.title }}
                </button>
            </li>
        </ul>
    </div>
</template>
