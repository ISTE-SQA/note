<script setup lang="ts">
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { loadRoots, roots, rootsPending } from "@/state/containers";
import { onMounted } from "vue";
import ContainerRow from "./ContainerRow.vue";
import { ensureIcons } from "./icons";

/**
 * The hierarchical sidebar (Note.md §6.2): the roots, and nothing else until something is expanded.
 * Every level below the roots is fetched on demand by {@link ContainerRow} — a chat with ten thousand
 * messages must cost nothing until someone opens it.
 */
onMounted(() => {
    ensureIcons();
    void loadRoots();
});
</script>

<template>
    <ScrollArea class="min-h-0 flex-1">
        <div class="p-1" role="tree" aria-label="Containers">
            <template v-if="rootsPending">
                <div v-for="placeholder in 3" :key="placeholder" class="flex h-7 items-center px-2">
                    <Skeleton class="h-3 w-28" />
                </div>
            </template>
            <ContainerRow v-for="root in roots" :key="root.id" :container="root" :depth="0" />
            <p v-if="!rootsPending && roots.length === 0" class="px-3 py-2 text-sm text-muted-foreground">
                No containers yet.
            </p>
        </div>
    </ScrollArea>
</template>
