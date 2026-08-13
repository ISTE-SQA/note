<script setup lang="ts">
import MailHtmlView from "./MailHtmlView.vue";
import { text, type MessageInfo } from "./config";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { CONTENT, MarkdownView } from "@note/editor-document";
import { computed, onMounted, ref, shallowRef, watch } from "vue";

/**
 * One message's body and its attachments — in either of the two forms a mirrored mail has.
 *
 * **As sent** is the sender's own HTML, drawn in an isolated frame (`MailHtmlView.vue`). It is the
 * default when there is any, because a mail that was written as a layout is not the same document
 * once it has been flattened into a column of text: an invoice, a booking, a newsletter all lose the
 * thing that made them readable.
 *
 * **As text** is the markdown the service converted it to, rendered by the platform's own renderer.
 * That is the representation everything else in the product works from — it is what search indexed,
 * what the agent reads, and what a copy-paste into a document produces — so it stays one click away
 * rather than being replaced. It is also all there is for a plain-text mail, and the fallback for
 * anything mirrored before the HTML was kept.
 *
 * Attachments are File containers (§7.6), so they are *embedded* rather than drawn here. The file
 * plugin already knows how to preview a PDF and how to refuse to show something nobody has marked
 * safe, and mail is not the place to have a second opinion about either.
 */
const props = defineProps<{ ctx: ContainerContext; container: Container; info: MessageInfo }>();

const body = ref("");
const attachments = shallowRef<Container[]>([]);
const loading = ref(true);
const html = ref("");
const htmlFailure = ref("");
const mode = ref<"sent" | "text">("text");

const htmlBlobId = computed(() => text(props.container, "htmlBlobId"));

onMounted(async () => {
    try {
        const [handle, children] = await Promise.all([
            props.ctx.document(props.container.id),
            props.ctx.containers.children(props.container.id, { limit: 50 })
        ]);
        await handle.ready;
        body.value = handle.doc.getText(CONTENT).toString();
        // Files only. A message is a `document@1` container, so the document projection creates a
        // `document.section` child per heading in its body (ADR 0011) — and a newsletter with an
        // `<h1>` in it was listing "Three things happened this week" as an attachment.
        attachments.value = children.items.filter((child) => child.type === "file");
    } finally {
        loading.value = false;
    }
});

/**
 * The sender's HTML, read as bytes rather than pointed at.
 *
 * `blobs.bytes` and not `contentUrl`, because the markup has to be *parsed* before it is rendered —
 * that is where the images are held back — and because the frame it ends up in has no origin and could
 * not fetch a same-origin URL anyway.
 */
watch(
    htmlBlobId,
    async (blobId) => {
        html.value = "";
        htmlFailure.value = "";
        if (!blobId) {
            mode.value = "text";
            return;
        }
        try {
            const bytes = await props.ctx.blobs.bytes(blobId, props.container.id);
            html.value = new TextDecoder().decode(bytes);
            mode.value = "sent";
        } catch (error) {
            // A mail whose HTML cannot be read is a mail that reads as text. Worth saying once, quietly,
            // rather than replacing the message with an error: the body is right there in the other tab.
            htmlFailure.value = error instanceof Error ? error.message : "The original could not be read.";
            mode.value = "text";
        }
    },
    { immediate: true }
);
</script>

<template>
    <div class="mail-body">
        <!-- Only offered when there are two things to choose between. -->
        <div v-if="html" class="mail-form-switch" role="group" aria-label="How to show this message">
            <button
                class="mail-switch-option"
                type="button"
                :data-active="mode === 'sent' || undefined"
                @click="mode = 'sent'"
            >
                As sent
            </button>
            <button
                class="mail-switch-option"
                type="button"
                :data-active="mode === 'text' || undefined"
                @click="mode = 'text'"
            >
                As text
            </button>
        </div>

        <p v-if="loading" class="mail-note">Loading…</p>
        <MailHtmlView
            v-else-if="mode === 'sent' && html"
            :ctx="ctx"
            :source="html"
            :container-id="container.id"
            :attachments="attachments"
        />
        <MarkdownView v-else :source="body" />

        <p v-if="htmlFailure" class="mail-note">{{ htmlFailure }}</p>

        <ul v-if="attachments.length > 0" class="mail-attachments">
            <li v-for="attachment in attachments" :key="attachment.id">
                <button class="mail-attachment" type="button" @click="ctx.ui.open(attachment.id)">
                    {{ attachment.title }}
                </button>
            </li>
        </ul>
    </div>
</template>
