import { DocxScrollViewer } from "@silurus/ooxml/docx";
import { withPinch } from "./pinch";
import { serve } from "./runtime";

/** A Word document, page under page (ADR 0225). Runs in the sandbox; see `runtime.ts`. */
serve(async ({ host, bytes, options }) => {
    const viewer = new DocxScrollViewer(host, { ...options, enableZoom: true, refitOnResize: true });
    await viewer.load(bytes);
    return withPinch(host, viewer);
});
