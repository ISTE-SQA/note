<script setup lang="ts">
import SearchSnippet from "@/components/search/SearchSnippet.vue";
import { ensureIcons, resolveIcon } from "@/components/sidebar/icons";
import { describeContainerType } from "@/state/search";
import type { SearchHit } from "@note/protocol";
import { computed, onMounted } from "vue";

/**
 * One hit, as the palette and the full view both draw it: icon, title, the path from the root and the
 * matching text. Presentational on purpose — whoever renders it owns the click target, because in the
 * palette that is a listbox option and in the full view it is a link-shaped button.
 */
const props = defineProps<{ hit: SearchHit; showSnippet?: boolean; showDate?: boolean }>();

onMounted(ensureIcons);

// A hit carries the container's own icon, or null to mean "whatever this type uses" — which is what
// the container-type catalogue knows and the search index has no business duplicating.
const icon = computed(() => resolveIcon(props.hit.icon ?? describeContainerType(props.hit.type)?.icon));

/** Root first, the container itself excluded: the path is context, not a repeat of the title. */
const path = computed(() => props.hit.path.map((entry) => entry.title).join(" / "));

const updated = computed(() =>
    new Date(props.hit.updatedAt).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })
);
</script>

<template>
    <div class="flex min-w-0 flex-1 items-start gap-2">
        <component :is="icon" class="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div class="flex min-w-0 flex-1 flex-col">
            <div class="flex min-w-0 items-baseline gap-2">
                <span class="truncate text-sm font-medium">{{ hit.title || "Untitled" }}</span>
                <span v-if="path" class="truncate text-xs text-muted-foreground">{{ path }}</span>
                <span v-if="showDate" class="ml-auto shrink-0 text-xs text-muted-foreground">{{ updated }}</span>
            </div>
            <SearchSnippet
                v-if="showSnippet && hit.snippet"
                :text="hit.snippet"
                class="line-clamp-2 text-xs text-muted-foreground"
            />
        </div>
    </div>
</template>
