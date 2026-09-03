<script setup lang="ts">
import { Input } from "@note/ui/input";
import { Search, X } from "@lucide/vue";
import { ref } from "vue";

/**
 * The search field that sits above a listing and does not scroll away.
 *
 * Its own component because four things draw a listing — a directory, a structural container the
 * platform lists itself, a mailbox, a shelf — and they hold their rows in four different shapes. What
 * they share is the box at the top and what it means, so that is what is shared. The alternative was
 * four search fields drifting apart on placeholder wording, clear-button behaviour and whether the
 * count is shown.
 *
 * **Nothing here changes size.** The field is the width it is given and the count sits under it on a
 * line that is always there, because both of the alternatives move something a person is using: a
 * count beside the field takes its width out of the field, and a line that appears when an answer
 * arrives pushes the rows down a moment after they were drawn.
 *
 * That line is `showCount`, and {@link ContainerList} turns it off: in a pane the field is one item
 * in a top bar of a fixed height, shoulder to shoulder with the sort control and with the chat rail's
 * bar in the next pane, and a second line stacked under it made that bar sixteen pixels taller than
 * every other bar in the product. The count is still drawn — above the rows instead of under the
 * field, which is the other place it never moves anything. A caller that puts this field somewhere of
 * its own (a wiki category's heading) keeps the line, because there it is the only place there is.
 *
 * **It reports rather than filters.** Narrowing a listing is a question for whatever is paging it —
 * which for every caller here means the server, because the rows in hand are one page of a level and
 * a filter applied to them would quietly search only as far as somebody had scrolled.
 */
const model = defineModel<string>({ required: true });

const props = withDefaults(
    defineProps<{
        placeholder?: string;
        /** Shown beside the field once a search has an answer: how many rows matched. */
        matches?: number | undefined;
        /** A page is in flight. The count is held back rather than shown wrong. */
        busy?: boolean;
        /** Whether to reserve the line under the field for the count. See the note above. */
        showCount?: boolean;
    }>(),
    { placeholder: "Search this list", matches: undefined, busy: false, showCount: true }
);

const field = ref<HTMLInputElement | undefined>(undefined);

function clear(): void {
    model.value = "";
    // The caret goes back where somebody was typing: clearing is nearly always "that was the wrong
    // word", not "I am finished searching".
    field.value?.focus();
}

/**
 * `Escape` clears before it does anything else.
 *
 * In a pane that is the whole story. In an embed the same key would otherwise reach the document
 * around it and close something the reader was not looking at, so it is stopped here whenever there
 * is something to clear — and left alone when the field is already empty, which is when Escape
 * plausibly means the thing outside.
 */
function onKeydown(event: KeyboardEvent): void {
    if (event.key === "Escape" && model.value !== "") {
        event.preventDefault();
        event.stopPropagation();
        clear();
    }
}
</script>

<template>
    <div class="flex flex-col gap-1" data-slot="list-search">
        <div class="relative">
            <Search
                class="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
            />
            <!--
                `ref` on the bare element rather than on `Input`: a ref on a shadcn component names the
                component, whose instance has no `focus`, and the clear button would silently stop
                putting the caret back.
            -->
            <Input
                ref="field"
                v-model="model"
                type="search"
                class="h-8 pl-8 pr-8"
                :placeholder="props.placeholder"
                :aria-label="props.placeholder"
                data-slot="list-search-input"
                @keydown="onKeydown"
            />
            <button
                v-if="model !== ''"
                type="button"
                class="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
                aria-label="Clear the search"
                data-slot="list-search-clear"
                @click="clear"
            >
                <X class="size-3.5" />
            </button>
        </div>

        <!--
            Under the field, and **always drawn**, empty or not.
            
            Beside it, the count was a flex sibling: it appeared when an answer arrived and took its
            width out of the field, so the box somebody was typing in narrowed under the caret and
            widened again when they cleared it. Under it, the only thing that could move is the list
            below — so the line is reserved rather than conditional, and what changes is the words in
            it. `h-4` is the line box the text will occupy.

            The words are still held back while a page is in flight, because a count that is right for
            the rows in hand and wrong for the search is worse than no count: it reads as the answer.
        -->
        <p
            v-if="props.showCount"
            class="h-4 px-0.5 text-xs/[1rem] tabular-nums text-muted-foreground"
            aria-live="polite"
            data-slot="list-search-count"
        >
            <template v-if="model !== '' && props.matches !== undefined && !props.busy">
                {{ props.matches }} {{ props.matches === 1 ? "match" : "matches" }}
            </template>
        </p>
    </div>
</template>

<style scoped>
/*
 * The browser draws its own clear button inside `type="search"`, so the field had two: WebKit's and
 * the one above, side by side, both doing the same thing. Ours stays because it is the only one that
 * puts the caret back in the field afterwards, and because the native control is invisible until
 * there is text and unstyleable when it appears.
 *
 * `type` stays `search` for what it is worth to assistive technology, and this is the one rule that
 * costs.
 */
input[type="search"]::-webkit-search-cancel-button,
input[type="search"]::-webkit-search-decoration {
    appearance: none;
}
</style>
