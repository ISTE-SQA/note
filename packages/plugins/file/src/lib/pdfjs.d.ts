/**
 * `pdfjs-dist` ships types for its main entry but not for the worker bundle, which is a build artefact
 * rather than an API. All this plugin wants from it is the one export pdf.js looks for on
 * `globalThis.pdfjsWorker`, and it never calls it — so an opaque type is the accurate one.
 */
declare module "pdfjs-dist/legacy/build/pdf.worker.min.mjs" {
    export const WorkerMessageHandler: unknown;
}
