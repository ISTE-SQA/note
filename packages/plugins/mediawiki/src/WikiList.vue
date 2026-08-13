<script setup lang="ts">
import WikiInline from "./WikiInline.vue";
import type { ListBlock } from "./wikitext";

/** A list and the lists under it. Split out of `WikiPage` only so it can recurse into itself. */
defineProps<{
    list: ListBlock;
    resolve: (target: string) => string | undefined;
    open: (containerId: string) => void;
}>();
</script>

<template>
    <component :is="list.ordered ? 'ol' : 'ul'" class="wiki-list">
        <li v-for="(item, index) in list.items" :key="index">
            <WikiInline :nodes="item.content" :resolve="resolve" :open="open" />
            <WikiList v-if="item.child" :list="item.child" :resolve="resolve" :open="open" />
        </li>
    </component>
</template>
