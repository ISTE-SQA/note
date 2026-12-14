<script setup lang="ts">
import { Popover, PopoverAnchor, PopoverContent } from "@note/ui/popover";
import { ScrollArea } from "@note/ui/scroll-area";
import { Textarea } from "@note/ui/textarea";
import { parseAddresses } from "../lib/compose";
import { computed, nextTick, onBeforeUnmount, ref, useTemplateRef } from "vue";

/**
 * A recipients line that finishes the address being typed — To and Cc in the composer.
 *
 * It stays a line of text, comma-separated, because that is what the composer saves and what a person
 * pastes into it; the suggestions only ever replace **the address the caret is in**, so the rest of the
 * line is theirs exactly as they wrote it. Who is offered is the host's to say (`suggest`): the
 * composer asks its own account who it has corresponded with, which is the whole address book mail
 * has (`service/contacts.ts`).
 *
 * The list is a combobox in the shape of the calendar's invitee field: the caret never leaves the box,
 * the arrows move a highlight, Enter or Tab takes it, and `@mousedown.prevent` on a row is what stops
 * a click there blurring the field first.
 *
 * The line is a one-row `textarea` that grows with what it holds (`field-sizing: content`), so a long
 * list of receivers wraps onto as many lines as it needs and every one of them stays in sight; an
 * input scrolled them out of view sideways. A line break is never kept: Enter ends the address being
 * typed with the comma the next one needs, and a pasted list one-per-line is joined with commas.
 */
export interface AddressSuggestion {
    address: string;
    name: string;
    detail?: string;
}

const props = defineProps<{
    modelValue: string;
    suggest: (query: string) => Promise<AddressSuggestion[]>;
    readonly?: boolean;
    placeholder?: string;
    label: string;
}>();

const emit = defineEmits<{
    "update:modelValue": [value: string];
    /** Typed into, or a suggestion taken: the host's cue to save. */
    edit: [];
}>();

const box = useTemplateRef<HTMLElement>("box");
const found = ref<AddressSuggestion[]>([]);
const open = ref(false);
const highlighted = ref(0);

function input(): HTMLTextAreaElement | null {
    return box.value?.querySelector("textarea") ?? null;
}

/** The address the caret is in: where it starts and ends in the line, and what it says so far. */
function segmentAt(value: string, caret: number): { from: number; to: number; text: string } {
    const before = value.slice(0, caret);
    const start = Math.max(before.lastIndexOf(","), before.lastIndexOf(";")) + 1;
    const rest = value.slice(caret).search(/[,;]/);
    const end = rest === -1 ? value.length : caret + rest;
    return { from: start, to: end, text: value.slice(start, end).trim() };
}

/** Somebody already on the line is not offered again. */
const rows = computed(() => {
    const present = new Set(parseAddresses(props.modelValue).map((entry) => entry.toLowerCase()));
    return found.value.filter((entry) => !present.has(entry.address.toLowerCase()));
});

const listOpen = computed(() => open.value && rows.value.length > 0);

let timer: ReturnType<typeof setTimeout> | undefined;
let sequence = 0;

function look(query: string): void {
    clearTimeout(timer);
    if (!query) {
        found.value = [];
        return;
    }
    timer = setTimeout(async () => {
        const mine = ++sequence;
        try {
            const answer = await props.suggest(query);
            // A slower earlier answer must not replace a faster later one.
            if (mine === sequence) {
                found.value = answer;
                highlighted.value = 0;
            }
        } catch {
            if (mine === sequence) {
                found.value = [];
            }
        }
    }, 150);
}

onBeforeUnmount(() => clearTimeout(timer));

/**
 * Read off the element and not the model: `@note/ui`'s `Input` updates its model after this handler
 * has run, so the model here is still the value before the keystroke.
 */
function typed(event: Event): void {
    const element = event.target as HTMLTextAreaElement;
    unbreak(element);
    emit("update:modelValue", element.value);
    emit("edit");
    open.value = true;
    look(segmentAt(element.value, element.selectionStart ?? element.value.length).text);
}

/** A list pasted one address per line becomes one line, comma-separated, with the caret kept after it. */
function unbreak(element: HTMLTextAreaElement): void {
    if (!/[\r\n]/.test(element.value)) {
        return;
    }
    const join = (text: string) => text.replace(/[,;]?\s*[\r\n]+\s*/g, ", ");
    const caret = join(element.value.slice(0, element.selectionStart ?? element.value.length)).length;
    element.value = join(element.value);
    element.setSelectionRange(caret, caret);
}

