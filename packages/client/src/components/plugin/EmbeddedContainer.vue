<script setup lang="ts">
import ContainerHost from "@/components/plugin/ContainerHost.vue";
import { vTooltip } from "@/state/tooltip";
import { containerIcon, ensureIcons, resolveIcon } from "@/components/sidebar/icons";
import { openContainer } from "@/components/search/navigate";
import { describeType } from "@/state/container-types";
import { containerPresence, containersById, homeContainer, loadAncestors } from "@/state/containers";
import type { Container, RenderMode } from "@note/protocol";
import { Lock } from "@lucide/vue";
import { computed, onUnmounted, ref, watch } from "vue";

/**
 * What `UiApi.embed` mounts: one embedded container, inside its own shadow root inside the embedding
 * plugin's.
 *
 * The access decision is the whole reason this exists rather than a bare `ContainerHost`. §3.3 is
 * explicit that an embed the user may not read shows a placeholder and **never leaks the title**, so
 * the container row is fetched first and a refusal stops here — before anything with a title in it
 * has been rendered, and before the target plugin has been asked to do anything.
 *
 * ## The header, and why only some embeds get one
 *
 * An embed is two quite different things wearing the same syntax. A table created by `/table` is
 * *part of this page* — it was made here, it lives here, and it is only a container because that is
 * how concurrent editing of a grid works. An embed made by `/embed` points at something that exists
 * somewhere else and has a life of its own.
 *
 * The second one needs a caption and the first one does not, which is what `embedChrome` decides. A
 * referenced container gets its title, its type and where it lives, because "a document is quoted
 * here" is only useful if the reader can tell *which* document and go to it — two containers called
 * "Notes" are indistinguishable without the path. A contained one gets nothing at all: labelling a
 * table "Table, in this document" is a caption that says what the reader can already see.
 *
 * The `caption` prop is the third case: a referenced container whose *host* can say it better. A chat
 * quoting a message from its own room is one — the title of a message is its own first line, so the
 * strip said the quote twice and then named the room the reader is sitting in. The card stays,
 * because the frame is still doing its job; the strip goes, and the host takes over the way in.
 */
const props = defineProps<{
    containerId: string;
    mode: RenderMode;
    chrome?: "card" | "none";
    /**
     * Whether the caption strip is drawn at all, when there is a card to draw it in (`UiApi.embed`).
     *
     * A host says no when it can label the embed better than this can — a chat quoting a message from
     * its own room, where the title *is* the first line of the quote and the path is the room the
     * reader is in. The card stays; it is the strip that goes.
     */
    caption?: boolean;
    readonly?: boolean;
    /** This embed's view key, handed down by `UiApi.embed` so `ctx.view` is scoped to the tab. */
    viewKey?: string;
}>();

/**
 * Whether this embed may be drawn — live, not decided once on mount.
 *
 * `findContainer` used to be asked here in `onMounted` and its answer kept, which made a refusal
 * permanent for the life of the component. It is not: a second window of the same account receives
 * the text of an embed on the document's own sync and the container behind it on the change feed, and
 * the text can win — so the card asked about a container the copy had not been told about yet, said
 * *"This is not shared with you"*, and went on saying it until the tab was reloaded.
 * {@link containerPresence} is the same answer with the copy's reactivity left switched on.
 */
const presence = containerPresence(() => props.containerId);

/**
 * **A container in the trash is drawn as nothing for a moment, rather than as a refusal.**
 *
 * Taking a picture out of a page puts it in the trash (ADR 0011), so the undo that puts the text back
 * mounts this while the container is still in there — and the restore is a settle away, four hundred
 * milliseconds that the reader spent looking at *"This is not shared with you"* about their own
 * picture. It is the wrong sentence twice over: it is not a refusal, and it is about to stop being
 * true. Reported 2026-09-21.
 *
 * So a page that still names a container in the trash waits a beat before concluding anything. The
 * bound is there because the other way to reach this state is somebody trashing a container a page
 * embeds and leaving it there, and a page cannot wait for ever on an answer it has already had.
 */
const restoreGraceMs = 1_500;
const returning = ref(false);
let waking: ReturnType<typeof setTimeout> | undefined;
watch(
    presence,
    (now) => {
        clearTimeout(waking);
        returning.value = now === "trashed";
        if (now === "trashed") {
            waking = setTimeout(() => (returning.value = false), restoreGraceMs);
        }
    },
    { immediate: true }
);
onUnmounted(() => clearTimeout(waking));

const state = computed(() =>
    presence.value === "present"
        ? "ready"
        : (presence.value === "absent" || presence.value === "trashed") && !returning.value
          ? "denied"
          : "loading"
);
const path = ref<Container[]>([]);

const container = computed(() => containersById.get(props.containerId));
const icon = computed(() =>
    container.value ? containerIcon(container.value) : resolveIcon(describeType(container.value)?.icon)
);
const typeLabel = computed(() => describeType(container.value?.type)?.label ?? container.value?.type);

/**
 * The location, as titles from the top down. The private root is dropped for the same reason the
 * sidebar does not draw it as a row (§3.2): it is the floor everything stands on, so naming it in
 * every path says only "in your own account".
 */
