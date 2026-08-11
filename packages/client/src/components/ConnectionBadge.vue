<script setup lang="ts">
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { connection } from "@/lib/connection";
import { computed } from "vue";

/**
 * Live indicator for the multiplexed socket. It exists this early because "is my editing actually
 * reaching anyone" is the first question a collaborative editor has to answer honestly, and the
 * answer must not be a silent failure.
 */
const state = connection.state;

const label = computed(() => {
    switch (state.value) {
        case "open":
            return "Connected";
        case "connecting":
            return "Connecting…";
        case "reconnecting":
            return "Reconnecting…";
        case "closed":
            return "Offline";
        default:
            return "Idle";
    }
});

const dotClass = computed(() => {
    switch (state.value) {
        case "open":
            return "bg-emerald-500";
        case "connecting":
        case "reconnecting":
            return "bg-amber-500 animate-pulse";
        default:
            return "bg-muted-foreground/50";
    }
});
</script>

<template>
    <Tooltip>
        <TooltipTrigger as-child>
            <span class="flex items-center gap-1.5" :aria-label="label">
                <span class="size-2 rounded-full" :class="dotClass" />
            </span>
        </TooltipTrigger>
        <TooltipContent>{{ label }}</TooltipContent>
    </Tooltip>
</template>
