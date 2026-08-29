<script setup lang="ts">
import { Popover, PopoverAnchor, PopoverContent } from "@note/ui/popover";
import { Separator } from "@note/ui/separator";
import { anchorAt } from "@note/ui/lib/anchor";
import { type Anchor } from "../lib/interaction";
import { nextTick } from "vue";

/**
 * The context menu, for every surface the calendar has.
 *
 * One component and one list of items rather than a menu per view, because a right-click that offers
 * different things on the same event depending on whether you found it in the month or in the week
 * is a menu nobody can learn. The items are decided by `CalendarView`, which is the only place that
 * knows what may be done to a container and whether this person may do it.
 *
 * **Anchored at the pointer through a virtual reference** (`anchorAt`), which is why this is a
 * `Popover` and not a `DropdownMenu`: reka exposes an anchor for the first and not for the second, and
 * a menu that opens where the pointer is has no trigger element to hang off. What that buys over the
 * `fixed` box this used to be is floating-ui's flip — a menu opened on the last row of the month runs
 * out of room downwards, and "Delete" is at the bottom of the list, so it was exactly the useful items
 * that fell off the fold. `keepOnScreen` pushed the box back up the screen; flip puts it above the
 * pointer, which is where a menu belongs when there is no room below.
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

const reference = anchorAt(() => ({ x: props.at.x, y: props.at.y }));

/**
 * Onto the first thing that can be pressed, rather than onto the menu itself.
 *
 * reka focuses the content on open, which is right for a panel and wrong for a list of commands: the
 * point of a menu appearing under the pointer is that the next key does something.
 *
 * The menu comes from the event, not from a template ref: `PopoverContent` renders through a portal,
 * so a `ref` on it yields a component whose `$el` is the portal anchor rather than an element.
 * `openAutoFocus` is dispatched on the content node.
 */
async function focusFirst(event: Event): Promise<void> {
    const menu = event.target;
    await nextTick();
    if (menu instanceof HTMLElement) {
        menu.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    }
}
</script>

<template>
    <Popover :open="true" @update:open="(value: boolean) => !value && emit('close')">
        <PopoverAnchor :reference="reference" />
        <PopoverContent
            class="w-auto min-w-40 rounded-lg p-1 shadow-[0_8px_24px_rgb(0_0_0/12%)]"
            side="bottom"
            align="start"
            :side-offset="0"
            @open-auto-focus.prevent="focusFirst($event)"
        >
            <!-- The role goes on a wrapper, not on the content: reka's `PopoverContent` sets
                 `role="dialog"` on its own element and an attribute passed through loses to it, so
                 `role="menu"` up there was silently dropped and left the `menuitem` children inside a
                 dialog. -->
            <div class="flex flex-col" role="menu">
                <template v-for="item in props.items" :key="item.id">
                    <!-- `@note/ui`'s `Separator`, and **not decorative**: the wrapper defaults to
                         `decorative`, which renders `role="none"` — exactly what the `<div>` this
                         replaces already was. Inside a `role="menu"` the line is a real divider, so it
                         says `role="separator"` and a screen reader announces where the destructive
                         item begins. -->
                    <Separator v-if="item.danger" :decorative="false" class="my-1" />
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
        </PopoverContent>
    </Popover>
</template>
