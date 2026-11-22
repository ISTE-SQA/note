<script setup lang="ts">
import { Lock } from "@lucide/vue";

/**
 * What a view of part of a document says when the document above it is not shared with the reader:
 * which of the two they need. `noun` names the part — "section", "code block".
 */
defineProps<{ noun: string }>();
</script>

<template>
    <div class="p-4 text-sm text-muted-foreground">
        <p class="flex items-center gap-2 font-medium text-foreground">
            <Lock class="size-3.5 shrink-0" aria-hidden="true" />
            This is part of a document that is not shared with you
        </p>
        <p class="mt-1">A {{ noun }} has no text of its own. Ask for the document, and this comes with it.</p>
    </div>
</template>
