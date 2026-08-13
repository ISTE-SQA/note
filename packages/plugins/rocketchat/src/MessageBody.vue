<script setup lang="ts">
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { CONTENT, MarkdownView } from "@note/editor-document";
import { onMounted, ref, shallowRef } from "vue";

/**
 * One message's text and its file, if it had one.
 *
 * The text is read from the container's own CRDT document — a message is a `document@1` container,
 * written by the service through the platform (ADR 0010) — and rendered by the platform's read-only
 * renderer, so a chat message looks like every other piece of text here and can be quoted into a
 * document by copying it.
 *
 * The file is a File container, so it is opened by the file plugin, which is where the questions
 * about previews and about what is safe to show already have answers (§3.4).
 */
const props = defineProps<{ ctx: ContainerContext; container: Container }>();

const body = ref("");
const files = shallowRef<Container[]>([]);

onMounted(async () => {
    const [handle, children] = await Promise.all([
        props.ctx.document(props.container.id),
        props.ctx.containers.children(props.container.id, { limit: 20 })
    ]);
    await handle.ready;
    body.value = handle.doc.getText(CONTENT).toString();
    files.value = children.items;
});
</script>

<template>
    <div class="chat-body">
        <MarkdownView :source="body" />
        <ul v-if="files.length > 0" class="chat-files">
            <li v-for="file in files" :key="file.id">
                <button class="chat-file" type="button" @click="ctx.ui.open(file.id)">{{ file.title }}</button>
            </li>
        </ul>
    </div>
</template>
