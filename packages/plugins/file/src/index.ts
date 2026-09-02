import FileExport from "./views/FileExport.vue";
import FileView from "./views/FileView.vue";
import { readerFor, whenReader } from "./lib/readers";
import "./style.css";
import { manifest } from "../manifest";
import { isPdf, readFileConfig } from "./lib/config";
import { createFileContainer, fileFromArgs, parentFromArgs } from "./lib/upload";
import type { ContainerSearchHit, ContainerSearchRequest, ContainerTypeImpl, NotePlugin } from "@note/plugin-api";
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
     * Every format gets the same component: an image, or the PDF's first page. What the render service
     * is about to emit is its business, and a plugin guessing at a page size it cannot see would only
     * be wrong more expensively.
     */
    async toExportable(): Promise<Component> {
        return FileExport;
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
