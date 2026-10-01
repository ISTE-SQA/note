/**
 * **The legacy build, not the modern one**, which is the same choice `blobs/extract.ts` makes on the
 * server and for the same reason: pdf.js's modern bundle is written against whatever the newest
 * browsers have, and this one has to run in Electron's Chromium as well as in a browser.
 *
 * pdf.js 6.2 calls `Map.prototype.getOrInsertComputed` — a 2025 addition to the language that Chrome
 * has and the Chromium inside Electron 38 does not. Every page therefore failed to rasterise with
 * `this[#t].getOrInsertComputed is not a function`, and the desktop app drew a column of blank white
 * page boxes at the right size with nothing on them. A person on a browser a few versions behind saw
 * the same thing. The legacy bundle is pdf.js's own answer to this: it is the same code transpiled,
 * carrying the core-js polyfills for exactly these methods, and it costs 100 kB in a chunk that is
 * already a megabyte and a half of parser.
 *
 * A hand-written polyfill for the one method would be smaller and would fix precisely the feature we
 * happened to trip over — and the next release of pdf.js would reach for the next new builtin, with
 * the same silent symptom. The version of this file that names an environment is the one to keep.
 */
import {
    TextLayer,
    getDocument,
    type PDFDocumentProxy,
    type PDFPageProxy,
    type PageViewport,
    type RenderTask
} from "pdfjs-dist/legacy/build/pdf.mjs";
import { WorkerMessageHandler } from "pdfjs-dist/legacy/build/pdf.worker.min.mjs";
import jbig2Wasm from "pdfjs-dist/wasm/jbig2.wasm?url";
import openjpegWasm from "pdfjs-dist/wasm/openjpeg.wasm?url";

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
 * The image decoders pdf.js no longer carries in its parser, by the name it asks for them.
 *
 * Since v5 a JBIG2 image (what nearly every scanner writes for black-and-white text) and a JPEG 2000
 * image are decoded by WebAssembly that pdf.js fetches on first use, from a directory named by the
 * `wasmUrl` option. Nothing here passed one, so pdf.js warned "Ensure that the `wasmUrl` API
 * parameter is provided", tried its JS fallback at the URL `null` + `jbig2_nowasm_fallback.js`,
 * failed that too, and dropped the image. A scanned letter opened as blank pages, or as the few
 * lines that happened to be real text with the rest of the page missing.
 *
 * A directory is the one thing this bundle cannot name, for the reason the worker comment above
 * gives, and the files are hashed besides. So the bytes are handed over through pdf.js's own
 * `BinaryDataFactory` hook instead, and each file comes from a `?url` import. With the relative
 * `base` every plugin builds with, Vite emits that as `new URL(…, import.meta.url)`: the asset proxy
 * online, and a file the desktop's offline copy keeps because it is in `dist` (ADR 0041). A decoder is
 * fetched only when a page has such an image, and then once.
 *
 * ICC colour (`qcms_bg.wasm`) is left out on purpose. pdf.js loads that one with a synchronous fetch
 * of `wasmUrl` + a fixed name, which a hashed file cannot answer, and without it a page draws its
 * colours through the profile's alternate space, which is close enough to be unnoticeable.
 */
const decoders: Record<string, string> = { "jbig2.wasm": jbig2Wasm, "openjpeg.wasm": openjpegWasm };

class BundledBinaryData {
    async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
        const url = kind === "wasmUrl" ? decoders[filename] : undefined;
        if (!url) {
            // CMaps and standard-font data were never available either (`useSystemFonts` covers the
            // fonts); saying which file was asked for is more use than pdf.js's generic message.
            throw new Error(`The PDF viewer does not bundle ${filename} (${kind})`);
        }
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error(`Loading ${filename} for the PDF viewer answered ${response.status}`);
        }
        return new Uint8Array(await response.arrayBuffer());
    }
}

/**
 * Opens a document from bytes already fetched through the platform.
 *
 * The buffer is copied because pdf.js takes ownership of what it is given — the same `ArrayBuffer`
 * cannot be handed to a second `getDocument`, and a viewer that re-opens after a zoom would otherwise
 * fail on a detached buffer.
 */
export async function openPdf(bytes: ArrayBuffer): Promise<PDFDocumentProxy> {
    return getDocument({ data: new Uint8Array(bytes.slice(0)), BinaryDataFactory: BundledBinaryData }).promise;
}
