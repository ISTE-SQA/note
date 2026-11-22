<script setup lang="ts">
/**
 * One category a page or a category is filed under, as a chip: a button that emits `open` with the
 * folder mirroring it when there is one, and a plain label when there is not.
 */
const props = defineProps<{ name: string; containerId?: string }>();
const emit = defineEmits<{ open: [containerId: string] }>();

function open(): void {
    if (props.containerId) {
        emit("open", props.containerId);
    }
}
</script>

<template>
    <button
        v-if="containerId"
        type="button"
        class="cursor-pointer rounded-full border border-border px-[0.55rem] py-[0.15rem] text-xs/[1.65] text-muted-foreground hover:border-foreground/40 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        @click="open"
    >
        {{ name }}
    </button>
    <span
        v-else
        class="rounded-full border border-border px-[0.55rem] py-[0.15rem] text-xs/[1.65] text-muted-foreground"
        >{{ name }}</span
    >
</template>
