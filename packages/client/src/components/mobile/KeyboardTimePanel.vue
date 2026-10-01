<script setup lang="ts">
import { TimestampForm } from "@note/editor-document/timestamp-form";
import type { TimestampFormat } from "@note/editor-document/keyboard";
import { ScrollArea } from "@note/ui/scroll-area";

/**
 * A timestamp from the keyboard's place (`MobileKeyboardBar.vue`): the same form the card at the caret
 * shows on a desktop (`TimestampForm`), in the panel instead of over the text. Insert writes it at the
 * caret and gives the editor its keyboard back, which is what puts the panel away. There is no Cancel:
 * the handle closes the panel, as it does every other.
 */

const emit = defineEmits<{ pick: [time: number, format: TimestampFormat] }>();
</script>

<template>
    <ScrollArea class="min-h-0 flex-1" data-testid="keyboard-time-panel">
        <div class="px-3 pt-3">
            <TimestampForm :cancellable="false" @pick="(time, format) => emit('pick', time, format)" />
        </div>
    </ScrollArea>
</template>
