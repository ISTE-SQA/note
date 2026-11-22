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
import { iconPaths } from "../editor/icons.js";
import { onMounted, ref, watch } from "vue";
import { copyText } from "@note/ui/lib/clipboard";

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
    // best-effort: a grammar that does not load leaves the block as the plain text already drawn
    const task = highlight().catch(() => undefined);
    pending.add(task);
    void task.finally(() => pending.delete(task));
}

onMounted(run);
watch(() => [props.code, props.language], run);

/**
 * The copy button, which the *editor* has had since fenced blocks got a header and rendered markdown
 * has not — so the same block offered one in a document and none in an embed, an agent answer or a
 * literature record's BibTeX. It writes the block's **source**: what is on screen has had its fence
 * hidden and, once a grammar has loaded, been cut into token spans.
 *
 * Chrome, so it is out of the tab order and hidden from print: a page that has been exported has
 * nothing to copy onto, and a screenshot of one should not have a button in the corner.
 */
const copied = ref(false);
const failed = ref(false);
let settle: ReturnType<typeof setTimeout> | undefined;

async function copy(): Promise<void> {
    clearTimeout(settle);
    // The clipboard is the browser's to refuse. The text is on screen and selectable.
    const ok = await copyText(props.code);
    copied.value = ok;
    failed.value = !ok;
    settle = setTimeout(() => {
        copied.value = false;
        failed.value = false;
    }, 1200);
}

const icon = () => (copied.value ? iconPaths.check : failed.value ? iconPaths.x : iconPaths.copy);
</script>

<template>
    <div class="note-code">
        <pre><code ref="target" :class="language ? `language-${language}` : undefined">{{ code }}</code></pre>
        <button
            class="note-code-copy"
            type="button"
            tabindex="-1"
            :data-copied="copied || undefined"
            :aria-label="copied ? 'Copied' : 'Copy this code'"
            data-tip="Copy"
            @click="copy"
        >
            <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
            >
                <path v-for="(d, index) in icon()" :key="index" :d="d" />
            </svg>
        </button>
    </div>
</template>
