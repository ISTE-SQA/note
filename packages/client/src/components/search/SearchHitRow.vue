<script setup lang="ts">
import { MarkedText } from "@note/ui/snippet";
import { markWords, queryWords } from "@note/ui/lib/snippet";
import { RelativeTime } from "@note/ui/time";
import SearchSnippet from "@/components/search/SearchSnippet.vue";
import { hitLocation } from "@/components/search/location";
import { pageOfHit } from "@/components/search/rows";
import { ensureIcons, resolveIcon } from "@/components/sidebar/icons";
import { describeContainerType } from "@/state/search";
import { computed, onMounted } from "vue";

/**
 * One hit, as all three result lists draw it when the type has nothing better (ADR 0059).
 *
 * **Two lines, and the first one is optional** (ADR 0059). The top line is *where this is* — the
 * container's own name, then the path to it, muted and trimmed — and the bottom line is *what
 * matched*. The top line is computed relative to whatever is being searched, so it says less the more
 * the reader can already see, and when there is nothing left to say it is not drawn: a find-in-view
 * hit in an open document is a snippet and nothing else, because the document's name is in the tab
 * strip and the path to it is the panel it is sitting in.
 *
 * Presentational on purpose — whoever renders it owns the click target, because in the palette that
 * is a listbox option and in the full view it is a link-shaped button.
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
        containerId: string;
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
     * The container being searched, where there is one.
     *
     * Everything at or above it is dropped from the location — a panel scoped to one subtree repeats
     * that subtree on every row, in the one place the reader is certain of it — and a hit *on* it is a
     * place inside it, which is a row with no location at all.
     */
    scope?: string;
    /** Whether the type answered this section itself, so its rows are places inside it (ADR 0059). */
    claimed?: boolean;
    /** What was searched for, so the words can be marked in the name and the path as well as the snippet. */
    query?: string;
}>();

/** The query's words, marked wherever this row draws a name. The snippet arrives marked by the server. */
const words = computed(() => queryWords(props.query ?? ""));

onMounted(ensureIcons);

/**
 * The page this hit is a block of, if it is one — see `pageOfHit`, which is shared with the list that
 * decides there is one row per place.
 */
const page = computed(() => pageOfHit(props.hit, props.scope));

/** What this row is about — the hit, or the page it is a block of. */
const subject = computed(() =>
    page.value
        ? {
              ...props.hit,
              containerId: page.value.id,
              type: page.value.type,
              title: page.value.title,
              // The page's own, whatever this type draws: the block carried the *block's* icon.
              icon: null,
              path: props.hit.path?.slice(0, -1)
          }
        : props.hit
);

// A hit carries the container's own icon, or null to mean "whatever this type uses" — which is what
// the container-type catalogue knows and the search index has no business duplicating.
const icon = computed(() => resolveIcon(subject.value.icon ?? describeContainerType(subject.value.type)?.icon));

const location = computed(() => hitLocation(subject.value, props.scope, props.claimed));

/**
 * What the row calls this, which is a name for a container elsewhere and a *position* for a hit inside
 * the container being searched — "Page 4", or nothing at all where the provider had nothing useful to
 * call it. "Untitled" belongs only to the first case: a document's fourth match is not an untitled
 * anything.
 */
const name = computed(() => (location.value.here ? subject.value.title : subject.value.title || "Untitled"));

/** Nothing to say about where this is, and no line to say it on. */
const located = computed(() => name.value !== "" || location.value.text !== "");

/**
 * The type's icon, which is worth drawing exactly when the rows are not all the same thing.
 *
 * A mixed list is scanned by it — a mail, a drawing and a document down one column. A find-in-view
 * list is twenty-one hits in the container the reader is looking at, so the icon is the same glyph
 * repeated twenty-one times down the left edge, taking the width the quoted line needs.
 */
const showIcon = computed(() => !location.value.here);
</script>

<template>
    <div class="flex min-w-0 flex-1 items-start gap-2">
        <component :is="icon" v-if="showIcon" class="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div class="flex min-w-0 flex-1 flex-col">
            <div v-if="located" class="flex min-w-0 items-baseline gap-2">
                <MarkedText v-if="name" :text="markWords(name, words)" class="truncate text-sm font-medium" />
                <!--
                    Yields its width first. Side by side, two `truncate`d spans share what there is
                    evenly, and in a 340px panel that is how a row ends up reading "T… — Home /
                    Projects / The container model": the path, which is context, eats the title, which
                    is the answer.
                -->
                <MarkedText
                    v-if="location.text"
                    :text="markWords(location.text, words)"
                    class="min-w-0 shrink-[9] truncate text-xs text-muted-foreground"
                />
                <RelativeTime
                    v-if="showDate && hit.updatedAt"
                    :value="hit.updatedAt!"
                    class="ml-auto shrink-0 text-xs text-muted-foreground"
                />
            </div>
            <SearchSnippet
                v-if="showSnippet && hit.snippet"
                :text="hit.snippet"
                class="line-clamp-2 text-xs text-muted-foreground"
            />
            <!--
                A hit with nothing to quote and nowhere to be would be an empty row. That is a hit on
                the container being searched whose provider named no position — the title is the only
                thing left, and it is what the row is.
            -->
            <span v-else-if="!located" class="truncate text-sm">{{ hit.title || "Untitled" }}</span>
        </div>
    </div>
</template>
