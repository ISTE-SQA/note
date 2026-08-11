<script setup lang="ts">
import { Clock } from "@lucide/vue";

/**
 * A label for a control that does not exist yet.
 *
 * The settings dialog's shape is specified in full (§6.4) but most of what it will eventually hold
 * belongs to later milestones. Showing those as disabled switches would be a lie a user cannot see
 * through — they would look broken rather than unbuilt — so anything not implemented says so, and
 * says which milestone it is waiting for.
 */
defineProps<{ milestone: number }>();
</script>

<template>
    <p class="flex items-start gap-2 rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground">
        <Clock class="mt-0.5 size-3.5 shrink-0" />
        <span><slot /> — arrives with Milestone {{ milestone }}.</span>
    </p>
</template>
