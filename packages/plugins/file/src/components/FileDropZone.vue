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

/** Crossing onto the button inside is a `dragleave` too; only leaving the zone ends the highlight. */
function onDragLeave(event: DragEvent): void {
    if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) {
        hovering.value = false;
    }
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
        class="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border px-6 py-10 text-center select-none data-[busy=true]:opacity-70 data-[hovering=true]:border-solid data-[hovering=true]:border-brand"
        :data-hovering="hovering"
        :data-busy="busy"
        data-testid="file-dropzone"
        @dragover="onDragOver"
        @dragleave="onDragLeave"
        @drop="onDrop"
    >
        <p class="font-semibold">Drop a file here</p>
        <p class="text-[0.875rem] text-muted-foreground">or</p>
        <Button variant="outline" size="sm" type="button" :disabled="busy" data-testid="file-choose" @click="choose">
            Choose a file…
        </Button>
        <!-- Visually hidden rather than `display: none`: a hidden input still opens the picker on
             `click()`, and keeping it in the layout tree keeps it reachable from the button's label. -->
        <input
            ref="input"
            class="absolute size-px overflow-hidden p-0 whitespace-nowrap [clip-path:inset(50%)]"
            type="file"
            aria-label="File to upload"
            data-testid="file-input"
            @change="onSelected"
        />

        <p v-if="busy" class="text-[0.875rem] text-muted-foreground" data-testid="file-upload-progress">
            Uploading… {{ progress === undefined ? "" : `${Math.round(progress * 100)}%` }}
        </p>
        <p v-if="failure" class="text-[0.875rem] text-destructive" data-testid="file-upload-error">{{ failure }}</p>
    </div>
</template>
