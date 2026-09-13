<script setup lang="ts">
import { Checkbox } from "@note/ui/checkbox";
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
    <!-- Bounded, because an Outlook account has dozens of these and the dialog is already a scroller. -->
    <div
        v-else
        :id="id"
        role="group"
        class="flex max-h-56 flex-col gap-1.5 overflow-y-auto rounded-md border px-3 py-2"
        data-testid="children-field"
    >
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
</template>
