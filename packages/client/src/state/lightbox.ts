import { logger } from "@/lib/logger";
import { previewEventName } from "@note/editor-document/render";
import type { PreviewableImage } from "@note/plugin-api";
import { shallowRef, type ShallowRef } from "vue";

/**
 * The picture viewer, as one piece of shell state — the same shape as `state/confirm.ts` and
 * `state/picker.ts`, and for the same reason: it is drawn once, in the shell's own DOM, over
 * everything.
 *
 * It has to be the shell's. A plugin is mounted inside a pane, so the largest thing it can draw is
 * that pane — with the sidebar and the tab strip still around it, and its own scroll containers
 * clipping whatever it puts on top. Nobody wants a "full screen" photograph in the right two thirds
 * of a window.
 *
 * ## `note:preview-image`
 *
 * Two of the places a picture appears are shared *packages* rather than plugins — the markdown
 * renderer and the editor's image widget — and neither has a `ctx` to call. So an image in either
 * dispatches a composed `CustomEvent` and the shell listens for it once, at the document, exactly as
 * it watches for `data-tip` through shadow roots (ADR 0018). Composed events cross a shadow boundary;
 * the listener therefore covers every plugin that renders markdown, including ones not written yet.
 */

export interface ImagePreview {
    images: PreviewableImage[];
    /** Which one is showing. Always a valid index into {@link images}. */
    index: number;
}

export const pendingPreview: ShallowRef<ImagePreview | undefined> = shallowRef(undefined);

/**
 * Opens the full-window viewer on one picture or a gallery, at `index` clamped into range. Entries
 * without a `src` are dropped; nothing opens if none is left.
 */
export function previewImages(images: PreviewableImage | PreviewableImage[], options?: { index?: number }): void {
    const list = (Array.isArray(images) ? images : [images]).filter((image) => image.src);
    if (list.length === 0) {
        return;
    }
    const index = Math.min(Math.max(options?.index ?? 0, 0), list.length - 1);
    pendingPreview.value = { images: list, index };
}

/** Closes the full-window viewer. */
export function closePreview(): void {
    pendingPreview.value = undefined;
}

/** Steps through a gallery, stopping at both ends rather than wrapping. */
export function stepPreview(delta: number): void {
    const current = pendingPreview.value;
    if (!current) {
        return;
    }
    const index = Math.min(Math.max(current.index + delta, 0), current.images.length - 1);
    if (index !== current.index) {
        pendingPreview.value = { ...current, index };
    }
}

export interface PreviewEventDetail {
    images: PreviewableImage[];
    index?: number;
}

let listening = false;

/**
 * Starts listening for `note:preview-image`. Called once, from `App.vue`.
 *
 * On the capture phase: a plugin that stops the event on its own root would otherwise decide, by
 * accident, that pictures inside it do not open — and the shell's viewer is not a plugin's to switch
 * off. The detail is validated rather than trusted, because the event is a public surface: anything
 * in the page can fire it, and a malformed one must be ignored rather than throw inside a listener.
 */
export function watchForImagePreviews(): void {
    if (listening) {
        return;
    }
    listening = true;
    document.addEventListener(
        previewEventName,
        (event) => {
            const detail = (event as CustomEvent<PreviewEventDetail>).detail;
            const images = Array.isArray(detail?.images)
                ? detail.images.filter((image) => typeof image?.src === "string")
                : [];
            if (images.length === 0) {
                logger.warn("an image preview was asked for with nothing to show");
                return;
            }
            previewImages(images, { index: detail.index });
        },
        true
    );
}
