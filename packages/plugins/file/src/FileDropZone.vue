<script setup lang="ts">
import { Button } from "@note/ui/button";
import { ref, useTemplateRef } from "vue";

/**
 * The empty state of a file container: somewhere to drop a file, or a button that opens the system
 * picker. One container holds one file, so a multi-file drop takes the first and says so — the
 * gesture that makes several containers is dropping onto the sidebar, which the shell handles.
 */
const props = defineProps<{ busy: boolean; progress?: number; failure?: string }>();

const emit = defineEmits<{ pick: [file: File] }>();

const input = useTemplateRef<HTMLInputElement>("input");
const hovering = ref(false);

function choose(): void {
    if (!props.busy) {
        input.value?.click();
    }
}

function onSelected(event: Event): void {
    const target = event.target as HTMLInputElement;
    const file = target.files?.[0];
    if (file) {
        emit("pick", file);
    }
    // Cleared so that picking the same file twice in a row still fires `change`.
    target.value = "";
}

function onDragOver(event: DragEvent): void {
    if (props.busy || !event.dataTransfer?.types.includes("Files")) {
        return;
    }
    // Without preventDefault the browser treats this as a non-target and never fires `drop`.
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    hovering.value = true;
}

function onDrop(event: DragEvent): void {
    event.preventDefault();
    hovering.value = false;
    const file = event.dataTransfer?.files?.[0];
    if (file && !props.busy) {
        emit("pick", file);
    }
}
</script>

<template>
    <div
        class="note-file-drop"
        :data-hovering="hovering"
        :data-busy="busy"
        data-testid="file-dropzone"
        @dragover="onDragOver"
        @dragleave="hovering = false"
        @drop="onDrop"
    >
        <p class="note-file-drop-title">Drop a file here</p>
        <p class="note-file-message">or</p>
        <Button variant="outline" size="sm" type="button" :disabled="busy" data-testid="file-choose" @click="choose">
            Choose a file…
        </Button>
        <!-- Visually hidden rather than `display: none`: a hidden input still opens the picker on
             `click()`, and keeping it in the layout tree keeps it reachable from the button's label. -->
        <input
            ref="input"
            class="note-file-hidden-input"
            type="file"
            aria-label="File to upload"
            data-testid="file-input"
            @change="onSelected"
        />

        <p v-if="busy" class="note-file-message" data-testid="file-upload-progress">
            Uploading… {{ progress === undefined ? "" : `${Math.round(progress * 100)}%` }}
        </p>
        <p v-if="failure" class="note-file-error" data-testid="file-upload-error">{{ failure }}</p>
    </div>
</template>
