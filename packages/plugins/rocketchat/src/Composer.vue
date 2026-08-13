<script setup lang="ts">
import { containerDrop } from "./drag";
import { toRocketChat, type ContainerLabel } from "./outbound";
import { findEmbeds } from "@note/editor-model";
import { NoteEditor, sendOnEnter } from "@note/editor-document";
import type { ContainerContext } from "@note/plugin-api";
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef } from "vue";

/**
 * Writing a message (§7.7).
 *
 * **The composer is the document editor.** Not a textarea that looks like one — the real `NoteEditor`
 * in its plain `v-model` mode, so a chat message is written with the same live preview, the same
 * slash commands and the same paste handling as everything else in this product. It is not
 * CRDT-bound: an unsent message belongs to whoever is writing it, and giving a draft a container
 * would put half-typed sentences in the tree and in everybody's search results.
 *
 * **What a chat message cannot carry is exported rather than dropped.** RocketChat's markdown is a
 * subset of ours, and a container embedded in a message is not text at all. So on the way out:
 *
 * - the syntax is converted (`outbound.ts`), so `**bold**` arrives as bold and not as asterisks;
 * - a **reference** — which is what a container dropped in here becomes (ADR 0012) — is a link;
 * - an **embed** is rendered to a picture by the platform (D13) and attached to the message, with the
 *   same link beside it. The picture is the record of what was sent; the link is where the work is.
 *
 * **Sending is a platform action.** The button calls this plugin's service through the platform,
 * which checks that this user may write here first. There is no path to it from the agent: §8's limit
 * is that the agent may draft and may never send, and it is kept by there being no send tool at all.
 */
const props = defineProps<{
    ctx: ContainerContext;
    /** The room container this posts into. */
    roomId: string;
    /** RocketChat's id for the message being replied to, when this composer is inside a thread. */
    threadId?: string;
    placeholder?: string;
}>();

const emit = defineEmits<{ sent: [] }>();

/**
 * A half-written message belongs to the **view**, not to this component (`ctx.view`).
 *
 * Keyed by the room, so the rail can be clicked through without losing what was typed in each — and
 * separately for a thread, because a reply to a thread and a line in the channel are two different
 * unsent messages that happen to be on screen at once.
 */
const draft = props.ctx.view.ref(`draft:${props.roomId}:${props.threadId ?? ""}`, "");

const sending = ref(false);
const progress = ref("");
const failure = ref("");

const box = useTemplateRef<HTMLElement>("box");
let release: (() => void) | undefined;
onMounted(() => {
    if (box.value) {
        release = props.ctx.ui.reserve(box.value);
    }
});
onBeforeUnmount(() => release?.());

// Enter posts the message and Shift-Enter starts a line — the chat convention, and the one place
// this editor behaves differently from a page.
const extensions = [containerDrop(), sendOnEnter(() => void send())];
const canSend = computed(() => draft.value.trim().length > 0 && !sending.value);

/**
 * What to call each container the draft points at, and where it lives.
 *
 * Resolved before the conversion, because the conversion is pure and a title is a request. A
 * container that cannot be read — deleted, or somebody else's — still gets a link, labelled with what
 * we know: the alternative is refusing to send a message because one word in it is stale.
 */
async function labels(markdown: string): Promise<Map<string, ContainerLabel>> {
    const ids = [...new Set(findEmbeds(markdown).map((embed) => embed.ref.containerId))];
    const entries = await Promise.all(
        ids.map(async (id): Promise<[string, ContainerLabel]> => {
            const url = `${window.location.origin}/c/${id}`;
            try {
                const container = await props.ctx.containers.get(id);
                return [id, { title: container.title || "Untitled", url }];
            } catch {
                return [id, { title: "A page in Note", url }];
            }
        })
    );
    return new Map(entries);
}

async function send(): Promise<void> {
    if (!canSend.value) {
        return;
    }
    sending.value = true;
    failure.value = "";
    try {
        const source = draft.value;
        const resolved = await labels(source);
        const outbound = toRocketChat(source, (id) => resolved.get(id) ?? { title: "A page in Note", url: "" });

        // One render per embedded container, in the order they appeared. PNG rather than PDF: a
        // picture is previewed inline by every chat client and a document is not, and a message whose
        // point is "look at this" should not need a download first.
        const attachments = [];
        for (const containerId of outbound.exports) {
            const label = resolved.get(containerId)?.title ?? "Attachment";
            const filename = `${label.replace(/[/\\?%*:|"<>]/g, "-")}.png`;
            progress.value = `Rendering ${label}…`;
            const rendered = await props.ctx.exports.render(containerId, { format: "png" });

            // Handed to the room rather than passed by id, and this is not a detour: a plugin service
            // may only reach containers of the types it declares (ADR 0010), so the chat service can
            // no more read a blob hanging off a *document* than it can read the document. The person
            // sending the message can read both, so the bytes come back here and are stored against
            // the room — which is where the message they are about is going anyway. The platform
            // deduplicates by digest, so the picture exists once however many times it is sent.
            const bytes = await props.ctx.blobs.bytes(rendered.blobId, containerId);
            const stored = await props.ctx.blobs.upload(
                props.roomId,
                new File([bytes], filename, { type: rendered.contentType }),
                { role: "outbound" }
            );
            attachments.push({
                blobId: stored.id,
                containerId: props.roomId,
                filename,
                contentType: rendered.contentType
            });
        }

        progress.value = attachments.length > 0 ? "Sending with attachments…" : "";
        await props.ctx.rpc({
            containerId: props.roomId,
            action: "send",
            payload: {
                markdown: outbound.text,
                ...(props.threadId ? { threadId: props.threadId } : {}),
                ...(attachments.length > 0 ? { attachments } : {})
            }
        });
        draft.value = "";
        emit("sent");
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        sending.value = false;
        progress.value = "";
    }
}
</script>

<template>
    <!-- The shell keeps its floating chrome off this box (ADR 0016): the Send button is in the corner
         the agent's button wants, and used to be underneath it. The reservation is the *row* and not
         the bar around it (ADR 0017): the bar's padding is not a control, and clearing it as though it
         were put this composer's button ten pixels further from its content than every other one. -->
    <section class="chat-composer" data-slot="chat-composer">
        <p v-if="failure" class="chat-note chat-note-bad">{{ failure }}</p>
        <div ref="box" class="chat-composer-row">
            <div class="chat-editor">
                <!-- `note-composer` is the editor's own class for "this is a box, not a page": it
                     undoes the 40vh of scroll room a document reserves under its last line. -->
                <NoteEditor
                    v-model="draft"
                    class="note-composer"
                    :placeholder="placeholder ?? 'Write a message…'"
                    :extensions="extensions"
                />
            </div>
            <button
                class="chat-send"
                type="button"
                :disabled="!canSend"
                :aria-label="threadId ? 'Send the reply' : 'Send the message'"
                @click="send"
            >
                <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                    <path
                        d="m3 3 18 9-18 9 4-9z"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linejoin="round"
                    />
                </svg>
            </button>
        </div>
        <p v-if="progress" class="chat-note">{{ progress }}</p>
    </section>
</template>
