import { TextLayer, getDocument, type PDFDocumentProxy, type PDFPageProxy } from "pdfjs-dist";
import { WorkerMessageHandler } from "pdfjs-dist/build/pdf.worker.min.mjs";

/**
 * pdf.js, wired to run **without a Web Worker**.
 *
 * pdf.js normally spawns `new Worker(workerSrc)` from a URL it composes at runtime, and if that URL is
 * cross-origin it wraps it in a `blob:` script — both of which are awkward here. A plugin's assets are
 * served through the platform's proxy under a path the plugin bundle does not know, so there is no URL
 * to hand it that is right in both development and production; and a `blob:` worker would need
 * `worker-src blob:` in the CSP, which is a string-to-code path this codebase has decided not to have.
 *
 * pdf.js has a supported escape hatch for exactly this: if `globalThis.pdfjsWorker` carries a
 * `WorkerMessageHandler`, `PDFWorker` uses it directly and the parser runs on the main thread. The
 * worker bundle sets that global itself when imported, but the assignment below is explicit so that a
 * bundler which decides the import has no side effects cannot quietly break rendering.
 *
 * The cost is real: parsing and rasterising a page happens on the UI thread, so a very large page can
 * drop frames. The alternative was a CSP hole, and a viewer that stutters is better than an isolation
 * claim that is no longer true. pdf.js v6 contains no `eval` or `new Function` at all, so nothing else
 * in it needs a relaxation either.
 */
(globalThis as { pdfjsWorker?: { WorkerMessageHandler: unknown } }).pdfjsWorker = { WorkerMessageHandler };

export type { PDFDocumentProxy, PDFPageProxy };

/**
 * Opens a document from bytes already fetched through the platform.
 *
 * The buffer is copied because pdf.js takes ownership of what it is given — the same `ArrayBuffer`
 * cannot be handed to a second `getDocument`, and a viewer that re-opens after a zoom would otherwise
 * fail on a detached buffer.
 */
export async function openPdf(bytes: ArrayBuffer): Promise<PDFDocumentProxy> {
    return getDocument({ data: new Uint8Array(bytes.slice(0)) }).promise;
}

export interface PageRender {
    /** CSS pixels, i.e. the size the page occupies in the layout. */
    width: number;
    height: number;
}

/**
 * Draws one page into a canvas at `scale`, and — when a container is supplied — lays the page's text
 * over it so the rendering can be selected and searched by the browser's own find.
 *
 * The canvas is sized in device pixels and scaled down in CSS, which is what stops a page from looking
 * soft on a retina display; the text layer is positioned in percentages by pdf.js and only needs to be
 * told the scale it is overlaying.
 */
export async function renderPage(
    page: PDFPageProxy,
    canvas: HTMLCanvasElement,
    scale: number,
    textContainer?: HTMLElement
): Promise<PageRender> {
    const viewport = page.getViewport({ scale });
    const ratio = Math.min(globalThis.devicePixelRatio || 1, 2);

    canvas.width = Math.floor(viewport.width * ratio);
    canvas.height = Math.floor(viewport.height * ratio);
    canvas.style.width = `${Math.floor(viewport.width)}px`;
    canvas.style.height = `${Math.floor(viewport.height)}px`;

    // The device-pixel scale goes in as a render transform rather than being pre-applied to the
    // context: pdf.js sets the context's transform from the viewport itself, and anything left on the
    // context beforehand is overwritten before the first path is drawn.
    await page.render({ canvas, viewport, transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0] }).promise;

    if (textContainer) {
        textContainer.replaceChildren();
        textContainer.style.width = `${Math.floor(viewport.width)}px`;
        textContainer.style.height = `${Math.floor(viewport.height)}px`;
        // pdf.js sizes its spans from this variable rather than from the container's box, so the two
        // have to be told the same scale or the text drifts off the glyphs it is covering.
        textContainer.style.setProperty("--total-scale-factor", String(scale));
        const layer = new TextLayer({
            textContentSource: page.streamTextContent(),
            container: textContainer,
            viewport
        });
        await layer.render();
    }

    return { width: Math.floor(viewport.width), height: Math.floor(viewport.height) };
}
