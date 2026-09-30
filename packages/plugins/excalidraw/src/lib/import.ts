import { decodeDataUrl, extensionFor } from "./files.js";
import { writeBackground, writeElements, writeFile, type StoredElement } from "./scene.js";
import type { ContainerContext } from "@note/plugin-api";

/**
 * An `.excalidraw` file — saved from excalidraw.com or from Excalidraw anywhere else — as this
 * drawing's scene (the manifest's `imports`).
 *
 * **Read by Excalidraw, not by us.** `loadFromBlob` is what excalidraw.com opens a file with, and it
 * does the two things a parser of our own would get wrong: it migrates a scene written by an older
 * version, and it gives every element a fractional index. A file from before 0.17 has none, and
 * `readElements` sorts an element without one to the top — every shape in the drawing would come in
 * with its z-order scrambled. It throws on a file that is not a scene, which is what the shell wants:
 * the file is then kept as a file.
 *
 * **Pictures go to object storage**, the same as a picture dropped on the canvas (`files.ts`): a file
 * carries them as base64 data URLs, and those have no place in a document every peer holds in memory.
 * Only the pictures an element still shows are stored — a scene keeps the ones that were deleted too.
 *
 * Tombstones are left behind. They are how a peer that was offline learns an element went, and this
 * drawing has never had a peer; importing them would carry somebody else's undo history into it.
 */
export async function importDrawing(file: File, ctx: ContainerContext): Promise<void> {
    const { loadFromBlob } = await import("@excalidraw/excalidraw");
    const scene = await loadFromBlob(file, null, null);
    const elements = scene.elements.filter((element) => !element.isDeleted) as unknown as StoredElement[];
    const shown = new Set(elements.flatMap((element) => (typeof element.fileId === "string" ? [element.fileId] : [])));

    const handle = await ctx.document(ctx.containerId);
    await handle.ready;
    for (const [fileId, picture] of Object.entries(scene.files)) {
        if (!shown.has(fileId)) {
            continue;
        }
        const bytes = decodeDataUrl(picture.dataURL, picture.mimeType);
        const uploaded = await ctx.blobs.upload(
            ctx.containerId,
            new File([bytes], `${fileId}${extensionFor(picture.mimeType)}`, { type: picture.mimeType }),
            { role: "image" }
        );
        writeFile(handle.doc, fileId, { blobId: uploaded.id, mimeType: picture.mimeType });
    }
    writeElements(handle.doc, elements, new Map());
    // White is excalidraw.com's canvas when nobody chose one, and here that is "match the theme": a
    // white canvas is a white rectangle in the dark theme. Any other colour was somebody's choice.
    const background = scene.appState.viewBackgroundColor.toLowerCase();
    if (background && background !== "#ffffff" && background !== "#fff") {
        writeBackground(handle.doc, background);
    }
    handle.doc.commit();
}
