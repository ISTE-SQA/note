<script setup lang="ts">
import type { MessageInfo } from "./config";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { CONTENT, MarkdownView } from "@note/editor-document";
import { onMounted, ref, shallowRef } from "vue";

/**
 * One message's body and its attachments.
 *
 * The body is markdown — converted from whatever the sender's client emitted, once, at the edge of
 * the service (`imap.ts`) — so it is rendered by the platform's own read-only renderer. That is not a
 * convenience: it means a mail looks like every other piece of text in this product, that quoting one
 * into a document is a copy-paste, and that the same markdown is what search indexed and what the
 * agent reads.
 *
 * It is read from the container's CRDT document rather than from a projection, because a message
 * *is* a `document@1` container — the same handle the document editor opens, opened read-only. The
 * service wrote it through the platform (ADR 0010) and it arrived here the same way anyone's typing
 * would.
 *
 * Attachments are File containers (§7.6), so they are *embedded* rather than drawn here. The file
 * plugin already knows how to preview a PDF and how to refuse to show something nobody has marked
 * safe, and mail is not the place to have a second opinion about either.
 */
const props = defineProps<{ ctx: ContainerContext; container: Container; info: MessageInfo }>();

const body = ref("");
const attachments = shallowRef<Container[]>([]);
const loading = ref(true);

onMounted(async () => {
    try {
        const [handle, children] = await Promise.all([
            props.ctx.document(props.container.id),
            props.ctx.containers.children(props.container.id, { limit: 50 })
        ]);
        await handle.ready;
        body.value = handle.doc.getText(CONTENT).toString();
        attachments.value = children.items;
    } finally {
        loading.value = false;
    }
});
</script>

<template>
    <div class="mail-body">
        <p v-if="loading" class="mail-note">Loading…</p>
        <MarkdownView v-else :source="body" />

        <ul v-if="attachments.length > 0" class="mail-attachments">
            <li v-for="attachment in attachments" :key="attachment.id">
                <button class="mail-attachment" type="button" @click="ctx.ui.open(attachment.id)">
                    {{ attachment.title }}
                </button>
            </li>
        </ul>
    </div>
</template>
