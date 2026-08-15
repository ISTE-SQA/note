import {
    TextLayer,
    getDocument,
    type PDFDocumentProxy,
    type PDFPageProxy,
    type PageViewport,
    type RenderTask
} from "pdfjs-dist";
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

export { TextLayer };
export type { PDFDocumentProxy, PDFPageProxy, PageViewport, RenderTask };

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