/** Enter with no list open: the address typed so far is done, so the line gets the comma the next needs. */
function commit(event: KeyboardEvent): void {
    event.preventDefault();
    const element = event.target as HTMLTextAreaElement;
    const value = element.value;
    if (props.readonly || element.selectionStart !== value.length || !/[^\s,;]\s*$/.test(value)) {
        return;
    }
    const next = `${value.trimEnd()}, `;
    emit("update:modelValue", next);
    emit("edit");
    void nextTick(() => element.setSelectionRange(next.length, next.length));
}

async function take(suggestion: AddressSuggestion): Promise<void> {
    const element = input();
    const value = props.modelValue;
    const segment = segmentAt(value, element?.selectionStart ?? value.length);
    const head = value.slice(0, segment.from).trimEnd();
    const tail = value.slice(segment.to).replace(/^[,;]\s*/, "");
    const inserted = `${head ? `${head} ` : ""}${suggestion.address}, `;
    const next = inserted + tail;
    emit("update:modelValue", next);
    emit("edit");
    found.value = [];
    open.value = false;
    await nextTick();
    element?.focus();
    element?.setSelectionRange(inserted.length, inserted.length);
}

function onKey(event: KeyboardEvent): void {
    if (!listOpen.value) {
        if (event.key === "Enter" && !event.isComposing) {
            commit(event);
        }
        return;
    }
    const count = rows.value.length;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        highlighted.value = (highlighted.value + (event.key === "ArrowDown" ? 1 : -1) + count) % count;
        return;
    }
    if (event.key === "Enter" || event.key === "Tab") {
        const suggestion = rows.value[highlighted.value];
        if (suggestion) {
            event.preventDefault();
            event.stopPropagation();
            void take(suggestion);
        }
        return;
    }
    if (event.key === "Escape") {
        // The list, not the view: Escape closing a suggestion must not also close the composer's pane.
        event.stopPropagation();
        open.value = false;
    }
}
</script>

<template>
    <div ref="box" class="min-w-0 flex-1">
        <Popover :open="listOpen" @update:open="(value: boolean) => !value && (open = false)">
            <PopoverAnchor as-child>
                <Textarea
                    :model-value="modelValue"
                    class="min-h-8 w-full min-w-0 resize-none overflow-hidden rounded-md border border-border bg-background px-[0.6rem] py-[5px] leading-5 shadow-none wrap-anywhere focus-visible:ring-0 focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-ring"
                    rows="1"
                    autocomplete="off"
                    autocapitalize="off"
                    spellcheck="false"
                    role="combobox"
                    :aria-expanded="listOpen"
                    :aria-label="label"
                    :placeholder="placeholder"
                    :readonly="readonly"
                    @input="typed"
                    @keydown="onKey"
                    @blur="open = false"
                />
            </PopoverAnchor>
            <PopoverContent
                class="w-(--reka-popover-trigger-width) rounded-lg p-1 shadow-[0_8px_24px_rgb(0_0_0/12%)]"
                align="start"
                data-slot="mail-address-suggestions"
                @open-auto-focus.prevent
                @close-auto-focus.prevent
            >
                <ScrollArea class="[&>[data-slot=scroll-area-viewport]]:max-h-56">
                    <div role="listbox" :aria-label="`Suggestions for ${label}`">
                        <button
                            v-for="(suggestion, index) in rows"
                            :key="suggestion.address"
                            type="button"
                            role="option"
                            class="flex w-full cursor-pointer flex-col rounded-md border-0 bg-transparent px-2 py-1 text-left text-[0.8125rem] leading-tight hover:bg-accent hover:text-accent-foreground"
                            :class="index === highlighted && 'bg-accent text-accent-foreground'"
                            :aria-selected="index === highlighted"
                            data-testid="mail-address-option"
                            @mousedown.prevent
                            @click="take(suggestion)"
                        >
                            <span class="truncate">{{ suggestion.name || suggestion.address }}</span>
                            <span
                                v-if="suggestion.name && suggestion.name !== suggestion.address"
                                class="truncate text-[0.6875rem] text-muted-foreground"
                                >{{ suggestion.address }}</span
                            >
                        </button>
                    </div>
                </ScrollArea>
            </PopoverContent>
        </Popover>
    </div>
</template>
