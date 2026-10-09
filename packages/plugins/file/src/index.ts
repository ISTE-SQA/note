import FileExport from "./views/FileExport.vue";
import FileView from "./views/FileView.vue";
import { readerFor, whenReader } from "./lib/readers";
import "./style.css";
import { manifest } from "../manifest";
import { extensionOf, isImage, isPdf, isVideo, readFileConfig } from "./lib/config";
import { createFileContainer, fileFromArgs, parentFromArgs } from "./lib/upload";
import type { ContainerSearchHit, ContainerSearchRequest, ContainerTypeImpl, NotePlugin } from "@note/plugin-api";
import { defaultExportOffers, type ExportOffer } from "@note/protocol";
import type { Component } from "vue";

/**
 * The file container type (`Note.md` §7.2) — one uploaded file, viewed in the browser.
 *
 * The bundle imports Vue for its types only; the build rewrites it to the shell's instance (ADR 0004),
 * because two Vue runtimes cannot patch each other's VNodes. `pdfjs-dist` *is* bundled, worker
 * included — see `pdf.ts` for why it runs on the main thread.
 */
/**
 * Whether this view will have a reader to search with, once it has finished loading: a PDF, shown in
 * full. A preview registers none (`PdfViewer`), and nothing that is not a PDF ever does.
 */
function expectsReader(ctx: Parameters<NonNullable<ContainerTypeImpl["search"]>>[0]): boolean {
    const config = readFileConfig(ctx.container.value);
    return ctx.mode === "full" && config !== undefined && isPdf(config.contentType);
}

const INLINE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** Wider than any mail client's reading pane; the picture scales down from here. */
const MAX_INLINE_WIDTH = 640;

