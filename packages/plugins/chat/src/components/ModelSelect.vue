<script setup lang="ts">
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@note/ui/select";
import { agentModels, agentProvider, defaultModel, ensureAgentModelsLoaded } from "../lib/agent-models.js";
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
    <!--
        Sized to its own name, not to the box it sits in: `w-fit` between a floor that keeps a short
        model name from becoming a chip and a ceiling that truncates a long one. Left to a select's
        default it stretched to whatever the composer was wide, which on a maximised pane is most of a
        monitor spent saying one word.

        Transparent, too. A select brings its own fill, and inside the composer's card that made a
        second colour in a box that should read as one surface — the control is drawn by its outline
        and the ground it sits on is the composer's.
    -->
    <Select :model-value="current" @update:model-value="choose(String($event))">
        <SelectTrigger
            size="sm"
            class="h-8 w-fit max-w-44 min-w-28 gap-1.5 bg-transparent text-xs hover:bg-accent/50 dark:bg-transparent dark:hover:bg-accent/50"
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
