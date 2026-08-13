<script setup lang="ts">
import WikiInline from "./WikiInline.vue";
import WikiList from "./WikiList.vue";
import type { WikiPageAst } from "./wikitext";

/**
 * §7.8's custom renderer: an AST of core wikitext, drawn the way Note draws a document.
 *
 * "Rendered like a document (slightly different layout) so copy-paste into documents works" is the
 * whole brief, and it is a constraint on the markup as much as on the styling — a heading is an
 * `<h2>`, a list is a `<ul>`, a table is a `<table>`, so a selection dragged out of here and dropped
 * into a document arrives as those things rather than as a screenshot of them. MediaWiki's own HTML
 * would arrive as a skin.
 *
 * Nothing here is editable. §7.8 is a mirror, the wiki is where pages are written, and a caret in
 * this text would promise otherwise.
 */
defineProps<{
    ast: WikiPageAst;
    resolve: (target: string) => string | undefined;
    open: (containerId: string) => void;
}>();
</script>

<template>
    <div class="wiki-body" data-slot="wiki-body">
        <template v-for="(block, index) in ast.blocks" :key="index">
            <!--
                Headings start at `<h2>`: the page's own title is the `<h1>` above this, and a second
                one would make the outline lie about which of the two is the page.
            -->
            <component :is="`h${Math.min(block.level + 1, 6)}`" v-if="block.kind === 'heading'" class="wiki-heading">
                <WikiInline :nodes="block.content" :resolve="resolve" :open="open" />
            </component>

            <p v-else-if="block.kind === 'paragraph'" class="wiki-paragraph">
                <WikiInline :nodes="block.content" :resolve="resolve" :open="open" />
            </p>

            <WikiList v-else-if="block.kind === 'list'" :list="block" :resolve="resolve" :open="open" />

            <dl v-else-if="block.kind === 'definitions'" class="wiki-definitions">
                <template v-for="(item, itemIndex) in block.items" :key="itemIndex">
                    <dt v-if="item.term">
                        <WikiInline :nodes="item.term" :resolve="resolve" :open="open" />
                    </dt>
                    <dd v-for="(detail, detailIndex) in item.details" :key="detailIndex">
                        <WikiInline :nodes="detail" :resolve="resolve" :open="open" />
                    </dd>
                </template>
            </dl>

            <pre v-else-if="block.kind === 'pre'" class="wiki-pre"><code>{{ block.text }}</code></pre>

            <blockquote v-else-if="block.kind === 'quote'" class="wiki-quote">
                <WikiInline :nodes="block.content" :resolve="resolve" :open="open" />
            </blockquote>

            <hr v-else-if="block.kind === 'rule'" class="wiki-rule" />

            <!--
                A table is where MediaWiki's default output is worst and where a mirror earns its
                keep, so alignment and spans are carried through rather than flattened: the meaning of
                an invoice-shaped table is in its columns.
            -->
            <div v-else-if="block.kind === 'table'" class="wiki-table-scroll">
                <table class="wiki-table">
                    <caption v-if="block.caption">
                        <WikiInline :nodes="block.caption" :resolve="resolve" :open="open" />
                    </caption>
                    <tbody>
                        <tr v-for="(row, rowIndex) in block.rows" :key="rowIndex">
                            <component
                                :is="cell.header ? 'th' : 'td'"
                                v-for="(cell, cellIndex) in row"
                                :key="cellIndex"
                                :colspan="cell.colspan"
                                :rowspan="cell.rowspan"
                                :style="cell.align ? { textAlign: cell.align } : undefined"
                            >
                                <WikiInline :nodes="cell.content" :resolve="resolve" :open="open" />
                            </component>
                        </tr>
                    </tbody>
                </table>
            </div>
        </template>

        <p v-if="ast.categories.length > 0" class="wiki-categories">
            <span v-for="category in ast.categories" :key="category" class="wiki-category">{{ category }}</span>
        </p>
    </div>
</template>
