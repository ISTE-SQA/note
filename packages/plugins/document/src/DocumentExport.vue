<script setup lang="ts">
import { MarkdownView, documentText, highlightsSettled } from "@note/editor-document";
import { toAst, type Block, type Inline } from "@note/editor-model";
import type { ContainerContext } from "@note/plugin-api";
import { nextTick, onMounted, ref } from "vue";

/**
 * The exportable projection (§5, D13): what the render service loads to turn a document into a PDF,
 * an SVG or a PNG.
 *
 * Static by construction — no editor, no CodeMirror, no presence — because the render service drives
 * a headless browser and screenshots the result, and anything that settles asynchronously after the
 * first paint is a race it would lose. Embeds are named rather than mounted: exporting a subtree is
 * the export action's decision, not this component's.
 *
 * Naming them is why the titles are fetched *before* `ready` goes up. The alternative — render, then
 * fill the names in when they arrive — is the race above, and losing it means a PDF with a hole in it.
 * The document is already loaded by then, so this is one round trip per distinct embed and no more.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const source = ref("");
const titles = ref(new Map<string, string>());
const ready = ref(false);

/** Every container the document embeds, block or inline, each once. */
function embeddedIds(markdown: string): string[] {
    const ids = new Set<string>();
    const walkInlines = (inlines: readonly Inline[]): void => {
        for (const inline of inlines) {
            if (inline.kind === "embed") {
                ids.add(inline.ref.containerId);
            } else if ("children" in inline) {
                walkInlines(inline.children);
            }
        }
    };
    const walkBlocks = (blocks: readonly Block[]): void => {
        for (const block of blocks) {
            switch (block.kind) {
                case "embed":
                    ids.add(block.ref.containerId);
                    break;
                case "blockquote":
                    walkBlocks(block.children);
                    break;
                case "list":
                    for (const item of block.items) {
                        walkBlocks(item.children);
                    }
                    break;
                case "paragraph":
                case "heading":
                    walkInlines(block.children);
                    break;
                default:
                    break;
            }
        }
    };
    walkBlocks(toAst(markdown).blocks);
    return [...ids];
}

onMounted(async () => {
    const handle = await props.ctx.document(props.ctx.containerId);
    await handle.ready;
    source.value = documentText(handle.doc).toString();

    // One failure does not hold up the export: a container that has been deleted, or that this
    // export's user may not read, falls back to the generic placeholder rather than to nothing.
    const resolved = new Map<string, string>();
    await Promise.all(
        embeddedIds(source.value).map(async (id) => {
            try {
                const container = await props.ctx.containers.get(id);
                if (container.title.trim() !== "") {
                    resolved.set(id, container.title);
                }
            } catch {
                /* named generically instead */
            }
        })
    );
    titles.value = resolved;

    // The code blocks are on screen only after the source has been rendered, and each fetches its
    // grammar before it can colour anything. Waiting for the render and then for the grammars is the
    // difference between a PDF with highlighted code and one that caught the plain text.
    await nextTick();
    await highlightsSettled();

    ready.value = true;
});
</script>

<template>
    <!-- The render service waits for this attribute rather than for a timeout. -->
    <div class="note-document-export" :data-export-ready="ready" data-testid="document-export">
        <MarkdownView :source="source" :embed-label="(id: string) => titles.get(id)" />
    </div>
</template>
