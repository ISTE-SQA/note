<script setup lang="ts">
import MessageBody from "./MessageBody.vue";
import { continues, readMessage, whenLabel, type MessageInfo } from "./config";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { NoteEditor } from "@note/editor-document";
import { onMounted, ref, shallowRef } from "vue";

/**
 * A channel: its messages in order, and a composer under them (§7.7).
 *
 * The composer is the **document editor**, as it is for mail and for the same reason — what you type
 * into this product is typed in one editor, with the same preview, the same paste handling and the
 * same slash commands. It is unbound: an unsent message belongs to whoever is writing it, and giving
 * a draft a container would put half-typed sentences in the tree and in everybody's search results.
 *
 * Sending goes through the platform to this plugin's service, which checks nothing about permission
 * because the platform already did (ADR 0010). The agent cannot reach it: there is no tool.
 */
const props = defineProps<{ ctx: ContainerContext }>();

interface Entry {
    container: Container;
    info: MessageInfo;
    /** True when this message continues the one above: same person, minutes apart. */
    run: boolean;
}

const entries = shallowRef<Entry[]>([]);
const loading = ref(true);
const failure = ref("");
const draft = ref("");
const sending = ref(false);
const refreshing = ref(false);

async function load(): Promise<void> {
    failure.value = "";
    try {
        const page = await props.ctx.containers.children(props.ctx.containerId, { limit: 300 });
        const rows = page.items
            .map((container) => ({ container, info: readMessage(container), run: false }))
            .sort((left, right) => Date.parse(left.info.at) - Date.parse(right.info.at));
        for (let index = 1; index < rows.length; index += 1) {
            rows[index]!.run = continues(rows[index - 1]!.info, rows[index]!.info);
        }
        entries.value = rows;
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        loading.value = false;
    }
}

async function refresh(): Promise<void> {
    refreshing.value = true;
    try {
        await props.ctx.rpc({ containerId: props.ctx.containerId, action: "refresh" });
        await load();
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        refreshing.value = false;
    }
}

async function send(): Promise<void> {
    const text = draft.value.trim();
    if (sending.value || text.length === 0) {
        return;
    }
    sending.value = true;
    failure.value = "";
    try {
        await props.ctx.rpc({
            containerId: props.ctx.containerId,
            action: "send",
            payload: { markdown: text }
        });
        draft.value = "";
        // The service mirrors what it just posted before answering, so the message is already here.
        await load();
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        sending.value = false;
    }
}

onMounted(() => {
    void load();
    const stop = props.ctx.containers.onChanged((event) => {
        if (event.parentId === props.ctx.containerId) {
            void load();
        }
    });
    props.ctx.onDispose(stop);
});
</script>

<template>
    <div class="chat" data-slot="chat-channel">
        <header class="chat-head">
            <h1 class="chat-title">{{ ctx.container.value.title }}</h1>
            <button class="chat-button" type="button" :disabled="refreshing" @click="refresh">
                {{ refreshing ? "Checking…" : "Check now" }}
            </button>
        </header>

        <div class="chat-log">
            <p v-if="failure" class="chat-note chat-note-bad">{{ failure }}</p>
            <p v-else-if="loading" class="chat-note">Loading…</p>
            <p v-else-if="entries.length === 0" class="chat-note">
                Nothing mirrored here yet. “Check now” asks the server.
            </p>

            <article
                v-for="entry in entries"
                :key="entry.container.id"
                class="chat-message"
                :data-run="entry.run || undefined"
            >
                <p v-if="!entry.run" class="chat-meta">
                    <span class="chat-author">{{ entry.info.authorName || "someone" }}</span>
                    <span class="chat-when">{{ whenLabel(entry.info.at) }}</span>
                </p>
                <MessageBody :ctx="ctx" :container="entry.container" />
            </article>
        </div>

        <section class="chat-composer">
            <div class="chat-editor">
                <NoteEditor v-model="draft" placeholder="Write a message…" />
            </div>
            <button class="chat-button" type="button" :disabled="sending" @click="send">
                {{ sending ? "Sending…" : "Send" }}
            </button>
        </section>
    </div>
</template>
