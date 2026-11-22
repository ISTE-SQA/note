<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Glyph, SPIN_WHEN_BUSY } from "@note/ui/glyph";

/**
 * "Check now" in a header (`ChatView`, `Conversation`): asks the server for new messages, disabled and
 * spinning while `busy`. The click falls through to the button, as it did when each view drew its own.
 */
defineProps<{ busy: boolean }>();
</script>

<template>
    <Button
        :class="[SPIN_WHEN_BUSY, 'size-8 text-muted-foreground']"
        variant="ghost"
        size="icon"
        type="button"
        :disabled="busy"
        :data-busy="busy || undefined"
        aria-label="Check for new messages now"
        data-tip="Check now"
    >
        <Glyph name="refresh" />
    </Button>
</template>
