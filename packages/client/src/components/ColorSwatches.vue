<script setup lang="ts">
import { vTooltip } from "@/state/tooltip";
import { cn } from "@note/ui/lib/utils";
import { labelColors, type LabelColor } from "@note/protocol";
import { Ban } from "@lucide/vue";

/**
 * The label palette, as eight swatches and a way to have none.
 *
 * The value is a **name**, never a hex: the shell holds one token per name per theme, so a colour
 * picked in daylight is still legible at night. That is also why there is no free colour input —
 * there is nothing sensible to store for one.
 */
defineProps<{ color: LabelColor | null }>();
const emit = defineEmits<{ select: [color: LabelColor | null] }>();

/** `amber` → "Amber", for the tooltip and the accessible name. */
function label(color: LabelColor): string {
    return color.charAt(0).toUpperCase() + color.slice(1);
}
</script>

<template>
    <div class="flex flex-wrap items-center gap-1" role="group" aria-label="Colour">
        <button
            v-tooltip="'No colour'"
            type="button"
            :class="
                cn(
                    'flex size-7 items-center justify-center rounded-md text-muted-foreground',
                    'hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent',
                    color === null && 'bg-accent text-accent-foreground'
                )
            "
            aria-label="No colour"
            data-testid="color-none"
            @click="emit('select', null)"
        >
            <Ban class="size-4" />
        </button>

        <button
            v-for="name in labelColors"
            :key="name"
            v-tooltip="label(name)"
            type="button"
            :class="
                cn(
                    'flex size-7 items-center justify-center rounded-md',
                    'hover:bg-accent focus-visible:bg-accent',
                    color === name && 'ring-2 ring-ring ring-offset-1 ring-offset-background'
                )
            "
            :aria-label="label(name)"
            :aria-pressed="color === name"
            data-testid="color-swatch"
            :data-color="name"
            @click="emit('select', name)"
        >
            <span class="size-4 rounded-full" :style="{ backgroundColor: `var(--note-label-${name})` }" />
        </button>
    </div>
</template>
