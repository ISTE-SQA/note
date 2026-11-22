<script setup lang="ts">
import { Button } from "@note/ui/button";
import type { ContainerPicking } from "./picking.js";
import { X } from "@lucide/vue";
import { ref, watch } from "vue";

/**
 * A settings field whose value is **another container's id** (`x-note-container`).
 *
 * The stored value is a plain id; what a person needs is a name and a way to choose one, so this
 * shows the title and opens the shell's own picker filtered to the wanted type. Written as its own
 * component because every place that renders a generated form — a container's configuration, a
 * plugin's settings, a workflow node's properties — needs exactly this and none of them should own
 * it. Where the picker and the title come from is the caller's business ({@link ContainerPicking}).
 */
const props = defineProps<{
    id: string;
    value: string;
    containerType: string;
    label: string;
    picking: ContainerPicking;
}>();
const emit = defineEmits<{ "update:value": [value: string] }>();

/** The chosen container's title, once it has been looked up. Absent while it loads, and for one
 * since deleted. */
const chosen = ref<string>();

watch(
    () => props.value,
    (id) => {
        // A configured id usually names a container this session has never listed — the setting
        // outlives the sidebar's cache, and the dialog would otherwise show a uuid or nothing.
        chosen.value = undefined;
        if (id) {
            void props.picking
                .title(id)
                .then((title) => {
                    if (props.value === id) {
                        chosen.value = title;
                    }
                })
                // The caller's lookup logs its own failures; the field then says "Not available".
                .catch(() => undefined);
        }
    },
    { immediate: true }
);

async function pick(): Promise<void> {
    // An empty `containerType` means **any type**, and it has to be passed as no filter at all: a
    // list of one empty string is a filter for a type called "", which matches nothing, so the picker
    // opened on an empty list and there was no way to answer it. Every caller can produce the empty
    // string — `x-note-container` with no type named, a workflow port whose only promise is "a
    // container" — so it is fixed here rather than at each of them.
    const types = props.containerType ? [props.containerType] : [];
    const picked = await props.picking.pick({ title: props.label, types });
    if (picked) {
        emit("update:value", picked);
    }
}
</script>

<template>
    <div class="flex items-center gap-2">
        <Button :id="id" type="button" variant="outline" size="sm" data-testid="container-field-pick" @click="pick">
            {{ chosen || (value ? "Not available" : "Choose…") }}
        </Button>
        <!-- Clearing is a real answer: "file invitations nowhere" is the default this returns to. -->
        <Button
            v-if="value"
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Clear"
            data-testid="container-field-clear"
            @click="emit('update:value', '')"
        >
            <X class="size-3.5" />
        </Button>
    </div>
</template>
