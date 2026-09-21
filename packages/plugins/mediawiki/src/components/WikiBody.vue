<script setup lang="ts">
import { normaliseTitle, titleFromUrl } from "../lib/config";
import { pipeTable, type PipeTable } from "../lib/pipe-table";
import { renderBlocks } from "@note/editor-document/render";
import { ScrollArea, ScrollBar } from "@note/ui/scroll-area";
import type { EmbedRenderer } from "@note/editor-document";
import { toAst, type Block } from "@note/editor-model";
import { computed, h, nextTick, ref, watch, type VNode } from "vue";

/**
 * A mirrored page, drawn by **the platform's own markdown renderer** (§7.8: "rendered like a document
 * (slightly different layout) so copy-paste into documents works").
 *
 * There used to be a renderer of this plugin's own here — a component per wikitext block, a stylesheet
 * per element — and every one of those was a second opinion about what a heading, a list or a code
 * block looks like in this product. It drifted, visibly: the tables were the giveaway. Now the mirror
 * writes markdown (`service/markdown.ts`) and this calls `renderBlocks`, so a wiki page is set with
 * the same type, the same spacing and the same code blocks as the document next to it, and a change to
 * one is a change to both.
 *
 * Two things are this component's own, and only two:
 *
 * - **Tables**, because the platform's markdown has no table node — a table is a container there, and
 *   a read-only mirror may not create one. The mirror writes pipe rows and this draws them.
 * - **Links**, because a link to `[[Export pipeline]]` is a URL on the wiki in the source (which is
 *   what makes it survive being copied into a document) and a container to open in here.
 */
const props = withDefaults(
    defineProps<{
        source: string;
        /** The wiki's base URL, for telling this site's links from everybody else's. */
        base: string;
        /** Normalised wiki title → the container mirroring it. */
        index: Map<string, string>;
        /** `newTab` for the gestures that ask for one; a plain click follows the link in this tab. */
        open: (containerId: string, newTab?: boolean) => void;
        embed?: EmbedRenderer;
        /**
         * Whether to draw the reading column, which is what a page is: the document's own measure
         * (`.note-measured`, `@note/editor-document`), centred, with room above it.
         *
         * False for a category's description, which is a paragraph at the top of a listing and is
         * already inside that listing's column — two columns nested inside each other read as an
         * indent nobody asked for.
         */
        column?: boolean;
    }>(),
    // `embed` has no default because "nobody is mounting containers here" is the absence of a
    // renderer, not a renderer that does nothing; the linter wants it said out loud.
    { column: true, embed: undefined }
);

const blocks = computed<Block[]>(() => toAst(props.source).blocks);

const options = computed(() => (props.embed ? { embed: props.embed } : {}));

function cellNodes(text: string): VNode[] {
    // A cell is inline markdown, so it goes through the same renderer as everything else and arrives
    // as a paragraph. The stylesheet takes that paragraph's margins off; nothing else is needed.
    return renderBlocks(toAst(text).blocks, options.value);
}

function tableNode(table: PipeTable, key: number): VNode {
    const width = Math.max(table.header.length, ...table.rows.map((row) => row.length));
    const cell = (tag: "th" | "td", text: string, column: number) =>
        h(
            tag,
            {
                key: column,
                scope: tag === "th" ? "col" : undefined,
                style: table.align[column] ? { textAlign: table.align[column] } : undefined
            },
            cellNodes(text)
        );
    const row = (cells: string[], tag: "th" | "td", rowKey: number) =>
        h(
            "tr",
            { key: rowKey },
            Array.from({ length: width }, (_unused, column) => cell(tag, cells[column] ?? "", column))
        );

    // One `<tbody>`, header row included, because the corners are rounded by position: `tr:first-child`
    // is relative to its parent, so a `<thead>` made the *second* row of the table the first row of
    // the body and rounded a corner in the middle of the grid. The table container draws its header
    // the same way, as a row of the body that is marked rather than sectioned off, and a copy out of
    // here reads the same either way — the first row is the header row.
    /*
     * A wide table scrolls inside its own box rather than widening the reading column — in reka's
     * `ScrollArea`, like every other scroller in this product (CLAUDE.md §3), and not the
     * `overflow-x: auto` div it was. The same arrangement the table *container* uses for the same
     * case: the component draws the bar, and a horizontal one is asked for by name.
     *
     * **The viewport is `h-auto`, and without it this is worse than what it replaces.** reka's
     * viewport is `height: 100%`, which every other `ScrollArea` in the product resolves against a
     * flex parent that has a definite height. A table sits in the *flow* of a page, where nothing in
     * the chain has one — and the percentage does not fall back to the content's height here, it
     * takes the window's: measured at 520px of box for an 87px table, with the horizontal bar pinned
     * 430px below the thing it scrolls. Auto is the height a box in flow should have had all along,
     * and it costs nothing: a table can only overflow sideways, so the direction that is given up was
     * never going to be used.
     */
    return h(ScrollArea, { key, class: "max-w-full [&>[data-slot=scroll-area-viewport]]:h-auto" }, () => [
        h("table", { class: "wiki-table" }, [
            h("tbody", [
                ...(table.header.length > 0 ? [row(table.header, "th", -1)] : []),
                ...table.rows.map((cells, index) => row(cells, "td", index))
            ])
        ]),
        h(ScrollBar, { orientation: "horizontal" })
    ]);
}