function escapeAttribute(value: string): string {
    return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const file: ContainerTypeImpl = {
    type: "file",

    /**
     * One component for every mode. It reads `ctx.mode`: `full` is the viewer and, before anything has
     * been uploaded, the drop zone; `embed` is the same preview with no chrome; `sidebar` is one line.
     */
    render(): Component {
        return FileView;
    },

    /**
     * **A picture pasted into a page is not a file embedded in one** (§7.1).
     *
     * Everything else this type holds is a thing with a life of its own — a contract, a scan, an
     * archive — and the card around it is the sentence that says so: here is a file, it is called
     * this, it lives there. A screenshot pasted into a document is none of that. It was made by the
     * gesture that put it there, it is filed under the page, it appears nowhere else, and a frame
     * with a caption strip naming it "Pasted image 2026-09-21 14.02.11.png, in this document" is
     * chrome around something the reader can already see. So: no card, the size of the picture, and
     * the handles a picture wants.
     *
     * Both halves have to be true. `contained` is the instance half — the same picture embedded on a
     * *second* page is a file that lives elsewhere, and the card is how the reader is told so — and
     * it is the host's answer, because where a thing is filed relative to where it is drawn is not
     * something this plugin can see. An image is the type half: a PDF has pages and a zip has
     * nothing to draw, and neither of them is a picture whose proportions mean anything.
     *
     * `natural`, and not `measure`, because a picture *is* finished at its own width: given the
     * page it would either sit in the corner of an empty box or be blown up past its own resolution.
     * The person dragging the handle still has the last word (`EmbedRef.width`), and past that width
     * the picture does fill what it is given — see `FileView`'s `--note-embed-inline-size`.
     *
     * **A video is a picture that moves**, and gets the same answer for the same reasons: a clip
     * recorded and dropped into a page is part of the page, its proportions are fixed, and the
     * player's own controls are all the chrome it needs.
     */
    embedShape({ container, contained }) {
        const config = readFileConfig(container);
        if (!contained || !config || !(isImage(config.contentType) || isVideo(config.contentType, config.filename))) {
            return undefined;
        }
        return { chrome: "none", size: "natural", keepsAspect: true };
    },

    /**
     * `Ctrl+F` inside a PDF: every occurrence, with the words around it (ADR 0059).
     *
     * The platform's index cannot answer this and the reason is worth stating, because it looks as
     * though it could: the extraction pipeline *does* put a PDF's whole text in the index (see
     * `toText` below). But the index holds one row per container, so the most it can say is that this
     * file matched — once — and what somebody pressing `Ctrl+F` in a reader wants is *where*, on which
     * page, and how many. Only the reader knows that, because only the reader has the page geometry
     * to box the hit on.
     *
     * Non-PDF files yield nothing and say why through {@link emptyMessage}. A PDF whose reader has
     * not arrived yet is waited for — see {@link whenReader} — because `Ctrl+F` a moment after opening
     * a file is the most ordinary thing in the world, and "nothing" was the wrong answer to it.
     */
    async *search(ctx, request: ContainerSearchRequest): AsyncGenerator<ContainerSearchHit> {
        const reader = expectsReader(ctx) ? await whenReader(ctx, request.signal) : readerFor(ctx);
        if (!reader) {
            return;
        }
        const container = ctx.container.value;
        for (const match of await reader.find(request.query, request.signal)) {
            if (request.signal.aborted) {
                return;
            }
            yield {
                // The page and the ordinal on it, which is what `reveal` is given back. Stable while
                // the query is, which is all a result list needs.
                id: `${ctx.containerId}#${match.page}:${match.local}`,
                containerId: ctx.containerId,
                type: container.type,
                // A hit in a reader is a place, and the place a reader navigates by is the page. The
                // file's own name is in the tab strip, on screen, already.
                title: `Page ${match.page}`,
                icon: container.icon,
                snippet: match.snippet,
                locator: { page: match.page, local: match.local }
            };
        }
    },

    /** Boxes the match and brings its page in. `false` once the document underneath has changed. */
    reveal(ctx, hit) {
        const locator = hit.locator as { page?: number; local?: number } | undefined;
        if (typeof locator?.page !== "number" || typeof locator.local !== "number") {
            return false;
        }
        return readerFor(ctx)?.reveal(locator.page, locator.local) ?? false;
    },

    /**
     * Why there was nothing, when "nothing matches" would be the wrong conclusion to draw.
     *
     * Two cases, and they are different sentences. A **scan** has no text layer at all, so every
     * search in it comes back empty and a reader told "nothing matches" would conclude the words are
     * not in the document. Anything that is **not a PDF** has no reader here to search with, which is
     * a limit of this plugin rather than a fact about the file.
     */
    emptyMessage(ctx) {
        const reader = readerFor(ctx);
        if (!reader) {
            return expectsReader(ctx)
                ? "This PDF has not finished loading, so nothing in it could be searched yet."
                : "Only PDFs can be searched inside for now.";
        }
        return reader.hasText() === false
            ? "This PDF is a scan with no text in it, so there is nothing to search."
            : undefined;
    },

    /**
     * The text projection (§5).
     *
     * It is the file name and the content type, and that is not a stub — it is the honest answer. The
     * *platform* extracts text from a blob (ADR 0005: the job that verifies the digest queues the
     * extraction, and the result is stored on the blob so ten containers referencing one PDF extract
     * it once). That text goes to the search index directly and is never handed to a plugin, so
     * re-extracting it here would mean bundling a second PDF text extractor to produce a worse copy of
     * something the index already has — and would return the same words twice for one search.
     */
    async toText(ctx) {
        const config = readFileConfig(ctx.container.value);
        if (!config) {
            return ctx.container.value.title;
        }
        return `${config.filename}\n${config.contentType}`;
    },

    /**
     * **A file exports as itself, first.**
     *
     * It did not, and that was the clearest case in the product of an export being a plausible file
     * that is not a copy of the thing: embedding a PDF in a mail attached a *photograph of its first
     * page*, and a spreadsheet or a zip — which the viewer draws as a typed card with a download
     * button on it — attached a picture of that card. Nothing in the pipeline was broken; the pipeline
     * had one answer and it was the wrong one here (§5.2).
     *
     * The offer is a question about **this container** and not about the type, which is the reason
     * `exportFormats` is a function: what a file's own content type is depends on what somebody
     * uploaded, and until they have, there is nothing to offer but a picture of the empty drop zone.
     *
     * The print and the picture stay, second and third, because they are still what a destination that
     * only takes images should get — and because the round trip is free: the platform stores blobs by
     * digest, so a file exported as itself resolves to the blob it already was.
     */
    async exportFormats(ctx): Promise<ExportOffer[]> {
        const config = readFileConfig(ctx.container.value);
        if (!config) {
            return [...defaultExportOffers];
        }
        const own: ExportOffer = {
            mimeType: config.contentType,
            via: "type",
            extension: extensionOf(config.filename) ?? "bin",
            label: "The original file"
        };
        // A picture already offers its own type as the first entry; listing `image/png` twice would
        // put the same thing on the menu under two names, one of which is a re-encode of the other.
        return [own, ...defaultExportOffers.filter((offer) => offer.mimeType !== config.contentType)];
    },

    /**
     * The bytes that were uploaded, unchanged. The one format this type answers for itself, and the
     * whole implementation, because the platform already holds the file.
     */
    async toExportBytes(ctx): Promise<Blob> {
        const config = readFileConfig(ctx.container.value);
        if (!config) {
            throw new Error("There is no file here yet");
        }
        const bytes = await ctx.blobs.bytes(config.blobId, ctx.containerId);
        return new Blob([bytes], { type: config.contentType });
    },

    /**
     * Every rendered format gets the same component: an image, or the PDF's first page. What the
     * render service is about to emit is its business, and a plugin guessing at a page size it cannot
     * see would only be wrong more expensively.
     */
    async toExportable(): Promise<Component> {
        return FileExport;
    },

    /**
     * A picture is shown where it was embedded, in a mail, rather than attached below it (ADR 0050).
     *
     * Only the raster types every mail client draws. An SVG is a document that can carry script and
     * half the clients refuse it; a PDF or a zip is not a picture. Those answer nothing and are
     * attached as themselves, exactly as before.
     */
    async toMessage(ctx) {
        const config = readFileConfig(ctx.container.value);
        if (!config || !INLINE_IMAGE_TYPES.has(config.contentType)) {
            return undefined;
        }
        const cid = `${ctx.containerId}@note`;
        // `width` as well as `max-width`, because Outlook ignores the CSS and draws a screenshot at its
        // full pixel width otherwise.
        const width = config.width ? ` width="${Math.min(config.width, MAX_INLINE_WIDTH)}"` : "";
        return {
            html: `<img src="cid:${cid}" alt="${escapeAttribute(config.filename)}"${width} style="max-width:100%;height:auto">`,
            text: "",
            files: [{ cid, blobId: config.blobId, filename: config.filename, contentType: config.contentType }]
        };
    },

    actions: [
        {
            id: "file.markSafe",
            label: "Mark this file safe",
            icon: "shield-check",
            requires: "edit",
            /**
             * Hidden rather than disabled for a file that is already safe. The flag lives on the blob,
             * so this asks the platform rather than reading the container.
             */
            async available(ctx) {
                const config = readFileConfig(ctx.container.value);
                if (!config) {
                    return false;
                }
                try {
                    const blob = await ctx.blobs.get(config.blobId, ctx.containerId);
                    return blob.safety === "unsafe";
                } catch {
                    return false;
                }
            },
            async run(ctx) {
                const config = readFileConfig(ctx.container.value);
                if (!config) {
                    return;
                }
                // The flag travels with the bytes, not with the container: marking this safe marks it
                // safe everywhere those exact bytes appear, which is what "I have looked at this file"
                // is supposed to mean (§3.4).
                await ctx.blobs.setSafety(config.blobId, ctx.containerId, "safe");
                ctx.ui.toast(`${config.filename} is marked safe`, { kind: "success" });
            }
        }
    ],

    capabilities: [
        {
            ...manifest.containerTypes[0].capabilities[0],
            /**
             * Bytes in, a file container out (§2.5).
             *
             * The shell's sidebar calls this when external files are dropped onto a tree row, and a
             * mail plugin will call it when somebody saves an attachment. Neither of them knows that
             * this plugin exists — they ask the platform for `file.create` by name and get `undefined`
             * if nothing provides it.
             *
             * The platform routes a capability call by `args.containerId`, so the *parent* is what the
             * caller names there; `parentId` is accepted as an alias for callers who find that
             * clearer.
             */
            async invoke(args, ctx) {
                return createFileContainer(ctx, parentFromArgs(args, ctx), fileFromArgs(args, ctx.log));
            }
        }
    ]
};

const plugin: NotePlugin = {
    id: manifest.id,
    containerTypes: [file]
};

export default plugin;
