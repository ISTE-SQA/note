<script setup lang="ts">
import { formatWhen, readEvent } from "../lib/model";
import { proseText, type ContainerContext } from "@note/plugin-api";
import { MarkdownView } from "@note/editor-document";
import { computed, nextTick, ref, watchEffect } from "vue";

/**
 * One event, printed (§5): the fields, labelled, with the notes underneath.
 *
 * `data-export-ready` is the render service's signal to take the picture
 * (`ExportView.whenProjectionReady`); without it every export of an event spent the readiness
 * timeout and failed. This view never had one — it had nothing to wait for — and now it does, because
 * the notes are a document under the event (ADR 0021) and have to be fetched.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const fields = computed(() => readEvent(props.ctx.container.value.config));
const locale = props.ctx.platform.locale;

/**
 * The notes, which are a page now (ADR 0021) and so have to be fetched rather than read off the row.
 *
 * Rendered rather than printed as characters: what is in there is markdown, and an export that shows
 * a heading as `## Agenda` is an export of the source rather than of the note. The old inline field
 * is still shown for an event whose notes have not been carried over yet.
 */
const notes = ref("");
const ready = ref(false);

watchEffect(async () => {
    const id = fields.value.notesId;
    notes.value = id ? await proseText(props.ctx, id) : fields.value.notes;
    await nextTick();
    ready.value = true;
});
</script>

<template>
    <article class="bg-background p-4 text-foreground" :data-export-ready="ready" data-testid="event-export">
        <h1 class="text-[1.25rem]">{{ ctx.container.value.title || "Untitled event" }}</h1>
        <p><strong>When:</strong> {{ formatWhen(fields, locale) }}</p>
        <p v-if="fields.location"><strong>Where:</strong> {{ fields.location }}</p>
        <MarkdownView v-if="notes.trim()" class="whitespace-pre-wrap" :source="notes" />
    </article>
</template>
