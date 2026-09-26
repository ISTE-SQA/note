<script setup lang="ts">
import { PopoverContent } from "@note/ui/components/ui/popover";
import { paneBoundary } from "@note/ui/lib/boundary";
import { injectConfigProviderContext, type PopoverContentProps } from "reka-ui";
import { computed } from "vue";

/**
 * The CLI's `PopoverContent`, kept inside the pane rather than the window unless the caller names a
 * boundary of its own. Everything else — side, align, listeners, class — goes straight through.
 */
defineOptions({ inheritAttrs: false });

const props = defineProps<{ collisionBoundary?: PopoverContentProps["collisionBoundary"] }>();

/** Where the platform portals this plugin's popups (ADR 0004), which is inside the pane's root. */
const config = injectConfigProviderContext(null);
const boundary = computed(() => props.collisionBoundary ?? paneBoundary(config?.teleportTo?.value));
</script>

<template>
    <PopoverContent v-bind="$attrs" :collision-boundary="boundary">
        <slot />
    </PopoverContent>
</template>
