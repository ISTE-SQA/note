<script setup lang="ts">
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@note/ui/context-menu";
import { openContainer } from "@/components/search/navigate";
import { ensureFavouritesLoaded, favourites, removeFavourite } from "@/state/favourites";
import { selectedContainerId } from "@/state/containers";
import { StarOff } from "@lucide/vue";
import { onMounted } from "vue";
import { containerIcon } from "./icons";

/**
 * The favourites, above the tree (§6.4).
 *
 * Flat rows rather than {@link ContainerRow}s, and that is the whole design: a favourite is a
 * shortcut to a container, not a second place where it lives. A row with a chevron would be claiming
 * the opposite — that this is where its children are — and would then have to keep an expansion state
 * that disagreed with the same container's row further down the same sidebar.
 *
 * Nothing is drawn at all when there are none. An empty section with a heading is a permanent
 * instruction to use a feature, at the top of the one panel a person looks at all day.
 */
onMounted(ensureFavouritesLoaded);
</script>

<template>
    <div v-if="favourites.length > 0" class="flex flex-col gap-0.5 border-b px-1.5 py-1.5" data-testid="favourites">
        <p class="px-2 pb-0.5 text-xs font-medium text-muted-foreground">Favourites</p>
        <ContextMenu v-for="container in favourites" :key="container.id">
            <ContextMenuTrigger as-child>
                <button
                    type="button"
                    class="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent hover:text-accent-foreground"
                    :class="selectedContainerId === container.id && 'bg-accent text-accent-foreground'"
                    :data-container-id="container.id"
                    @click="openContainer(container.id, { exact: true })"
                >
                    <!-- The container's own icon and tint, resolved the way a tree row resolves
                         them: its override, then this person's per-type one, then the type's. -->
                    <component
                        :is="containerIcon(container)"
                        class="size-4 shrink-0 text-muted-foreground"
                        :style="container.color ? { color: `var(--note-label-${container.color})` } : undefined"
                    />
                    <span class="truncate">{{ container.title }}</span>
                </button>
            </ContextMenuTrigger>
            <ContextMenuContent class="w-56">
                <ContextMenuItem @select="removeFavourite(container.id)">
                    <StarOff class="size-4 text-muted-foreground" />
                    Remove from favourites
                </ContextMenuItem>
            </ContextMenuContent>
        </ContextMenu>
    </div>
</template>
