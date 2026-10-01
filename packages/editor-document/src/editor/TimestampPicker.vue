<script setup lang="ts">
import { anchorAt } from "@note/ui/lib/anchor";
import { Popover, PopoverAnchor, PopoverContent } from "@note/ui/popover";
import type { TimestampFormat } from "@note/editor-model";
import { nextTick, useTemplateRef } from "vue";
import TimestampForm from "./TimestampForm.vue";

/**
 * The timestamp picker at the caret (`timestamp-picker.ts` mounts it): `TimestampForm` in a card.
 */
const props = defineProps<{
    /** Where the caret is, in viewport coordinates — what the card opens under. */
    at: { x: number; y: number; height: number };
    time?: number;
    format?: TimestampFormat;
    query?: string;
    editing?: boolean;
    now?: Date;
}>();

const emit = defineEmits<{ pick: [time: number, format: TimestampFormat]; close: [] }>();

const reference = anchorAt(() => ({ x: props.at.x, y: props.at.y, width: 1, height: props.at.height }));

const form = useTemplateRef<InstanceType<typeof TimestampForm>>("form");

async function ready(): Promise<void> {
    await nextTick();
    // The words first: the date field opens its month on focus, which is right when somebody tabs to
    // it and wrong as the first thing this card does.
    form.value?.focusWords();
}

/**
 * The month and the time list are portalled, so reka reads a press in them as outside this card. A
 * hit inside a dismissable layer is a hit in a nested one — the calendar's `QuickCreate` does the
 * same, for the same two fields.
 */
function insideANestedPopup(event: CustomEvent<{ originalEvent: Event }>): void {
    const nested = event.detail.originalEvent
        .composedPath()
        .some((node) => node instanceof Element && node.matches("[data-dismissable-layer]"));
    if (nested) {
        event.preventDefault();
    }
}
</script>

<template>
    <Popover :open="true" @update:open="(value: boolean) => !value && emit('close')">
        <PopoverAnchor :reference="reference" />
        <PopoverContent
            class="cm-note-timepicker"
            side="bottom"
            align="start"
            :side-offset="6"
            :aria-label="editing ? 'Change the timestamp' : 'Insert a timestamp'"
            @open-auto-focus.prevent="ready"
            @pointer-down-outside="insideANestedPopup"
            @focus-outside="insideANestedPopup"
        >
            <TimestampForm
                ref="form"
                :time="time"
                :format="format"
                :query="query"
                :editing="editing"
                :now="now"
                @pick="(time, format) => emit('pick', time, format)"
                @close="emit('close')"
            />
        </PopoverContent>
    </Popover>
</template>
