<script setup lang="ts">
import type { EmbedRenderer } from "../editor/widgets";
import type { EmbedMode } from "@note/editor-model";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";

/**
 * An embedded container inside rendered (non-editable) markdown.
 *
 * The mounting is the shell's, not ours — see `UiApi.embed`. Without a renderer, which is the case in
 * the render service and in tests, a placeholder is shown rather than nothing: a document exported to
 * PDF should not silently lose a section.
 *
 * What the placeholder must never be is the source. `!embed[019ff718-3a5e-7524-b39a-4ff21aeeb9d8]` is
 * what this used to print, and a uuid in the middle of a PDF is not a degraded rendering of an embed —
 * it is a leak of how embeds are stored, to a reader who cannot act on it. The caller passes a `label`
 * when it knows one (see `RenderOptions.embedLabel`); when it does not, "Embedded container" says the
 * true and useful part.
 */
const props = defineProps<{
    containerId: string;
    mode?: EmbedMode;
    render?: EmbedRenderer;
    label?: string;
    /**
     * What to draw when the container turns out not to be there — deleted, or somebody else's.
     *
     * Only the *link* rule passes one (`nodes.ts`): a `/c/<id>` in a message is drawn as the container
     * it names, and when that container is gone the honest fallback is the link that was written,
     * rather than a bordered box saying nobody may look at it. A real `!embed[…]` keeps the
     * placeholder: it was put there deliberately, and a page that quietly drops it is a page that lies
     * about what it holds.
     */
    fallbackHref?: string;
    /**
     * A width somebody chose for this one embed, as a percentage (`EmbedRef.width`).
     *
     * Applied here as well as in the editor because it is a property of the document, not of the
     * editing session: a diagram narrowed to half the page in a document is half the page when that
     * document is read, mailed, embedded in something else or exported. Absent, the width is the
     * type's own business — see `ContainerTypeImpl.embedSize` and the measure in `style.css`.
     */
    width?: number;
}>();

/**
 * `{mode=link}` is a **reference**: a badge naming the container, in the sentence that names it —
 * not a window onto it (§7.1). It has to be honoured here as well as in the editor, where
 * `live-preview` already refuses to give a link-mode embed the block treatment. Rendered markdown
 * did not, so every reference the agent wrote came out as a full-width card with a chip alone
 * inside it, and one written mid-sentence broke the line in two.
 *
 * The mode goes onto the wrapper as `data-note-mode` — the same attribute `astToHtml` writes and
 * `htmlToMarkdown` reads — so copying a reference out of rendered markdown pastes back as one
 * rather than silently upgrading to a full embed.
 */
const reference = computed(() => props.mode === "link");

const host = ref<HTMLDivElement>();
const failed = ref(false);
/** Set when the shell says there is nothing behind this id — see `UiApi.embed`'s `data-note-embed-state`. */
const missing = ref(false);
/**
 * What the host asked to be drawn around this embed, from `ContainerTypeImpl.embedChrome`.
 *
 * It has to be carried up here because the card is drawn on the *wrapper* and the shell is handed the
 * element inside it — so the attribute it sets lands one level below the border it is meant to remove,
 * and an embedded table inside an embedded document kept the frame it had asked not to have. The
 * editor's widget does not have this problem: there, the mount point and the card are one element.
 */
const chrome = ref<string>();
/** Carried up from the mount point for the same reason `chrome` is: the card is drawn on the wrapper. */
const size = ref<string>();
/**
 * Whether what was mounted keeps its proportions (`EmbedShape.keepsAspect`) — a picture, and so far
 * nothing else.
 *
 * Nothing here resizes anything, so this is carried up for one reason: a chrome-less picture rounds
 * its own corners and is clipped to them, because there is no card left to do it. That is a fact
 * about the rendering rather than about the editing, so a document read, quoted, mailed or exported
 * has to round it too — square corners in a mail and rounded ones on the page is one document drawn
 * two ways.
 */
const aspect = ref(false);
/**
 * Both, so the chosen width beats the stylesheet's cap as well as its default. See `showWidth`, which
 * is the same three properties written by the editor on the editable side of the same document.
 *
 * The third is the one that crosses the shadow boundary: a container that draws itself at its own
 * size — a picture — has to be told that a size was chosen for it, or the box is narrowed and the
 * picture inside it is not. A reader of a shared page would then see the layout that was meant
 * everywhere except in the thing the width was dragged onto.
 */
