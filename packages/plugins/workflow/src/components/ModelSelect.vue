<script setup lang="ts">
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@note/ui/select";
import type { AgentModel } from "@note/protocol";

/**
 * Which model a step asks: the instance's default, or one of the models it offers.
 *
 * Its own component only because `NodeProperties` asks it twice — for the analyze step and for the
 * agent step — and the sentinel below is the kind of detail that is fixed in one copy of two.
 */

defineProps<{ id: string; models: readonly AgentModel[]; model: unknown }>();
const emit = defineEmits<{ pick: [model: string] }>();

/** See the comment on the model select. */
const defaultModel = "__instance_default__";

/** Emits the chosen model as it is stored: the empty string for the instance default. */
function pickModel(value: unknown): void {
    const chosen = String(value ?? "");
    emit("pick", chosen === defaultModel ? "" : chosen);
}
</script>

<template>
    <!--
        `defaultModel` is a sentinel, not a model id. The select refuses an item whose
        value is the empty string — an empty value is how it clears itself — and "whatever
        the instance is configured with" has to be a *choice* rather than the absence of
        one, so it needs a value of its own. Stored as an empty string either way.
    -->
    <Select :model-value="model || defaultModel" @update:model-value="pickModel($event)">
        <SelectTrigger :id="id" class="w-full">
            <SelectValue />
        </SelectTrigger>
        <SelectContent>
            <SelectItem :value="defaultModel">The instance default</SelectItem>
            <SelectItem v-for="option in models" :key="option.id" :value="option.id">
                {{ option.label }}
            </SelectItem>
        </SelectContent>
    </Select>
</template>
