/**
 * The frame's half of an Office preview (ADR 0225).
 *
 * This runs inside the shell's sandbox (`/sandbox/frame.html`): an opaque origin, a policy with no
 * network in it, and a port to the component that framed it as its only way out. Each format's entry
 * (`docx.ts`, `pptx.ts`, `xlsx.ts`) is bundled on its own, as a classic script, because that is what
 * a document with no origin can load from the shell's without anybody adding CORS headers — and it
 * keeps the two renderers a document does not need out of the frame altogether.
 *
 * ## What crosses the port
 *
 * In, once: the file's bytes and the parser's WebAssembly. The parser is not fetched from in here —
 * nothing in here can fetch anything — so the component reads it beside its own bundle and hands it
 * over, and it reaches the library as a `data:` URL, which the library decodes without a request.
 *
 * Out: `booted`, then `shown` or `failed` with a sentence. Nothing the component acts on beyond
 * drawing that sentence, which is the point: whatever a hostile file did to the renderer, the most
 * it can tell the page is a string to show as text.
 */

import { drawScrollbars, installScrollbarStyle } from "./scrollbars";

/** What a format's entry is handed: an empty element filling the frame, and the library's options. */
export interface Viewing {
    host: HTMLElement;
    bytes: ArrayBuffer;
    options: ViewerOptions;
}

/**
 * The options every format is opened with. Spelled out once, here, because each is a decision.
 *
 * - **No hyperlinks.** A click on one would be `window.open` of whatever the file says; the frame
 *   has no `allow-popups` anyway, so it would be a dead click rather than a way out.
 * - **No Google Fonts.** The library's only network feature, off by default, and refused by the
 *   policy regardless. Office's fonts fall back to the reader's own.
 * - **Tighter archive limits** than the library's: the frame shares a process with the page, and a
 *   zip that inflates to a quarter of a gigabyte freezes the tab whoever's sandbox it is in.
 */
export interface ViewerOptions {
    wasmUrl: string;
    useGoogleFonts: false;
    enableHyperlinks: false;
    resourceLimits: { maxArchiveEntryBytes: number; maxTotalInflatedBytes: number; maxArchiveEntries: number };
    background: string;
}

export interface Shown {
    destroy(): void;
}

const MiB = 1024 * 1024;

/**
 * Runs a viewer inside the office sandbox: draws the scrollbars, listens on the port the frame was
 * given, and opens what it is asked to show with `open`. Does nothing outside the sandbox.
 */
export function serve(open: (viewing: Viewing) => Promise<Shown>): void {
    const port = (globalThis as { noteSandbox?: { port?: MessagePort } }).noteSandbox?.port;
    if (!port) {
        return;
    }
    installScrollbarStyle();
    const host = document.createElement("div");
    host.style.cssText = "position:absolute;inset:0;overflow:hidden";
    document.body.append(host);

    let shown: Shown | undefined;
    let bars: (() => void) | undefined;
    port.onmessage = async (event: MessageEvent<unknown>) => {
        const data = event.data as {
            type?: unknown;
            bytes?: unknown;
            wasm?: unknown;
            dark?: unknown;
            background?: unknown;
        } | null;
        if (data?.type !== "open" || !(data.bytes instanceof ArrayBuffer) || !(data.wasm instanceof ArrayBuffer)) {
            return;
        }
        bars?.();
        bars = undefined;
        shown?.destroy();
        shown = undefined;
        host.replaceChildren();
        const dark = data.dark === true;
        document.documentElement.style.colorScheme = dark ? "dark" : "light";
        try {
            shown = await open({ host, bytes: data.bytes, options: viewerOptions(data.wasm, dark, data.background) });
            // The library's scroller, with the shell's bar over it (`scrollbars.ts`).
            bars = drawScrollbars(host);
            port.postMessage({ type: "shown" });
        } catch (error) {
            port.postMessage({ type: "failed", message: describe(error) });
        }
    };
    port.postMessage({ type: "booted" });
}

/** The {@link ViewerOptions} a file is opened with, given the parser, the theme and the component's background. */
function viewerOptions(wasm: ArrayBuffer, dark: boolean, background: unknown): ViewerOptions {
    return {
        wasmUrl: dataUrl(wasm),
        useGoogleFonts: false,
        enableHyperlinks: false,
        resourceLimits: {
            maxArchiveEntryBytes: 64 * MiB,
            maxTotalInflatedBytes: 128 * MiB,
            maxArchiveEntries: 4096
        },
        // The component's choice, from the shell's theme (`OfficeViewer.vue`'s `desk`).
        background: typeof background === "string" ? background : dark ? "#1c1c1f" : "#ececee"
    };
}

/** The parser as a `data:` URL, which the library decodes itself rather than fetching. */
function dataUrl(bytes: ArrayBuffer): string {
    const view = new Uint8Array(bytes);
    let binary = "";
    // In slices: `String.fromCharCode(...view)` over two megabytes overflows the argument stack.
    for (let at = 0; at < view.length; at += 0x8000) {
        binary += String.fromCharCode(...view.subarray(at, at + 0x8000));
    }
    return `data:application/wasm;base64,${btoa(binary)}`;
}

/**
 * A sentence for the reader. By the library's error codes, which are its stable contract, and never
 * its message: that can quote the file, and the file is the one thing here nobody vouched for.
 */
function describe(error: unknown): string {
    const code = (error as { code?: unknown } | null)?.code;
    switch (code) {
        case "encrypted":
        case "invalid-password":
        case "unsupported-encryption":
            return "This file is protected with a password, so it cannot be previewed.";
        case "legacy-binary-format":
            return "This is an older Office format that cannot be previewed.";
        case "not-ooxml":
            return "This file is not a document this viewer can read.";
        case "ooxml-resource-limit":
            return "This file is too large to preview.";
        default:
            return "This file could not be previewed.";
    }
}
