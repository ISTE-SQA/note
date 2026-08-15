<script setup lang="ts">
import { formatWhen, readEvent } from "./model";
import { proseText, type ContainerContext } from "@note/plugin-api";
import { MarkdownView } from "@note/editor-document";
import { computed, ref, watchEffect } from "vue";

/** One event, printed (§5): the fields, labelled, with the notes underneath. */
const props = defineProps<{ ctx: ContainerContext }>();

const fields = computed(() => readEvent(props.ctx.container.value.config));
const locale = props.ctx.platform.locale;

/**
 * The notes, which are a page now (ADR 0024) and so have to be fetched rather than read off the row.
 *
 * Rendered rather than printed as characters: what is in there is markdown, and an export that shows
 * a heading as `## Agenda` is an export of the source rather than of the note. The old inline field
 * is still shown for an event whose notes have not been carried over yet.
 */
const notes = ref("");
watchEffect(async () => {
    const id = fields.value.notesId;
    notes.value = id ? await proseText(props.ctx, id) : fields.value.notes;
});
</script>

<template>
    <article class="event-export">
        <h1>{{ ctx.container.value.title || "Untitled event" }}</h1>
        <p><strong>When:</strong> {{ formatWhen(fields, locale) }}</p>
        <p v-if="fields.location"><strong>Where:</strong> {{ fields.location }}</p>
        <MarkdownView v-if="notes.trim()" class="event-export-notes" :source="notes" />
    </article>
</template>
