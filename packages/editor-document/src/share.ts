import { encodeEmbed } from "@note/editor-model";
import type { ContainerContext, SharedContent } from "@note/plugin-api";
import { CONTENT } from "./editor/collab.js";

/**
 * Puts something shared from another app at the end of a document: the text as a paragraph, and each
 * file as a file container under `storeIn` (the document itself, unless said otherwise) embedded
 * below it — the same thing a picture pasted into the page becomes (2026-09-25).
 *
 * The one implementation of "a share lands in a text" for every type whose body is a document: a
 * page, a mail draft, a chat draft. A draft's send already exports its embeds as attachments, so a
 * shared picture in a mail is an attachment by the time it leaves, and a shared file in a room is
 * uploaded with the message.
 *
 * Written to the document's CRDT rather than through an editor, because nothing is on screen when it
 * runs. An editor open on the same text draws it like any other change that was not its own.
 */
export async function writeShared(
    ctx: ContainerContext,
    documentId: string,
    content: SharedContent,
    options: { storeIn?: string } = {}
): Promise<void> {
    const embeds: string[] = [];
    if (content.files.length > 0) {
        const capability = await ctx.capabilities.get("file.create");
        if (!capability) {
            throw new Error("No installed plugin can store a file.");
        }
        const parentId = options.storeIn ?? documentId;
        for (const file of content.files) {
            const result = (await capability.invoke({
                containerId: parentId,
                parentId,
                name: file.name,
                type: file.type,
                bytes: file
            })) as { containerId?: string } | undefined;
            if (result?.containerId) {
                embeds.push(encodeEmbed({ containerId: result.containerId, mode: "embed" }));
            }
        }
    }
    const blocks = [content.text.trim(), ...embeds].filter(Boolean);
    if (blocks.length === 0) {
        return;
    }
    const handle = await ctx.document(documentId);
    await handle.ready;
    const text = handle.doc.getText(CONTENT);
    const current = text.toString();
    const separator =
        current.trim() === "" ? "" : current.endsWith("\n\n") ? "" : current.endsWith("\n") ? "\n" : "\n\n";
    text.insert(current.length, `${separator}${blocks.join("\n\n")}\n`);
    handle.doc.commit();
}
