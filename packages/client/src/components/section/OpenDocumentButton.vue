<script setup lang="ts">
import { openContainer } from "@/components/search/navigate";

/** The link at the top of a view of part of a document: opens the whole document, `documentId`. */
defineProps<{ documentId: string }>();
</script>

<template>
    <button
        type="button"
        class="px-4 pt-3 text-xs text-muted-foreground hover:text-foreground hover:underline"
        @click="openContainer(documentId, { exact: true })"
    >
        Open the whole document
    </button>
</template>
