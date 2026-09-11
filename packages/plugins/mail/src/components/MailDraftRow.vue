<script setup lang="ts">
import { Button } from "@note/ui/button";
import { readDraft } from "../lib/draft";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed } from "vue";

/**
 * An unsent mail in a conversation that is **not** the one being written — one line, and the way back
 * into it.
 *
 * A thread can hold several drafts and always could: a reply and a forward of the same conversation
 * are two different unsent mails, and since the three buttons appear under every message rather than
 * only the last, starting a third is one click. Drawing all of them as composers is what made that
 * unusable — three sets of To, Cc, Subject and a writing box stacked in the bottom seventy per cent
 * of the pane, with the conversation squeezed above them and no way to tell which one the caret was
 * in.
 *
 * So one is open and the rest are rows. A row says who the mail is to and how it begins, which is
 * exactly what a collapsed message says (`MailEntry`), because the question is the same one: is this
 * the one I was looking for? Edit opens it, and what was open becomes a row like this.
 *
 * **No document is opened here.** A composer holds a live CRDT handle and a subscription per draft,
 * and the thread reads the text of the collapsed ones in a single request (`ContainerApi.contents`)
 * and hands it down. Drawing a list must not cost a socket per row.
 */
const props = defineProps<{
    ctx: ContainerContext;
    draft: Container;
    /** The opening words of the draft, read by the conversation for every row at once. */
    preview?: string;
}>();

const emit = defineEmits<{ edit: [] }>();

const fields = computed(() => readDraft(props.draft));

/**
 * Who it is to, or what it is — a draft with no recipient yet is the ordinary state of a forward
 * somebody has not addressed, and "to nobody yet" is a truer row than an empty one.
 */
const addressed = computed(() => {
    const to = [...fields.value.to, ...fields.value.cc];
    return to.length > 0 ? `to ${to.join(", ")}` : "No recipient yet";
});

const subject = computed(() => fields.value.subject.trim() || props.draft.title || "Draft");
</script>

<template>
    <!-- The same three columns as a collapsed message, so a draft and a mail line up in the one stack
         rather than reading as two different kinds of row. `data-container` for the same reason a
         message carries it: this is the row a `reveal` scrolls to. -->
    <div
        class="mail-draft-row grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 rounded-[calc(var(--radius)-2px)] px-[0.4rem] py-[0.35rem] hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-ring"
        role="button"
        tabindex="0"
        :data-container="draft.id"
        data-slot="mail-draft-row"
        :aria-label="`Edit the draft ${subject}`"
        @click="emit('edit')"
        @keydown.enter.prevent="emit('edit')"
        @keydown.space.prevent="emit('edit')"
    >
        <!-- A pencil where a message has a face: the column is the same width either way, and what
             stands in for the sender of a mail nobody has sent is the fact that it is being written. -->
        <span class="grid size-7 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground">
            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                <path
                    d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                />
            </svg>
        </span>

        <div class="min-w-0">
            <p class="truncate font-semibold">{{ subject }}</p>
            <p class="m-0 truncate text-[0.8125rem] text-muted-foreground">
                {{ addressed }}<template v-if="preview"> · {{ preview }}</template>
            </p>
        </div>

        <!-- The button as well as the row, because the row being clickable is a convention and a
             button is a promise. It is what the conversation was asked for: a draft you can point at
             and open, rather than one the view decides to show you. -->
        <Button variant="outline" size="sm" type="button" @click.stop="emit('edit')">Edit</Button>
    </div>
</template>
