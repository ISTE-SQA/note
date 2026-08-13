<script setup lang="ts">
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { MarkdownView } from "@note/editor-document";
import { computed, onMounted, ref, shallowRef } from "vue";

/**
 * One message's text and whatever it carried.
 *
 * The text arrives as a prop rather than being fetched here: the conversation reads every message it
 * is about to draw *before* drawing any of them, so a room opens as a room rather than as fifty lines
 * appearing one at a time. It is the markdown the mirror wrote, rendered by the platform's read-only
 * renderer, so a chat message looks like every other piece of text here and can be quoted into a
 * document by copying it.
 *
 * A file is a File container, so it is opened by the file plugin, which is where the questions about
 * previews and about what is safe to show already have answers (§3.4). **A picture is shown**, not
 * listed: an image posted in a chat is the message, and a row saying `screenshot.png` in a chat
 * client is a client that has forgotten what it is for. The bytes come from the platform's own origin
 * like every other image here, which is what makes showing them possible at all under `img-src 'self'`.
 */
const props = defineProps<{
    ctx: ContainerContext;
    container: Container;
    /** The message's markdown, already read by the conversation. */
    body: string;
    /** Whether the mirror stored an upload under this message. Almost never true, and cheap to ask. */
    hasFile: boolean;
}>();

/** Fired when a picture has finished loading and the message is therefore its final height. */
const emit = defineEmits<{ shown: [] }>();

interface Attachment {
    container: Container;
    blobId: string;
    filename: string;
    contentType: string;
    /** The platform's URL for the bytes, for an `<img>`. Empty for anything that is not a picture. */
    imageUrl: string;
}

const files = shallowRef<Attachment[]>([]);
const ready = ref(false);

const hasText = computed(() => props.body.trim().length > 0);

function describe(container: Container): Attachment {
    const config = (container.config as Record<string, unknown> | null) ?? {};
    const blobId = typeof config.blobId === "string" ? config.blobId : "";
    const contentType = typeof config.contentType === "string" ? config.contentType : "";
    return {
        container,
        blobId,
        filename: typeof config.filename === "string" ? config.filename : container.title,
        contentType,
        imageUrl: blobId && contentType.startsWith("image/") ? props.ctx.blobs.contentUrl(blobId, container.id) : ""
    };
}

onMounted(async () => {
    if (!props.hasFile) {
        // The overwhelming majority of messages. `hasFile` is on the container the mirror wrote, so
        // asking is free — and a transcript that listed every message's children would make one
        // request per line to learn that there is nothing under it.
        ready.value = true;
        return;
    }
    const children = await props.ctx.containers.children(props.container.id, { limit: 20 });
    files.value = children.items.filter((child) => child.type === "file").map(describe);
    ready.value = true;
});
</script>

<template>
    <div class="chat-body">
        <MarkdownView v-if="hasText" :source="body" />
        <ul v-if="files.length > 0" class="chat-files">
            <li v-for="file in files" :key="file.container.id">
                <button
                    v-if="file.imageUrl"
                    class="chat-image"
                    type="button"
                    :title="`Open ${file.filename}`"
                    @click="ctx.ui.open(file.container.id)"
                >
                    <img :src="file.imageUrl" :alt="file.filename" @load="emit('shown')" />
                </button>
                <button v-else class="chat-file" type="button" @click="ctx.ui.open(file.container.id)">
                    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                        <path
                            d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                        />
                    </svg>
                    {{ file.filename }}
                </button>
            </li>
        </ul>
    </div>
</template>
