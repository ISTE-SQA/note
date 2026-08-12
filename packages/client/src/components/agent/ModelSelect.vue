<script setup lang="ts">
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { agentModels, agentProvider, defaultModel, ensureAgentModelsLoaded } from "@/state/agent";
import { computed, onMounted } from "vue";

/**
 * Which model answers (Note.md §8.1 asks for a model selector).
 *
 * The list comes from the server, which asks LiteLLM what this instance's key is scoped to — the
 * shell never holds a list of vendors or a key. A chat remembers its own choice, so a conversation
 * started with a big model stays with it and the next chat starts from the instance default again.
 */
const model = defineModel<string | null>({ required: true });

onMounted(() => void ensureAgentModelsLoaded());

/** The selector shows the default's name when the chat has not chosen one, not an empty box. */
const current = computed(() => model.value ?? defaultModel.value ?? "");

const label = computed(() => agentModels.value.find((entry) => entry.id === current.value)?.label ?? current.value);

function choose(value: string): void {
    model.value = value;
}
</script>

<template>
    <Select :model-value="current" @update:model-value="choose(String($event))">
        <SelectTrigger
            size="sm"
            class="h-7 w-auto max-w-44 gap-1 border-0 bg-transparent px-1.5 text-xs text-muted-foreground shadow-none hover:bg-accent hover:text-foreground focus-visible:ring-0 dark:bg-transparent dark:hover:bg-accent"
            data-testid="agent-model"
        >
            <SelectValue :placeholder="label">{{ label }}</SelectValue>
        </SelectTrigger>
        <SelectContent align="end">
            <SelectItem v-for="entry in agentModels" :key="entry.id" :value="entry.id" class="text-xs">
                {{ entry.label }}
            </SelectItem>
            <!-- Said out loud rather than dressed up: an answer from the mock provider is not an
                 answer from a model, and a screenshot of one should not be mistaken for one. -->
            <p v-if="agentProvider === 'mock'" class="px-2 py-1.5 text-xs text-muted-foreground">
                No model is configured; replies come from the built-in stand-in.
            </p>
        </SelectContent>
    </Select>
</template>
