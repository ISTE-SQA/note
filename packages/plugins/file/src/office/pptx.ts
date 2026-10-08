import { PptxScrollViewer } from "@silurus/ooxml/pptx";
import { withPinch } from "./pinch";
import { serve } from "./runtime";

/**
 * A presentation, slide under slide (ADR 0225). Runs in the sandbox; see `runtime.ts`. No media
 * playback: an embedded video is one more decoder fed by the file, for a preview.
 */
serve(async ({ host, bytes, options }) => {
    const viewer = new PptxScrollViewer(host, {
        ...options,
        enableZoom: true,
        refitOnResize: true,
        enableMediaPlayback: false
    });
    await viewer.load(bytes);
    return withPinch(host, viewer);
});
