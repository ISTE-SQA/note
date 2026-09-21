<script setup lang="ts">
import { resolveIcon } from "@/components/sidebar/icons";
import { hasUnsavedLayout } from "@/state/layout";
import type { ViewGroup } from "@note/protocol";
import { cn } from "@note/ui/lib/utils";
import { Plus } from "@lucide/vue";
import { computed } from "vue";

/**
 * A workspace as the phone draws it: the rail's tile (`ViewGroupButton`), larger, in the same colours.
 *
 * Tinted in the workspace's own colour when it is current, brand blue when it is current and has none,
 * the neutral accent when it is merely open, and plain when it is a saved layout nobody has open. The
 * unsaved dot sits in the same corner. Without a group it is the `+` page's stand-in: a muted tile with
 * a plus, drawn as solid as the others.
 */
const props = defineProps<{
    group?: ViewGroup;
    current?: boolean;
    size?: "xs" | "sm" | "md" | "lg";
}>();

const displayName = computed(() => props.group?.name.trim() || "Untitled");
const icon = computed(() => (props.group?.icon ? resolveIcon(props.group.icon) : undefined));
const initial = computed(() => [...displayName.value][0]?.toUpperCase() ?? "?");
const tint = computed(() => (props.group?.color ? { color: `var(--note-label-${props.group.color})` } : undefined));
const currentStyle = computed(() =>
    props.current && props.group?.color ? { "--tile-color": `var(--note-label-${props.group.color})` } : undefined
);
const unsaved = computed(() => (props.group ? hasUnsavedLayout(props.group.id) : false));

const box = computed(
    () =>
        ({
            xs: "size-6 rounded-md text-[0.6875rem] [&_svg]:size-3.5",
            sm: "size-7 rounded-lg text-xs [&_svg]:size-4",
            md: "size-10 rounded-lg text-sm [&_svg]:size-5",
            lg: "size-11 rounded-xl text-base [&_svg]:size-5"
        })[props.size ?? "md"]
);
</script>

<template>
    <span
        :class="
            cn(
                'relative flex shrink-0 items-center justify-center font-semibold',
                box,
                !group
                    ? 'bg-muted text-muted-foreground'
                    : current && group.color
                      ? 'bg-[color-mix(in_oklab,var(--tile-color)_20%,transparent)] text-(--tile-color) dark:bg-[color-mix(in_oklab,var(--tile-color)_30%,transparent)]'
                      : current
                        ? 'bg-brand/20 text-brand dark:bg-brand/30'
                        : group.open
                          ? 'bg-accent text-accent-foreground'
                          : 'bg-muted/60 text-foreground/70'
            )
        "
        :style="currentStyle"
        aria-hidden="true"
    >
        <slot>
            <template v-if="group">
                <component :is="icon" v-if="icon" :style="tint" />
                <span v-else :style="tint">{{ initial }}</span>
            </template>
            <Plus v-else />
        </slot>
        <span
            v-if="unsaved"
            class="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-muted-foreground"
            data-testid="mobile-unsaved-dot"
        />
    </span>
</template>
