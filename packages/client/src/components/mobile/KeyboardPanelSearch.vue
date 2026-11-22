<script setup lang="ts">
import { Search } from "@lucide/vue";

/**
 * The search field at the top of a keyboard panel, bound to the panel's query. `label` is both its
 * placeholder and its accessible name; `testid` goes on the input, which is what a test types into.
 */
defineProps<{ label: string; testid: string }>();

const query = defineModel<string>({ required: true });
</script>

<template>
    <label class="flex h-11 shrink-0 items-center gap-2 border-b px-3">
        <Search class="size-4 shrink-0 opacity-50" aria-hidden="true" />
        <input
            v-model="query"
            type="search"
            enterkeyhint="search"
            class="min-w-0 flex-1 bg-transparent text-sm outline-hidden placeholder:text-muted-foreground"
            :placeholder="label"
            :aria-label="label"
            :data-testid="testid"
        />
    </label>
</template>
