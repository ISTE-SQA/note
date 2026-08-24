<script setup lang="ts">
import { formatCitation, readSource, sourceUrl } from "../lib/model";
import type { ContainerContext } from "@note/plugin-api";
import { computed } from "vue";

/**
 * "the `embed` mode renders a compact citation" (§7.10), and that is all it renders.
 *
 * One line, the way it would appear in a bibliography, with the DOI as the only control — because
 * what a citation in the middle of a paragraph is for is being read and followed, and a form there
 * would be a form in the middle of somebody's sentence. It keeps no card for the same reason
 * (`embedChrome: "none"`): a border around it would say "a different container" where the point is
 * that this belongs to the sentence quoting it.
 *
 * **The citation is a door.** Everything else embedded in a page has one — the caption strip on a
 * card opens the container it names — and a citation with no card has no caption, so it had none at
 * all: the one rendering of a source that appears in the middle of somebody's reading was the one you
 * could not click to reach the source. It opens the same way and in the same place as every other
 * embed, through the shell's one door. The DOI link beside it is a *different* destination — the
 * publisher's — which is why the two are separate targets and not one.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const source = computed(() => readSource(props.ctx.container.value.config, props.ctx.container.value.title));
const citation = computed(() => formatCitation(source.value, props.ctx.container.value.title));
const url = computed(() => sourceUrl(source.value));
const title = computed(() => props.ctx.container.value.title);
</script>

<template>
    <!--
        **As wide as the citation, and marked as such.**

        The frame around an embed is the width of the page whatever is in it (`contain: inline-size`
        in `editor-document`), so a host with nothing to measure puts everything it draws at the edge
        of that frame — which for two short lines of a bibliography meant the ⋯ button a full page
        away from the citation it belongs to, and the drag handle sized for a card that is not there.
        `data-note-embed-extent` is the answer to both: the box says where the drawing actually stops,
        the host measures it through the two shadow roots, and its chrome comes to meet the text.

        Which only works if the box *is* the text: a block-level element fills the frame and marking
        it would say the frame is the extent, which the host already assumed. Hence `w-fit`, and
        `max-w-full` so a long DOI still wraps inside the page rather than widening it.
    -->
    <div class="flex w-fit max-w-full flex-col gap-0.5 text-foreground" data-note-embed-extent>
        <!-- A button rather than a link: this opens a container in this instance, which is the shell's
             business and not a URL. `text-start` because a button centres its text and this is a
             sentence; the underline on hover is the whole affordance, since a citation that looked
             like a link in the middle of prose would be one more blue thing to read past. -->
        <button
            type="button"
            class="cursor-pointer border-0 bg-transparent p-0 text-start text-sm/[1.5] text-foreground hover:underline"
            :data-tip="`Open ${title}`"
            @click="ctx.ui.open(ctx.containerId)"
        >
            {{ citation }}
        </button>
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
