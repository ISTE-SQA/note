<script setup lang="ts">
import { cornerButtons } from "@/state/corner";
import { resolveIcon } from "@/components/sidebar/icons";
import { Tooltip, TooltipContent, TooltipTrigger } from "@note/ui/tooltip";
import { computed, toValue } from "vue";

/**
 * The buttons a plugin has put in the bottom right corner (ADR 0052).
 *
 * They stack **upward** from `bottom`, which the shell computes from what the panes have reserved
 * (ADR 0016) — so a composer's Send stays clickable and the column climbs above it as one.
 *
 * They are drawn in the shell's own style rather than to a plugin's specification, and that is the
 * trade this API makes: the corner is the product's, not the bundle's, and a corner of mismatched
 * circles would read as a page that had been decorated by four people. What a plugin chooses is the
 * glyph, the name and what happens.
 */
const props = defineProps<{ bottom: number }>();

/** 44 tall, 12 apart. The same rhythm the shell's own button keeps against what it climbs over. */
const STEP = 56;

const shown = computed(() => cornerButtons.filter((button) => !toValue(button.hidden)));
</script>

<template>
    <Tooltip v-for="(button, index) in shown" :key="`${button.pluginId}:${button.id}`">
        <TooltipTrigger as-child>
            <button
                type="button"
                class="bg-brand text-brand-foreground focus-visible:ring-ring absolute right-4 flex size-11 items-center justify-center rounded-xl shadow-[0_10px_28px_-6px_rgb(0_0_0/0.45),0_4px_10px_-3px_rgb(0_0_0/0.35)] transition-[bottom,transform] duration-200 ease-out hover:scale-105 focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none active:scale-95 motion-reduce:transition-none"
                :style="{ bottom: `${props.bottom + index * STEP}px` }"
                :aria-label="toValue(button.label)"
                :data-testid="`corner-${button.id}`"
                @click="button.onSelect()"
            >
                <component :is="resolveIcon(button.icon)" class="size-5" />
            </button>
        </TooltipTrigger>
        <TooltipContent side="left">{{ toValue(button.label) }}</TooltipContent>
    </Tooltip>
</template>
