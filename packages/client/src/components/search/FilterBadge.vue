<script setup lang="ts">
import { Popover, PopoverContent, PopoverTrigger } from "@note/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@note/ui/tooltip";
import { cn } from "@note/ui/lib/utils";
import { ChevronDown, X } from "@lucide/vue";
import { computed } from "vue";

/**
 * One filter, as a pill that opens its own menu — volz-tool's filter bar, which is Google Drive's.
 *
 * The shape is the argument for it. A filter that is *not* set is a small grey pill with the name of
 * the thing it filters, so the whole vocabulary of the search is one glanceable row; a filter that
 * *is* set drops its own name — the values identify it — spells them out, and grows a joined ✕ to
 * take it off again. That means the row is both the control and the summary, which a panel of always
 * open checkboxes and date fields is not: that spends a third of the page saying what the user could
 * have filtered by.
 *
 * The menu body is a slot, because each filter's control is its own problem: a list of types, a date
 * range, a container picked out of the tree.
 */
const props = withDefaults(
    defineProps<{
        label: string;
        /** The selected values, as their display labels. Empty means the filter is off. */
        chips?: string[];
        /** How many to spell out before the rest collapse into a `+N`. */
        maxChips?: number;
        /** Width and padding for the menu body. */
        menuClass?: string;
        testid?: string;
    }>(),
    { chips: () => [], maxChips: 2, menuClass: "w-64 p-0", testid: undefined }
);

const emit = defineEmits<{ clear: [] }>();

/** Optional, so a menu that finishes by itself — picking a container — can close itself. */
const open = defineModel<boolean>("open", { default: false });

const active = computed(() => props.chips.length > 0);
const shown = computed(() => props.chips.slice(0, props.maxChips).join(", "));
const overflow = computed(() => Math.max(0, props.chips.length - props.maxChips));

const pill = computed(() =>
    cn(
        "inline-flex h-7 items-center gap-1 border px-2.5 text-xs font-medium transition-colors",
        "focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none",
        active.value
            ? "border-brand/40 bg-brand/10 text-foreground hover:bg-brand/15"
            : "border-border bg-background text-muted-foreground hover:bg-accent hover:text-accent-foreground"
    )
);

/**
 * **The caret goes where the menu says, not to its first button.** reka focuses the first focusable
 * element on open, and in a menu that leads with something clickable — the Inside picker's path crumbs
 * — that is a button, so typing after opening the pill went nowhere. A menu marks its field with
 * `data-autofocus` and that is what takes the caret; a menu with none keeps reka's default.
 */
function focusMarkedField(event: Event): void {
    const field = (event.target as HTMLElement | null)?.querySelector<HTMLElement>("[data-autofocus]");
    if (field) {
        event.preventDefault();
        field.focus();
    }
}

/** Rounded on both ends until the ✕ joins it, and then only on the left. */
const triggerShape = computed(() => (active.value ? "min-w-0 rounded-l-full border-r-0" : "rounded-full"));
</script>

<template>
    <div class="inline-flex max-w-64 items-center">
        <Popover v-model:open="open">
            <PopoverTrigger as-child>
                <button
                    type="button"
                    :class="cn(pill, triggerShape)"
                    :aria-label="label"
                    :data-testid="testid"
                    :data-active="active || undefined"
                >
                    <!-- An active pill drops its own name: the values say which filter this is. -->
                    <span v-if="!active" class="shrink-0">{{ label }}</span>
                    <span v-else class="min-w-0 flex-1 truncate">{{ shown }}</span>
                    <span
                        v-if="overflow > 0"
                        class="shrink-0 rounded-full bg-brand/15 px-1.5 text-[0.6875rem] leading-4"
                    >
                        +{{ overflow }}
                    </span>
                    <ChevronDown class="size-3 shrink-0 opacity-60" />
                </button>
            </PopoverTrigger>
            <PopoverContent align="start" :class="menuClass" @open-auto-focus="focusMarkedField">
                <slot />
            </PopoverContent>
        </Popover>

        <Tooltip v-if="active">
            <TooltipTrigger as-child>
                <button
                    type="button"
                    :class="cn(pill, 'shrink-0 rounded-r-full px-1.5')"
                    :aria-label="`Clear the ${label.toLowerCase()} filter`"
                    :data-testid="testid ? `${testid}-clear` : undefined"
                    @click="emit('clear')"
                >
                    <X class="size-3" />
                </button>
            </TooltipTrigger>
            <TooltipContent>Clear</TooltipContent>
        </Tooltip>
    </div>
</template>
