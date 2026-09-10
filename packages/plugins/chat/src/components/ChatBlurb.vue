<script setup lang="ts">
import { Sparkles } from "@lucide/vue";

/**
 * What the agent says about itself before anybody has said anything to it.
 *
 * Shared by the draft and by a conversation with no messages yet, which are two states of the same
 * screen: one has a container behind it and the other does not, and nothing about that is the
 * reader's business.
 */
</script>

<template>
    <div class="flex select-none flex-col items-center gap-2 text-center">
        <div class="flex size-11 items-center justify-center rounded-xl bg-brand/10 text-brand">
            <Sparkles class="size-5" />
        </div>
        <h2 class="text-lg font-medium">What can I help with?</h2>
        <p class="max-w-md text-sm text-muted-foreground">
            Ask about anything in your containers. The agent can search them, read them, and write new ones — as you,
            with your permissions.
        </p>
    </div>
</template>
