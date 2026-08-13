<script setup lang="ts">
import type { Inline } from "./wikitext";

/**
 * One run of inline wikitext: styled text, links, code and nowiki.
 *
 * Recursive, because a link's label is itself inline content. Emphasis arrives as flags rather than
 * as nested nodes (see `wikitext.ts` — wikitext lets bold and italic overlap, which is not a tree),
 * so a run is at most one `<strong>` inside one `<em>` and never a structure.
 */
defineProps<{
    nodes: Inline[];
    /** A wiki title to the id of the container mirroring it, when one is here. */
    resolve: (target: string) => string | undefined;
    open: (containerId: string) => void;
}>();
</script>

<template>
    <template v-for="(node, index) in nodes" :key="index">
        <template v-if="node.kind === 'text'">
            <strong v-if="node.bold && node.italic"
                ><em>{{ node.text }}</em></strong
            >
            <strong v-else-if="node.bold">{{ node.text }}</strong>
            <em v-else-if="node.italic">{{ node.text }}</em>
            <template v-else>{{ node.text }}</template>
        </template>

        <code v-else-if="node.kind === 'code'" class="wiki-code">{{ node.text }}</code>

        <br v-else-if="node.kind === 'break'" />

        <!-- `<nowiki>` reached here having already decided not to be markup, so it is printed as it is. -->
        <template v-else-if="node.kind === 'nowiki'">{{ node.text }}</template>

        <!--
            An external link leaves Note, so it says so and opens away from the tab. `noreferrer`
            because §7.8's wiki is internal and its page titles should not travel to whatever is on
            the other end of an outbound link.
        -->
        <a
            v-else-if="node.kind === 'external'"
            class="wiki-link wiki-link-external"
            :href="node.href"
            target="_blank"
            rel="noreferrer noopener"
            >{{ node.label }}</a
        >

        <!--
            An internal link points at a container when the mirror has that page, and at nothing when
            it does not. A page the mirror never fetched is drawn the way a wiki draws a page that was
            never written — muted, not clickable — because in here the two are the same thing: there
            is nothing to open. Hovering says which it is.
        -->
        <template v-else-if="node.kind === 'link'">
            <button
                v-if="resolve(node.target)"
                class="wiki-link"
                type="button"
                :title="node.section ? `${node.target} § ${node.section}` : node.target"
                @click="open(resolve(node.target) as string)"
            >
                <WikiInline :nodes="node.label" :resolve="resolve" :open="open" />
            </button>
            <span
                v-else
                class="wiki-link wiki-link-missing"
                :title="
                    node.target
                        ? `${node.target} — not mirrored here`
                        : `§ ${node.section ?? ''} — a section of this page`
                "
            >
                <WikiInline :nodes="node.label" :resolve="resolve" :open="open" />
            </span>
        </template>
    </template>
</template>
