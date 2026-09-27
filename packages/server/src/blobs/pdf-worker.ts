import { parentPort, workerData } from "node:worker_threads";

/**
 * The body of a PDF text extraction, run on a worker thread by `extract.ts`.
 *
 * pdf.js has no real worker under Node — it runs its parser on the calling thread behind a "fake
 * worker" — so in the API process a PDF was parsed on the one event loop every request and socket
 * shares. Measured on 2026-09-27, a 50-page PDF held that loop for a second. Here it holds only this
 * thread, and the parent can put a ceiling on its heap and its time, which the main thread could not
 * have for a file nobody has vetted.
 *
 * Deliberately free of relative imports: under `tsx` and vitest this file is loaded as `.ts` by a
 * fresh thread, and the fewer resolution rules that has to agree on, the better.
 */

const bytes = workerData as Uint8Array;

/**
 * The legacy build is the one that runs outside a browser; the default entry point assumes DOM APIs
 * Node does not have.
 */
const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
const task = pdfjs.getDocument({
    data: bytes,
    // None of this is needed for text, and each one is a way for a document nobody has vetted to reach
    // further than reading it should: no font faces, no system font lookups, no fetch for standard font
    // data. `verbosity` silences pdfjs's own console writes, which would otherwise bypass the logger.
    disableFontFace: true,
    useSystemFonts: false,
    useWorkerFetch: false,
    verbosity: 0
});
try {
    const doc = await task.promise;
    const pages: string[] = [];
    for (let number = 1; number <= doc.numPages; number += 1) {
        const page = await doc.getPage(number);
        let text = "";
        for (const item of (await page.getTextContent()).items) {
            // The other kind of item is a marked-content boundary, which carries no glyphs.
            if ("str" in item) {
                text += item.hasEOL ? `${item.str}\n` : item.str;
            }
        }
        pages.push(text.trim());
        page.cleanup();
    }
    parentPort!.postMessage(
        pages
            .filter((page) => page.length > 0)
            .join("\n\n")
            .trim()
    );
} finally {
    await task.destroy();
}
