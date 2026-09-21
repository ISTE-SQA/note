<script setup lang="ts">
import { Checkbox } from "@note/ui/checkbox";
import { ScrollArea } from "@note/ui/scroll-area";
import type { ChildOption, ContainerPicking } from "./picking.js";
import { computed, ref, watch } from "vue";

/**
 * A checklist of the configured container's own children (`x-note-children`, ADR 0155).
 *
 * The stored value is the list of **unticked** ones — see `CHILDREN_ANNOTATION` for why — so ticking a
 * row removes it from `value` and unticking adds it. A value stored for a child that no longer exists
 * is kept: it is harmless, and dropping it would un-hide a folder the moment the server renamed it back.
 */
const props = defineProps<{
    id: string;
    /** The excluded values. */
    value: string[];
    containerType: string;
    valueKey: string;
    picking: ContainerPicking | undefined;
}>();
const emit = defineEmits<{ "update:value": [value: string[]] }>();

const options = ref<ChildOption[]>();
const failed = ref(false);

watch(
    () => [props.containerType, props.valueKey, props.picking] as const,
    ([type, key, picking]) => {
        options.value = undefined;
        failed.value = false;
        if (!picking?.children) {
            return;
        }
        picking
            .children(type, key)
            .then((found) => {
                options.value = [...found].sort((left, right) => left.label.localeCompare(right.label));
            })
            .catch(() => {
                failed.value = true;
            });
    },
    { immediate: true }
);

const excluded = computed(() => new Set(props.value));

function toggle(option: ChildOption, shown: boolean): void {
    const next = new Set(props.value);
    if (shown) {
        next.delete(option.value);
    } else {
        next.add(option.value);
    }
    emit("update:value", [...next]);
}
</script>

<template>
    <p v-if="!picking?.children" class="text-muted-foreground text-xs">
        Available once this has been created and its contents have arrived.
    </p>
    <p v-else-if="failed" class="text-destructive text-xs">Could not list them.</p>
    <p v-else-if="!options" class="text-muted-foreground text-xs">Loading…</p>
    <p v-else-if="options.length === 0" class="text-muted-foreground text-xs">Nothing here yet.</p>
    <!--
        Bounded, because an Outlook account has dozens of these and the dialog is already a scroller.

        A `ScrollArea` and not an `overflow-y-auto` box: this is a list of a mailbox's folders drawn
        inside our own chrome, and the platform's bar down the side of it was the one scrollbar in the
        account's settings that was the browser's rather than the product's.

        **The bound goes on the viewport.** A `max-h-` on the root is the failure `base.css` describes
        beside `.scroll-area-bounded` — the viewport is `height: 100%` against a box that shrink-wraps,
        so it takes its content's height and the list simply does not scroll. 13rem for the 14rem the
        `max-h-56` was, the difference being the padding that now sits outside the scroller: the border
        keeps its edge and the rows move inside it, rather than the edge scrolling with them.
    -->
    <div v-else class="rounded-md border px-3 py-2" data-testid="children-field">
        <ScrollArea class="scroll-area-bounded [--scroll-area-bound:13rem]">
            <div :id="id" role="group" class="flex flex-col gap-1.5">
                <label
                    v-for="option in options"
                    :key="option.value"
                    class="flex cursor-pointer items-center gap-2 text-sm"
                    :data-value="option.value"
                >
                    <Checkbox
                        :model-value="!excluded.has(option.value)"
                        @update:model-value="toggle(option, $event === true)"
                    />
                    <span class="min-w-0 truncate">{{ option.label }}</span>
                </label>
            </div>
        </ScrollArea>
    </div>
</template>
