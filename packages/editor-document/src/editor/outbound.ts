import { findEmbeds, stripWidths } from "@note/editor-model";
import type { ContainerContext } from "@note/plugin-api";
import type { ExportFormat } from "@note/protocol";

/**
 * What happens to an embedded container when the text it is in **leaves this product** (§7.6, §7.7).
 *
 * A message is markdown, and an embed is not text at all: `!embed[<uuid>]` means "render this
 * container here", which nothing outside Note can do. Both integrations answer it the same way and
 * D13 is the reason — the container is **rendered to a picture** and attached. The picture is the
 * record of what was sent; by tomorrow it and the container will differ, which is exactly what a sent
 * message means.
 *
 * **Nothing carries a link to this instance.** It used to: every embed became `[Title](https://…/c/…)`
 * beside its attachment. The recipient is somebody on a chat server or at a mail address — they have
 * no account here, and a URL into a product they have never heard of is noise in their message at
 * best. So an embed leaves as its picture and nothing else, and a *reference* — which is a link by
 * definition (ADR 0012), and never an attachment — leaves as the container's title in plain text, so
 * the sentence it was written into still reads.
 *
 * What the copy *inside* Note shows is a separate question with a better answer than a URL: the bytes
 * that came back are the same bytes, so they are the same blob, and the blob still knows which
 * container it was exported from (`BlobApi.exportedFrom`). The reader draws the container.
 *
 * The rendering is the platform's (`ctx.exports.render`), and so is the storage: the bytes come back
 * as a blob and are uploaded again **against the container that is sending**, because a plugin
 * service may only reach containers of the types it declares (ADR 0010) and the chat service can no
 * more read a blob hanging off somebody's *document* than it can read the document. The person
 * sending can read both, so the round trip happens here, in their browser.
 */

/** How the caller names a container: what to call it, and where it lives. */
export interface ContainerLabel {
    title: string;
    url: string;
}

export interface OutboundAttachment {
    /** The container the file is stored against — always the one that is sending. */
    containerId: string;
    filename: string;
    contentType: string;
    /** The blob, for a caller that hands ids to its service. */
    blobId: string;
    /** The `file` container holding it, when the caller asked for one. */
    fileId?: string;
}

export interface Outbound {
    /** The markdown to send: every embed replaced by a link to what it pointed at. */
    text: string;
    /** One per embed, in the order they appeared. Empty when the draft had only references. */
    attachments: OutboundAttachment[];
}

export interface ExportOptions {
    /**
     * Where the rendered files are stored — the room a message is going to, the draft a mail is being
     * written in. Never the embedded container: the recipient's copy belongs to what is sending it.
     */
    storeIn: string;
    /**
     * `png` for chat, where every client previews a picture inline and none previews a document.
     * A mail carrying a page of a report may prefer `pdf`.
     */
    format?: ExportFormat;
    /**
     * Also create a `file` container for each rendered picture, and report its id.
     *
     * Mail needs it: `send` takes attachment *containers*, because the service reads their bytes
     * server-side rather than making the browser upload a 20MB forward twice. Chat does not — it
     * hands the blob id straight to RocketChat's upload.
     */
    asFiles?: boolean;
    /** Called before each render, so a composer can say which one it is waiting on. */
    onProgress?(label: string): void;
}

/**
 * The other direction: which of these attachments are **exports of containers in here**.
 *
 * The counterpart of {@link exportEmbeds}, and the reason nothing has to be written into the message
 * text. A picture that left as the export of a diagram comes back through the mirror as the same
 * bytes, so it is the same blob (they are content-addressed), and the blob still carries the `export`
 * reference the render wrote. Asking the platform is therefore enough to know that this file *is* that
 * diagram — a fact no mirror can lose and no recipient's client can strip.
 *
 * What comes back is only what the caller may read: the platform answers `null` for a source that
 * exists and is not theirs, which is the case where the file is all they should see anyway.
 *
 * Failures are answers here, not errors. One attachment the platform cannot trace must not stop a
 * message being drawn — a mail with fifteen images in it would be gambling the whole body on the
 * fifteenth request.
 */
export async function exportSources(
    ctx: ContainerContext,
    files: readonly { id: string; blobId: string }[]
): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    await Promise.all(
        files
            .filter((file) => file.blobId)
            .map(async (file) => {
                try {
                    const source = await ctx.blobs.exportedFrom(file.blobId, file.id);
                    if (source) {
                        found.set(file.id, source);
                    }
                } catch {
                    // Not traceable. It is a file, which is what it looks like.
                }
            })
    );
    return found;
}

