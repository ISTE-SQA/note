<script setup lang="ts">
import { RelativeTime } from "@note/ui/time";
import SearchSnippet from "@/components/search/SearchSnippet.vue";
import { ensureIcons, resolveIcon } from "@/components/sidebar/icons";
import { describeContainerType } from "@/state/search";
import { computed, onMounted } from "vue";

/**
 * One hit, as the palette and the full view both draw it: icon, title, the path from the root and the
 * matching text. Presentational on purpose — whoever renders it owns the click target, because in the
 * palette that is a listbox option and in the full view it is a link-shaped button.
 */
const props = defineProps<{
    /**
     * Structural rather than `SearchHit`, so that the container panel's rows and the palette's are the
     * same row (ADR 0059). A `SearchHit` from the index satisfies it; so does a
     * {@link import("@note/plugin-api").ContainerSearchHit}, whose `path` and `snippet` are optional
     * because a hit *inside* the container being searched is not anywhere else and may have nothing
     * to quote.
     */
    hit: {
        type: string;
        title: string;
        icon?: string | null;
        path?: { id: string; title: string; type: string }[];
        snippet?: string;
        updatedAt?: string;
    };
    showSnippet?: boolean;
    showDate?: boolean;
    /**
     * Put the path on its own line instead of beside the title.
     *
     * For a narrow column. Side by side, two `truncate`d spans share whatever width there is, and in a
     * 340px panel that is how a row ends up reading "T… — Home / Projects / The container model": the
     * path, which is context, eats the title, which is the answer.
     */
    stacked?: boolean;
    /**
     * Drop the leading path entries up to and including this container.
     *
     * The container search panel is scoped to one subtree, so every hit in it repeats that subtree's
     * path — "Home / Projects" on all ten rows, in the one place the reader already knows it. What is
     * worth showing is the part *below* the thing being searched.
     */
    relativeTo?: string;
}>();

onMounted(ensureIcons);

// A hit carries the container's own icon, or null to mean "whatever this type uses" — which is what
// the container-type catalogue knows and the search index has no business duplicating.
const icon = computed(() => resolveIcon(props.hit.icon ?? describeContainerType(props.hit.type)?.icon));

/** Root first, the container itself excluded: the path is context, not a repeat of the title. */
const path = computed(() => {
    const entries = props.hit.path ?? [];
    // `findIndex`, not a fixed depth: a hit reached through a link, or one whose ancestry the ACL
    // trimmed, does not have the scope where the caller would have counted it to be.
    const from = props.relativeTo ? entries.findIndex((entry) => entry.id === props.relativeTo) + 1 : 0;
    return entries
        .slice(from)
        .map((entry) => entry.title)
        .join(" / ");
});
</script>

<template>
    <div class="flex min-w-0 flex-1 items-start gap-2">
        <component :is="icon" class="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div class="flex min-w-0 flex-1 flex-col">
            <div class="flex min-w-0 items-baseline gap-2" :class="stacked ? 'flex-wrap' : ''">
                <span class="truncate text-sm font-medium">{{ hit.title || "Untitled" }}</span>
                <span v-if="path && !stacked" class="truncate text-xs text-muted-foreground">{{ path }}</span>
                <RelativeTime
                    v-if="showDate && hit.updatedAt"
                    :value="hit.updatedAt!"
                    class="ml-auto shrink-0 text-xs text-muted-foreground"
                />
            </div>
            <span v-if="path && stacked" class="truncate text-xs text-muted-foreground">{{ path }}</span>
            <SearchSnippet
                v-if="showSnippet && hit.snippet"
                :text="hit.snippet"
                class="line-clamp-2 text-xs text-muted-foreground"
            />
        </div>
    </div>
</template>
