<script setup lang="ts">
import { formatCitation, readSource, sourceUrl, toBibtex } from "./model";
import type { ContainerContext } from "@note/plugin-api";
import { computed } from "vue";

/** A source, printed (§5): the citation, the abstract, and the entry itself for whoever needs it. */
const props = defineProps<{ ctx: ContainerContext }>();

const title = computed(() => props.ctx.container.value.title);
const source = computed(() => readSource(props.ctx.container.value.config, title.value));
</script>

<template>
    <article class="literature-export">
        <h1>{{ title || "Untitled source" }}</h1>
        <p>{{ formatCitation(source, title) }}</p>
        <p v-if="sourceUrl(source)">{{ sourceUrl(source) }}</p>
        <p v-if="source.fields.abstract" class="literature-export-abstract">{{ source.fields.abstract }}</p>
        <pre>{{ toBibtex(source, title) }}</pre>
    </article>
</template>
