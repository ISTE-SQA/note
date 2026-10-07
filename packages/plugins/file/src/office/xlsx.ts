import { XlsxViewer } from "@silurus/ooxml/xlsx";
import { serve } from "./runtime";

/** A workbook, with its sheet tabs (ADR 0225). Runs in the sandbox; see `runtime.ts`. */
serve(async ({ host, bytes, options }) => {
    const viewer = new XlsxViewer(host, options);
    await viewer.load(bytes);
    return viewer;
});