const Rendered = () =>
    h(
        "div",
        { class: "note-markdown wiki-markdown", "data-slot": "wiki-body" },
        blocks.value.map((block, index) => {
            const table = block.kind === "paragraph" ? pipeTable(props.source.slice(block.from, block.to)) : undefined;
            return table ? tableNode(table, index) : renderBlocks([block], options.value)[0];
        })
    );

const root = ref<HTMLElement>();

/**
 * Says which links go where, after the fact.
 *
 * The renderer draws an `<a>` and knows nothing about wikis, so the three states a wiki link has —
 * mirrored here, on the wiki but not mirrored, somewhere else entirely — are put on afterwards. The
 * alternative was a renderer that takes a link callback, which would be this plugin's requirement
 * living in everybody's code path.
 */
function decorate(): void {
    // The site arrives a request after the text does, and until it has there is no way to tell this
    // wiki's links from anybody else's — so nothing is said rather than something wrong being said
    // and then corrected on screen.
    if (!props.base) {
        return;
    }
    for (const anchor of root.value?.querySelectorAll("a[href]") ?? []) {
        // Cleared first: this runs again whenever the page or its neighbours change, and a link that
        // was drawn as unmirrored before the sibling list arrived would otherwise keep both answers.
        anchor.classList.remove("wiki-link-external", "wiki-link-here", "wiki-link-missing");
        const title = titleFromUrl(props.base, anchor.getAttribute("href") ?? "");
        if (title === undefined) {
            anchor.classList.add("wiki-link-external");
            continue;
        }
        const here = props.index.get(normaliseTitle(title));
        anchor.classList.add(here ? "wiki-link-here" : "wiki-link-missing");
        // `data-tip`, not `title`: the shell draws every label in this product, mirrored markup
        // included (ADR 0018).
        anchor.setAttribute("data-tip", here ? title : `${title} — on the wiki, not mirrored here`);
    }
}

watch(
    [() => props.source, () => props.index, () => props.base],
    async () => {
        await nextTick();
        decorate();
    },
    { immediate: true, flush: "post" }
);

/**
 * A link to a page that is mirrored opens the container, in this tab, the way a link does on the wiki.
 *
 * Delegated rather than bound per link, because the links are the renderer's DOM and not this
 * component's. `Ctrl`/`⌘`-click and a middle click are the new-tab gestures, and get a tab of their
 * own beside this one. Shift and Alt are left to the browser, and so is a link to a page that is not
 * mirrored: its `href` is the wiki's, which is the only place it can be read.
 */
function follow(event: MouseEvent, newTab: boolean): void {
    const anchor = (event.target as Element | null)?.closest?.("a[href]");
    if (!anchor || event.shiftKey || event.altKey) {
        return;
    }
    const title = titleFromUrl(props.base, anchor.getAttribute("href") ?? "");
    const here = title === undefined ? undefined : props.index.get(normaliseTitle(title));
    if (here) {
        event.preventDefault();
        props.open(here, newTab);
    }
}

function onClick(event: MouseEvent): void {
    if (event.button === 0) {
        follow(event, event.metaKey || event.ctrlKey);
    }
}

function onAuxClick(event: MouseEvent): void {
    if (event.button === 1) {
        follow(event, true);
    }
}
</script>

<template>
    <!--
        The column is `note-measured`, not a width of this plugin's own. A wiki page is set with a
        document's type and spacing (see above), so it is read at a document's width too — and when
        that measure moved this page moved with it, instead of sitting at the old one next to a
        document at the new one. The class brings the gutter a narrow pane needs with it; the top
        padding is this page's, because the header above it is.
    -->
    <div ref="root" class="w-full" :class="column && 'note-measured pt-5'" @click="onClick" @auxclick="onAuxClick">
        <Rendered />
    </div>
</template>