/** Where a container lives, as a URL somebody outside this product can follow. */
export function containerUrl(containerId: string): string {
    return `${window.location.origin}/c/${containerId}`;
}

/**
 * What to call each container the draft points at.
 *
 * Resolved before anything is rewritten, because a title is a request and the rewriting is not. A
 * container that cannot be read — deleted, or somebody else's — still gets a link, labelled with what
 * we know: the alternative is refusing to send a message because one word in it is stale.
 */
export async function labelEmbeds(ctx: ContainerContext, markdown: string): Promise<Map<string, ContainerLabel>> {
    const ids = [...new Set(findEmbeds(markdown).map((embed) => embed.ref.containerId))];
    const entries = await Promise.all(
        ids.map(async (id): Promise<[string, ContainerLabel]> => {
            const url = containerUrl(id);
            try {
                const container = await ctx.containers.get(id);
                return [id, { title: container.title || "Untitled", url }];
            } catch {
                return [id, { title: "A page in Note", url }];
            }
        })
    );
    return new Map(entries);
}

/** A filename a mail server and a chat client will both accept. */
function filenameFor(title: string, format: ExportFormat): string {
    const stem = title.replace(/[/\\?%*:|"<>]/g, "-").slice(0, 80) || "Attachment";
    return `${stem}.${format}`;
}

/**
 * Turns a draft into what actually goes out: the text with links in place of embeds, and one rendered
 * file per embed.
 *
 * Pure functions cannot do this — a title is a request, a render is a job, and an upload is bytes —
 * so this is the async half, and the syntax conversion each integration needs on top of it stays in
 * that integration (RocketChat's dialect is not markdown; SMTP's is).
 */
export async function exportEmbeds(ctx: ContainerContext, markdown: string, options: ExportOptions): Promise<Outbound> {
    const format = options.format ?? "png";
    const labels = await labelEmbeds(ctx, markdown);
    const embeds = findEmbeds(markdown);

    let text = markdown;
    // From the end, so each replacement leaves every earlier offset valid.
    for (const embed of [...embeds].reverse()) {
        const label = labels.get(embed.ref.containerId) ?? { title: "A page in Note", url: "" };
        // An embed goes out as its attachment and leaves nothing behind in the text: the picture is
        // directly below the words, and a filename repeated as a caption is a caption for a reader who
        // can already see the file. A reference is a word in a sentence, so it stays a word.
        const replacement = embed.ref.mode === "embed" ? "" : label.title;
        text = `${text.slice(0, embed.from)}${replacement}${text.slice(embed.to)}`;
    }
    // A line that held nothing but an embed is now an empty line; two of them in a row are a gap in
    // the message that nobody typed.
    text = text.replace(/\n{3,}/g, "\n\n").trim();
    // And a picture leaves at whatever width the recipient's client draws it. `{width=40}` is this
    // dialect's, not markdown's (`options.ts`), so anywhere else it is four visible words of
    // punctuation under a photograph — the same reason nothing else about this instance travels.
    text = stripWidths(text);

    const attachments: OutboundAttachment[] = [];
    for (const embed of embeds) {
        if (embed.ref.mode !== "embed") {
            continue;
        }
        const containerId = embed.ref.containerId;
        const title = labels.get(containerId)?.title ?? "Attachment";
        const filename = filenameFor(title, format);
        options.onProgress?.(title);

        const rendered = await ctx.exports.render(containerId, { format });
        const bytes = await ctx.blobs.bytes(rendered.blobId, containerId);
        const file = new File([bytes], filename, { type: rendered.contentType });

        if (options.asFiles) {
            // A container of its own, because that is what an attachment is everywhere else in this
            // product — and because the sending service is given ids and reads the bytes itself.
            const holder = await ctx.containers.create({
                type: "file",
                parentId: options.storeIn,
                title: filename
            });
            const stored = await ctx.blobs.upload(holder.id, file, { role: "outbound" });
            await ctx.containers.update(holder.id, {
                config: {
                    blobId: stored.id,
                    filename,
                    contentType: rendered.contentType,
                    size: bytes.byteLength
                }
            });
            attachments.push({
                containerId: holder.id,
                fileId: holder.id,
                blobId: stored.id,
                filename,
                contentType: rendered.contentType
            });
            continue;
        }

        // The platform deduplicates by digest, so the picture exists once however many times it is
        // sent, whichever container it is reached through.
        const stored = await ctx.blobs.upload(options.storeIn, file, { role: "outbound" });
        attachments.push({
            containerId: options.storeIn,
            blobId: stored.id,
            filename,
            contentType: rendered.contentType
        });
    }

    return { text, attachments };
}
