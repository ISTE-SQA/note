<script lang="ts">
const pending = new Set<Promise<unknown>>();

/**
 * Resolves once every code block currently on screen has finished highlighting.
 *
 * The render service screenshots the first settled paint, so a PDF would otherwise catch the plain
 * text and never the colours — the grammar arrives one dynamic import too late. `DocumentExport`
 * awaits this before it raises `data-export-ready`; nothing else needs to care, because everywhere
 * else the block simply turns colour a frame later.
 */
export function highlightsSettled(): Promise<void> {
    return Promise.all([...pending]).then(() => undefined);
}
</script>

<script setup lang="ts">
import { onMounted, ref, watch } from "vue";

/**
 * A fenced code block in rendered markdown, highlighted.
 *
 * The editor gets highlighting from CodeMirror, which parses the fence with the real grammar and
 * styles the tokens as it draws them. The renderer had none at all — so the same document was
 * coloured in a tab and flat grey in an embed, in an agent answer and in an export, which reads as a
 * bug in the *document* rather than in the two paths that render it.
 *
 * It is the same parse and the same palette, deliberately: `markdownHighlight` is a `HighlightStyle`,
 * which is a `Highlighter`, so `highlightTree` can be handed the object the editor already uses and
 * emits the identical `cm-note-*` classes. Any other arrangement is two lists of token colours that
 * have to be kept in step by hand.
 *
 * ## Why it is done to the DOM rather than rendered
 *
 * The grammar is a dynamic import — `@codemirror/language-data` loads ~200 of them on demand, which
 * is the whole reason a document with no code costs nothing. So highlighting cannot be part of the
 * first render. The text is rendered plainly and the spans replace it when the grammar lands, which
 * also means a language nobody has a grammar for degrades to exactly what was there before.
 *
 * ## Why even the highlighter is imported dynamically
 *
 * `@note/editor-document/render` exists so that a consumer which only *displays* markdown — the agent
 * panel, the render service — does not ship CodeMirror. `@codemirror/language` depends on the editor
 * view, so importing `markdownHighlight` at the top of this file would put the whole editor back into
 * that entry point for every consumer, including the ones whose documents contain no code at all.
 * Behind an `await`, it is a chunk that is fetched the first time a fenced block with a language
 * actually appears on screen.
 */
const props = defineProps<{ code: string; language?: string }>();

const target = ref<HTMLElement>();

async function highlight(): Promise<void> {
    const element = target.value;
    const name = props.language?.trim();
    if (!element || !name) {
        return;
    }
    const [{ LanguageDescription }, { languages }, { highlightTree }, { markdownHighlight }] = await Promise.all([
        import("@codemirror/language"),
        import("@codemirror/language-data"),
        import("@lezer/highlight"),
        import("../editor/highlight.js")
    ]);

    const description = LanguageDescription.matchLanguageName(languages, name, true);
    if (!description) {
        return;
    }

    const code = props.code;
    const support = await description.load();
    // The block may have been unmounted, or its text changed, while the grammar was loading.
    if (target.value !== element || props.code !== code) {
        return;
    }

    const fragment = document.createDocumentFragment();
    let at = 0;
    const plain = (to: number): void => {
        if (to > at) {
            fragment.append(code.slice(at, to));
        }
    };
    // `highlightTree` reports only the ranges that carry a class; everything between them is
    // ordinary text, and forgetting to emit it is how a highlighter silently eats the punctuation.
    highlightTree(support.language.parser.parse(code), markdownHighlight, (from, to, classes) => {
        plain(from);
        const span = document.createElement("span");
        span.className = classes;
        span.textContent = code.slice(from, to);
        fragment.append(span);
        at = to;
    });
    plain(code.length);
    element.replaceChildren(fragment);
}

function run(): void {
    const task = highlight().catch(() => undefined);
    pending.add(task);
    void task.finally(() => pending.delete(task));
}

onMounted(run);
watch(() => [props.code, props.language], run);
</script>

<template>
    <pre><code ref="target" :class="language ? `language-${language}` : undefined">{{ code }}</code></pre>
</template>