const location = computed(() =>
    path.value
        .filter((ancestor) => ancestor.id !== homeContainer.value?.id)
        .map((ancestor) => ancestor.title)
        .join(" / ")
);

const captioned = computed(
    () =>
        props.caption !== false &&
        props.chrome !== "none" &&
        props.mode !== "reference" &&
        state.value === "ready" &&
        !!container.value
);

/**
 * A **reference** (§7.1): the container as a badge — its icon, its name, and a click that opens it.
 *
 * Drawn here rather than by whoever asked for it, which is the point of `reference` being a render
 * mode: the icon comes from the type registry, the title from the container row, the access decision
 * from the same fetch as every other embed, and the click from the shell's one door. A host needs an
 * id and an element, and gets a badge that matches every other badge in the product.
 */
const isReference = computed(() => props.mode === "reference");

/**
 * What there is to do once there is a container: the icon set the badge or the caption draws from,
 * and the path the caption names.
 *
 * Keyed on the container rather than run on mount, so it happens whenever an embed *becomes*
 * drawable — the late arrival above, or a host that points the same card at something else.
 */
watch(
    () => (state.value === "ready" ? props.containerId : undefined),
    (id) => {
        path.value = [];
        if (!id) {
            return;
        }
        const captions = props.chrome !== "none" && props.caption !== false;
        if (isReference.value || captions) {
            ensureIcons();
        }
        if (!captions) {
            return;
        }
        // Deliberately not awaited before the body is shown. The path is a caption; making the
        // embedded container wait for a walk to render would trade the thing the reader came for
        // against the label on it.
        void loadAncestors(id).then((ancestors) => {
            if (props.containerId === id) {
                path.value = ancestors;
            }
        });
    },
    { immediate: true }
);
</script>

<template>
    <!-- A reference: one badge, and nothing of the container itself. -->
    <button
        v-if="isReference && state === 'ready'"
        v-tooltip="`Open ${container?.title || 'Untitled'}`"
        type="button"
        class="note-reference"
        data-testid="note-reference"
        @click="openContainer(containerId, { from: viewKey, preview: true })"
    >
        <component :is="icon" class="note-reference-icon" aria-hidden="true" />
        <span class="note-reference-title">{{ container?.title || "Untitled" }}</span>
    </button>
    <span
        v-else-if="isReference && state === 'denied'"
        v-tooltip="'This is not shared with you'"
        class="note-reference note-reference-denied"
        data-testid="reference-denied"
    >
        Not shared with you
    </span>
    <span v-else-if="isReference" class="note-reference note-reference-denied">…</span>

    <div v-else class="note-embedded">
        <!--
            A button, not a heading with a link in it: the whole strip is the target, and its one
            action is the shell's one door — open this container in a tab (§6.3).

            It is also the embed's **grip**. An embed inside a document is a block like a heading or a
            table and moves like one, and the caption is the part of it that is unambiguously chrome —
            everything below belongs to the container inside, whose own drags are its business. The
            `dragstart` is not handled here: it crosses the shadow boundary composed, and the editor
            reads it off `composedPath()` along with the grips it draws itself (`block-drag.ts`).
            Which means this needs no idea of which document it is in, and there is none to be had
            from inside a shadow root anyway.

            `data-note-embed-grip` is what says "this is the chrome" out loud. The editor used to
            infer it — a `dragstart` from anywhere in here is retargeted onto the embed's host on its
            way out, so *any* drag inside the container looked like a drag of the card, and dragging a
            word between two cells of an embedded table filled the clipboard with the table's own id.
            One more piece of `data-note-*` vocabulary between the shell and the editor, on the same
            footing as `data-note-embed` itself.
        -->
        <button
            v-if="captioned"
            v-tooltip="`Open ${container!.title}`"
            type="button"
            draggable="true"
            data-note-embed-grip
            class="note-embedded-head"
            @click="openContainer(containerId, { from: viewKey, preview: true })"
        >
            <component :is="icon" class="note-embedded-icon" aria-hidden="true" />
            <span class="note-embedded-title">{{ container!.title || "Untitled" }}</span>
            <span v-if="typeLabel" class="note-embedded-type">{{ typeLabel }}</span>
            <span v-if="location" class="note-embedded-where">{{ location }}</span>
        </button>

        <ContainerHost
            v-if="state === 'ready'"
            :container-id="containerId"
            :mode="mode"
            :readonly="readonly"
            :view-key="viewKey"
        />
        <!--
            The one thing an embed is allowed to say about a container the reader may not see (§3.3):
            that there is one, and nothing else — not its title, not its type, not whether it is a
            refusal or a deletion, because telling those two apart tells the reader whether something
            they cannot see exists. Two lines rather than one so that the second can say what to do
            about it, which is the part somebody reading a page they were shared actually needs.
        -->
        <div v-else-if="state === 'denied'" class="note-embedded-message" data-testid="embed-denied">
            <p class="flex items-center gap-2 font-medium">
                <Lock class="size-3.5 shrink-0" aria-hidden="true" />
                This is not shared with you
            </p>
            <p class="mt-1">Whoever wrote this page can share it, and it will appear here.</p>
        </div>
        <p v-else class="note-embedded-message select-none">Loading…</p>
    </div>
</template>
