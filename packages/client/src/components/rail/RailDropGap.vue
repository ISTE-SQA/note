<script setup lang="ts">
import { isGroupDrag, railDragging } from "@/state/rail";
import { ref } from "vue";

/**
 * The space between two tiles in the rail, as a drop target.
 *
 * It exists only while a tile is in the air, and it is deliberately taller than the gap it sits in:
 * a two-pixel target between two 40-pixel buttons is a target nobody hits, and the tiles either side
 * mean something *else* when dropped on (they make a folder), so missing is not harmless. The line is
 * drawn only under the pointer, which is what tells you the drop will reorder rather than fold.
 */
defineProps<{ afterId: string | null }>();

const emit = defineEmits<{ dropHere: [event: DragEvent]; over: [event: DragEvent] }>();

const armed = ref(false);

function onDragOver(event: DragEvent): void {
    if (!isGroupDrag(event)) {
        return;
    }
    armed.value = true;
    emit("over", event);
}

function onDrop(event: DragEvent): void {
    armed.value = false;
    emit("dropHere", event);
}
</script>

<template>
    <div
        v-if="railDragging"
        class="-my-1 flex h-3 w-9 items-center justify-center"
        data-testid="rail-drop-gap"
        :data-after="afterId ?? 'start'"
        @dragover="onDragOver"
        @dragleave="armed = false"
        @drop="onDrop"
    >
        <span class="h-0.5 w-full rounded-full transition-colors" :class="armed ? 'bg-brand' : 'bg-transparent'" />
    </div>
</template>