const style = computed(() =>
    props.width === undefined
        ? undefined
        : {
              inlineSize: `${props.width}%`,
              maxInlineSize: `${props.width}%`,
              "--note-embed-inline-size": "100%"
          }
);
let dispose: (() => void) | undefined;
/**
 * Which drawing is the current one, so a mount that finishes after it stopped being wanted is thrown
 * away rather than left on screen. `props.render` is asynchronous — the shell loads a plugin behind
 * it — and two of them can be in flight at once when the source changes twice quickly.
 */
let generation = 0;

/**
 * Draws the container, again if it has already been drawn once.
 *
 * **It has to be redrawable.** This used to mount in `onMounted` and never look again, on the
 * assumption that markdown is rendered from a finished string. The agent's answers are not finished
 * strings: they are rendered token by token as they stream, so `!embed[019ff…]{mode=link}` exists for
 * a moment as `!embed[019ff…]` — a complete, valid embed with no options, which means *mode embed*.
 * The whole container mounted there, the `{mode=link}` arrived a token later, and nothing re-ran: the
 * answer kept a full-width card where the sentence had asked for a chip, until the page was reloaded
 * and the same text rendered correctly from the start. That is one bug with two renderings of one
 * document, which is the thing this component exists to prevent.
 */
async function draw(): Promise<void> {
    const mine = ++generation;
    dispose?.();
    dispose = undefined;
    failed.value = false;
    missing.value = false;
    chrome.value = undefined;
    size.value = undefined;
    aspect.value = false;
    // `missing` puts the link where the mount point was, so the element to draw into only exists
    // again once the reset above has been rendered.
    await nextTick();
    if (!props.render || !host.value || mine !== generation) {
        return;
    }
    try {
        // `readonly` because *this* renderer is the read-only one: rendered markdown is a reading
        // surface, and a container mounted inside it is being read too. The editor's widget passes
        // no such flag, which is what keeps a table editable in place in a document (§7.1).
        const drawn = await props.render(props.containerId, host.value, {
            mode: reference.value ? "reference" : "embed",
            readonly: true
        });
        if (mine !== generation) {
            drawn?.();
            return;
        }
        dispose = drawn;
        chrome.value = host.value.dataset.noteEmbedChrome;
        size.value = host.value.dataset.noteEmbedSize;
        aspect.value = host.value.dataset.noteEmbedAspect !== undefined;
        if (props.fallbackHref && host.value.dataset.noteEmbedState === "unavailable") {
            // Unmount it again rather than leave the shell's placeholder inside our card: what the
            // reader should see here is the sentence somebody wrote, with its link still in it.
            dispose?.();
            dispose = undefined;
            missing.value = true;
        }
    } catch {
        if (mine === generation) {
            failed.value = true;
        }
    }
}

onMounted(draw);

/**
 * What is drawn, and how. Not `render`: callers build that function in a `setup`, and a caller that
 * builds a new one on every parent render would remount the world for no change at all.
 */
watch([() => props.containerId, () => props.mode], () => void draw());

onBeforeUnmount(() => {
    generation++;
    dispose?.();
});
</script>

<template>
    <div
        class="note-embed"
        :data-note-embed="containerId"
        :data-note-mode="reference ? 'link' : 'embed'"
        :data-note-embed-chrome="missing ? 'none' : chrome"
        :data-note-embed-size="missing ? undefined : size"
        :data-note-embed-aspect="missing || !aspect ? undefined : ''"
        :style="missing ? undefined : style"
    >
        <a v-if="missing" class="note-embed-missing" :href="fallbackHref">{{ label ?? fallbackHref }}</a>
        <!--
            Keyed by what is being drawn, so a redraw gets a *fresh* element to draw into.

            It has to be fresh. The shell mounts an embed into a shadow root it attaches to this
            element, and a shadow root cannot be taken off again — so a chip mounted into the same
            element afterwards would be light DOM under a root with no slot, which is to say
            invisible. The dataset the mount point carries back (`chrome`, `size`, `state`) is the
            previous drawing's for the same reason.
        -->
        <div v-else-if="render && !failed" :key="`${containerId}:${mode}`" ref="host" class="note-embed-host"></div>
        <span v-else-if="failed" class="note-embed-failed">This container could not be loaded.</span>
        <span v-else class="note-embed-unmounted">{{ label ?? (reference ? "Reference" : "Embedded container") }}</span>
    </div>
</template>
