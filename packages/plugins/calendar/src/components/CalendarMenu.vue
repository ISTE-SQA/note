<script setup lang="ts">
import { dismissible, keepOnScreen, type Anchor } from "../lib/interaction";
import { nextTick, onMounted, ref } from "vue";

/**
 * The context menu, for every surface the calendar has.
 *
 * One component and one list of items rather than a menu per view, because a right-click that offers
 * different things on the same event depending on whether you found it in the month or in the week
 * is a menu nobody can learn. The items are decided by `CalendarView`, which is the only place that
 * knows what may be done to a container and whether this person may do it.
 *
 * Drawn `fixed` at the pointer: the grids scroll, and a menu positioned inside a scroller is clipped
 * by it — the bottom of the list, "Delete" included, is simply not there.
 */
export interface MenuItem {
    id: string;
    label: string;
    /** Drawn in the destructive colour and separated from what comes before it. */
    danger?: boolean;
    disabled?: boolean;
}

const props = defineProps<{ items: MenuItem[]; at: Anchor }>();

const emit = defineEmits<{ pick: [id: string]; close: [] }>();

const menu = dismissible(() => emit("close"));

const position = ref<{ left: number; top: number }>({ left: props.at.x, top: props.at.y });

onMounted(async () => {
    await nextTick();
    if (menu.value) {
        position.value = keepOnScreen(menu.value, props.at);
        menu.value.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    }
});
</script>

<template>
    <div
        ref="menu"
        class="fixed z-40 rounded-lg border border-border bg-popover text-popover-foreground shadow-[0_8px_24px_rgb(0_0_0/12%)] flex min-w-40 flex-col p-1"
        :style="{ left: `${position.left}px`, top: `${position.top}px` }"
        role="menu"
    >
        <template v-for="item in props.items" :key="item.id">
            <div v-if="item.danger" class="my-1 h-px bg-border"></div>
            <button
                class="cursor-pointer rounded-[calc(var(--radius)/2)] border-0 bg-none px-[0.45rem] py-[0.3rem] text-left font-[inherit] text-[0.8125rem] text-inherit not-disabled:hover:bg-accent not-disabled:hover:text-accent-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:cursor-default disabled:opacity-40 data-[danger]:text-destructive"
                :data-danger="item.danger ? '' : undefined"
                type="button"
                role="menuitem"
                :disabled="item.disabled"
                @click="emit('pick', item.id)"
            >
                {{ item.label }}
            </button>
        </template>
    </div>
</template>
