/**
 * Asking the shell to show a picture at the size of the window.
 *
 * Two places in this package draw an `<img>` a reader might want to look at properly — the markdown
 * renderer and the editor's image widget — and neither has a `PluginContext` to call: they are a
 * shared package, mounted inside whichever plugin happens to be rendering. So they *ask*, with a
 * composed DOM event, and the shell listens for it once at the document (`state/lightbox.ts`), the
 * same way it watches for `data-tip` through shadow roots (ADR 0018).
 *
 * Composed is the whole trick: without it the event stops at the shadow boundary of the plugin the
 * document is being drawn in, which is exactly where every one of these lives.
 *
 * Nothing happens if the shell is not listening — an export being rendered to a PDF, a test mounting
 * the renderer on its own. That is the right failure: the picture is still there, it just does not
 * open.
 */

/** One picture, in the shape `UiApi.previewImage` takes. */
export interface PreviewImage {
    src: string;
    alt?: string;
    caption?: string;
    containerId?: string;
}

export const previewEventName = "note:preview-image";

export interface PreviewEventDetail {
    images: PreviewImage[];
    index: number;
}

/**
 * Dispatches the composed `note:preview-image` event from `from`, asking the shell to show these pictures
 * starting at `index`. Nothing happens when no shell listens.
 */
export function askForImagePreview(from: EventTarget, images: PreviewImage[], index = 0): void {
    from.dispatchEvent(
        new CustomEvent<PreviewEventDetail>(previewEventName, {
            detail: { images, index },
            bubbles: true,
            composed: true
        })
    );
}
