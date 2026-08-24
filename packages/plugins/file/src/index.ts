import FileExport from "./views/FileExport.vue";
import FileView from "./views/FileView.vue";
import "./style.css";
import { manifest } from "../manifest";
import { readFileConfig } from "./lib/config";
import { createFileContainer, fileFromArgs, parentFromArgs } from "./lib/upload";
import type { ContainerTypeImpl, NotePlugin } from "@note/plugin-api";
import type { Component } from "vue";

/**
 * The file container type (`Note.md` §7.2) — one uploaded file, viewed in the browser.
 *
 * The bundle imports Vue for its types only; the build rewrites it to the shell's instance (ADR 0004),
 * because two Vue runtimes cannot patch each other's VNodes. `pdfjs-dist` *is* bundled, worker
 * included — see `pdf.ts` for why it runs on the main thread.
 */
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
