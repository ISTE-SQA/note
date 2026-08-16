<script setup lang="ts">
import { formatCitation, readSource, sourceUrl } from "./model";
import type { ContainerContext } from "@note/plugin-api";
import { computed } from "vue";

/**
 * "the `embed` mode renders a compact citation" (§7.10), and that is all it renders.
 *
 * One line, the way it would appear in a bibliography, with the DOI as the only control — because
 * what a citation in the middle of a paragraph is for is being read and followed, and a form there
 * would be a form in the middle of somebody's sentence.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const source = computed(() => readSource(props.ctx.container.value.config, props.ctx.container.value.title));
const citation = computed(() => formatCitation(source.value, props.ctx.container.value.title));
const url = computed(() => sourceUrl(source.value));
</script>

<template>
    <div class="flex flex-col gap-0.5 text-foreground">
        <p class="text-sm/[1.5]">{{ citation }}</p>
        <a
            v-if="url"
            class="text-[0.75rem] text-primary [overflow-wrap:anywhere]"
            :href="url"
            target="_blank"
            rel="noreferrer noopener"
            >{{ url }}</a
        >
    </div>
</template>
