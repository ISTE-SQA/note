<script setup lang="ts">
import { ChevronRight } from "@lucide/vue";
import { computed } from "vue";

/**
 * One of the stacked sections the sidebar is made of (§6.2): a header you can click to collapse, and
 * a body that either fills the column or holds a height somebody dragged.
 *
 * VS Code's arrangement, deliberately, down to the details people rely on without noticing: the whole
 * header is the toggle, the chevron turns rather than swaps, a collapsed section is still a row you
 * can see and drop on, and the divider between two sections is what resizes them. What this component
 * does *not* own is the divider — that is `PanelResizer`, placed by whoever stacks the sections, so
 * that a divider always sits between exactly two of them and never inside one.
 *
 * The header carries a count rather than a subtitle. A section is a list, and how long the list is is
 * the only thing worth saying about one that is closed.
 */
const props = defineProps<{
    title: string;
    collapsed: boolean;
    /** Shown beside the title. Left off — not zero — when the section has nothing to count yet. */
    count?: number;
    /**
     * A fixed height for the body, in pixels. Omitted by the one section that takes whatever is left,
     * which is the files tree: three sections that all had a height would be three numbers that have
     * to add up to a window nobody has measured.
     */
    height?: number;
    testid?: string;
}>();

const emit = defineEmits<{ "update:collapsed": [boolean] }>();

/**
 * A collapsed section is its header and nothing else, so it must not take a share of the column: the
 * `flex-1` that makes the files tree fill the space would otherwise leave a closed section holding
 * half a sidebar of nothing.
 */
const style = computed(() =>
    props.collapsed || props.height === undefined ? undefined : { height: `${props.height}px` }
);
</script>

<template>
    <section
        class="flex min-h-0 flex-col"
        :class="[collapsed ? 'flex-none' : height === undefined ? 'min-h-0 flex-1' : 'flex-none']"
        :style="style"
        :data-testid="testid"
        :data-collapsed="collapsed || undefined"
    >
        <!--
            The header is a button, not a row with a button in it. It is the whole toggle — a 6px
            chevron in a 24px strip is a target people miss — and being a real button is what makes
            the section reachable by keyboard at all.
        -->
        <button
            type="button"
            class="flex h-6 shrink-0 items-center gap-1 px-1.5 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
            :aria-expanded="!collapsed"
            @click="emit('update:collapsed', !collapsed)"
        >
            <ChevronRight
                class="size-3.5 shrink-0 transition-transform duration-200 ease-out"
                :class="!collapsed && 'rotate-90'"
                aria-hidden="true"
            />
            <span class="truncate uppercase">{{ title }}</span>
            <span v-if="count !== undefined && count > 0" class="ml-1 tabular-nums opacity-60">{{ count }}</span>
            <!-- Whatever the section wants beside its name: the files tree puts nothing here, and it
                 is where a section's own control would go if one ever earns its place. -->
            <span class="ml-auto flex items-center gap-1"><slot name="actions" /></span>
        </button>

        <!--
            `v-show` rather than `v-if`: a collapsed section keeps its scroll position and its expanded
            rows, so opening one comes back to where it was rather than to the top of a tree that has
            to fetch itself again.
        -->
        <div v-show="!collapsed" class="flex min-h-0 flex-1 flex-col">
            <slot />
        </div>
    </section>
</template>
