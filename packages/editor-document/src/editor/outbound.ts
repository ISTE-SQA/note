import { astToHtml, findEmbeds, stripWidths, toAst, type EmbedRef } from "@note/editor-model";
import type { ContainerContext, MessagePart } from "@note/plugin-api";
import {
    acceptableExport,
    defaultExportOffers,
    exportFilename,
    negotiateExport,
    type ExportOffer
} from "@note/protocol";
import { sanitiseMessageFragment } from "./message-html.js";

/**
 * What happens to an embedded container when the text it is in **leaves this product** (§7.6, §7.7).
 *
 * A message is markdown, and an embed is not text at all: `!embed[<uuid>]` means "render this
 * container here", which nothing outside Note can do. So the container is **exported** and attached.
 * What comes out is the record of what was sent; by tomorrow it and the container will differ, which
 * is exactly what a sent message means.
 *
 * ## Which file, and who decides
 *
 * It used to be a picture, always, in both integrations — `format: "png"` written at each call site.
 * That is right for a page and a table and wrong for everything that *is* a file already: an event
 * went out as a photograph of an event card instead of an appointment the recipient's calendar could
 * open, a PDF went as a screenshot of its first page, and a diagram as a raster of a drawing that had
 * a vector form the whole time.
 *
 * The rule now has two halves and neither is here. **The container type says what it can be**, best
 * first (`ctx.exports.formatsFor`); **the caller says what the far end takes** ({@link ExportOptions.accepts}).
 * `negotiateExport` walks the first list and takes the first entry the second accepts, so the
 * behaviour falls out without either side knowing about the other: mail accepts anything and an event
 * mailed anywhere goes as iCalendar; RocketChat accepts pictures and PDFs, so the same event goes
 * there as a picture — not because a chat plugin was taught about calendars, but because that is the
 * first offer that survived the filter.
 *
 * A **person** can override it per embed, and that is the third thing: `!embed[…]{export=text/calendar}`
 * in the draft's own source, put there by the ⋯ menu on the card. It only exists on text that has not
 * been sent, which is the correct lifetime and is a property of where it is stored rather than a rule
 * anything has to enforce.
 *
 * **Nothing carries a link to this instance.** It used to: every embed became `[Title](https://…/c/…)`
 * beside its attachment. The recipient is somebody on a chat server or at a mail address — they have
 * no account here, and a URL into a product they have never heard of is noise in their message at
 * best. So an embed leaves as its file and nothing else, and a *reference* — which is a link by
 * definition (ADR 0012) — leaves as the container's title in plain text, so the sentence it was
 * written into still reads.
 *
 * **Except a reference to a file**, which leaves as that file (2026-10-15). A link to a page names
 * something the recipient can be told about; a link to a `file` names bytes the sender is handing
 * over, and "here is the contract" arriving as the word `contract.pdf` with no PDF is the message
 * failing, not the message being careful. So a referenced file is attached exactly as an embedded one
 * is — negotiated against what the far end accepts, read with the sender's own permission, stored
 * against the sender — and its name stays in the text only where it is a word in a sentence: a
 * reference on a line of its own leaves nothing behind, like an embed. A file the sender cannot read
 * is never recognised as one (its type is not known here), so it stays a title and nothing is read.
 *
 * What the copy *inside* Note shows is a separate question with a better answer than a URL: the bytes
 * that came back are the same bytes, so they are the same blob, and the blob still knows which
 * container it was exported from (`BlobApi.exportedFrom`). The reader draws the container.
 *
 * The producing is the platform's (`ctx.exports.render`), and so is the storage: the bytes come back
 * as a blob and are uploaded again **against the container that is sending**, because a plugin
 * service may only reach containers of the types it declares (ADR 0010) and the chat service can no
 * more read a blob hanging off somebody's *document* than it can read the document. The person
 * sending can read both, so the round trip happens here, in their browser.
 */

/** How the caller names a container: what to call it, and where it lives. */
export interface ContainerLabel {
    title: string;
    url: string;
    /** The container's type, when it could be read — absent for one that is gone or not the reader's. */
    type?: string;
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
    /** Set on a picture {@link Outbound.html} shows in place, as `cid:<cid>` — not an attachment. */
    cid?: string;
}

export interface Outbound {
    /** The markdown to send: every embed replaced by a link to what it pointed at. */
    text: string;
    /**
     * The body as HTML, with every container that can be written in written in where it stood. Only
     * when the caller asked for {@link ExportOptions.inline}.
     */
    html?: string;
    /**
     * One per embed and per referenced file, in the order they appeared. Empty when the draft had
     * only references to things that are not files.
     */
    attachments: OutboundAttachment[];
}

export interface ExportOptions {
    /**
     * Where the rendered files are stored — the room a message is going to, the draft a mail is being
     * written in. Never the embedded container: the recipient's copy belongs to what is sending it.
     */
    storeIn: string;
    /**
     * **What the far end will accept**, best first, with `image/*` and `*\/*` allowed.
     *
     * A statement about the destination and not about the containers: mail carries any attachment a
     * mail server will, so it says `*\/*`; RocketChat previews pictures inline and shows a PDF as a
     * download card and has no idea what an `.ics` is, so it says so. Neither has to know what types
     * exist, and a type invented tomorrow is negotiated correctly by both.
     *
     * Omitted means `image/png`, which is what both callers hard-coded before any of this existed —
     * so a caller that has not thought about it gets exactly the old behaviour rather than a
     * surprising new one.
     */
    accepts?: readonly string[];
    /**
     * What the far end **refuses**, even though `accepts` would have allowed it.
     *
     * A wildcard cannot have a hole in it, and every real upload endpoint has one: RocketChat takes
     * pictures and refuses `image/svg+xml`, because an SVG is a document that can carry script. Left
     * empty by a destination that has no such list — and by one that has not asked.
     */
    rejects?: readonly string[];
    /**
     * Also create a `file` container for each rendered picture, and report its id.
     *
     * Mail needs it: `send` takes attachment *containers*, because the service reads their bytes
     * server-side rather than making the browser upload a 20MB forward twice. Chat does not — it
     * hands the blob id straight to RocketChat's upload.
     */
    asFiles?: boolean;
    /**
     * **Write containers into the body where the type can** (ADR 0050), and report it as
     * {@link Outbound.html}.
     *
     * Mail says yes: its body is HTML, and a table is a `<table>` and a picture an `<img>` — so those
     * are written where they stood and never touch the render service. RocketChat says nothing, since
     * a room draws neither, and gets exactly what it got before. A format chosen on the card is a
     * request for a file and still wins.
     */
    inline?: boolean;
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
                return [id, { title: container.title || "Untitled", url, type: container.type }];
            } catch {
                return [id, { title: "A page in Note", url }];
            }
        })
    );
    return new Map(entries);
}

/**
 * What this container should leave as, given what the far end takes and what the person said.
 *
 * Three inputs and one answer. A **chosen** format wins outright and is not re-negotiated — somebody
 * opened the menu on this card and picked; a composer that then quietly sent something else would be
 * worse than not offering the choice. Otherwise the type's own order decides, filtered by `accepts`.
 *
 * A container whose plugin cannot be reached still gets an answer, because refusing to send a message
 * over one embed the registry could not describe is the wrong trade — it falls back to a picture,
 * which is what every embed was before any of this and is a file every destination takes.
 */
async function offerFor(
    ctx: ContainerContext,
    containerId: string,
    accepts: readonly string[],
    rejects: readonly string[],
    chosen: string | undefined
): Promise<ExportOffer> {
    let offers: readonly ExportOffer[] = defaultExportOffers;
    try {
        const answered = await ctx.exports.formatsFor(containerId);
        if (answered.length > 0) {
            offers = answered;
        }
    } catch {
        // The type could not be asked. A picture of it is still a truthful attachment.
    }
    if (chosen) {
        // Still filtered: a format chosen while the destination allowed it, and refused since — or
        // chosen on a card that was then dragged into a different composer — must not be sent to
        // something that will answer 400. The negotiated answer is the honest fallback.
        const picked = offers.find(
            (offer) => offer.mimeType === chosen && acceptableExport(offer.mimeType, accepts, rejects)
        );
        if (picked) {
            return picked;
        }
        // Chosen once, and no longer on offer: a file replaced by one of another type, a diagram that
        // has stopped compiling. Falling through to the negotiated answer is right — the alternative
        // is a send that fails on a preference nobody remembers expressing.
    }
    return negotiateExport(offers, accepts, rejects) ?? offers[0] ?? defaultExportOffers[1]!;
}

/**
 * Which of these embeds their own types will write into a message body. Asked all at once, and a type
 * that cannot be asked is simply attached — one unreachable plugin must not stop a mail.
 */
async function messageParts(ctx: ContainerContext, refs: readonly EmbedRef[]): Promise<Map<string, MessagePart>> {
    const ids = [...new Set(refs.filter((ref) => ref.mode === "embed" && !ref.exportAs).map((ref) => ref.containerId))];
    const found = new Map<string, MessagePart>();
    await Promise.all(
        ids.map(async (id) => {
            try {
                const part = await ctx.exports.messagePartFor(id);
                if (part) {
                    found.set(id, part);
                }
            } catch {
                // Attached as it would have been before any type could answer this.
            }
        })
    );
    return found;
}

/** The container type whose reference is a file being handed over rather than a name. */
const FILE_TYPE = "file";

type FoundEmbed = ReturnType<typeof findEmbeds>[number];

/** Where the line holding offset `at` starts. */
function lineStart(markdown: string, at: number): number {
    return markdown.lastIndexOf("\n", at - 1) + 1;
}

/**
 * Whether this embed is the only thing on its line, once every other one on that line that also
 * leaves nothing behind is taken away — so two referenced files on one line both go, and a file named
 * mid-sentence keeps its name.
 */
function aloneOnLine(
    markdown: string,
    embed: FoundEmbed,
    embeds: readonly FoundEmbed[],
    leavesNothing: (ref: EmbedRef) => boolean
): boolean {
    const start = lineStart(markdown, embed.from);
    const newline = markdown.indexOf("\n", embed.to);
    const end = newline === -1 ? markdown.length : newline;
    let rest = "";
    let at = start;
    for (const other of embeds) {
        if (other.from < start || other.to > end || !(other === embed || leavesNothing(other.ref))) {
            continue;
        }
        rest += markdown.slice(at, other.from);
        at = other.to;
    }
    rest += markdown.slice(at, end);
    return rest.trim() === "";
}

/**
 * The references that leave **nothing** in the message: each referenced file standing on a line with
 * nothing else but other such files. It is attached, and a sentence that does not name it has no word
 * for it to stay as.
 *
 * Decided once, on the source lines, and read by the plain-text body and the HTML body alike. The HTML
 * used to decide for itself from the shape of its tree — a reference that was a block of its own —
 * and the two disagreed exactly where a person types: `the contract:` and a reference on the next line
 * are one paragraph, so the text (all RocketChat ever sends) left the name out while the mail's HTML,
 * which is what the recipient reads, wrote it in under the attachment it already had.
 */
function silentReferences(
    markdown: string,
    embeds: readonly FoundEmbed[],
    sendsFile: (ref: EmbedRef) => boolean
): Set<FoundEmbed> {
    return new Set(embeds.filter((embed) => sendsFile(embed.ref) && aloneOnLine(markdown, embed, embeds, sendsFile)));
}

/**
 * The source with every line that holds a silent reference taken out whole — newline and all, so the
 * HTML neither breaks a paragraph after its last word nor ends one where nobody typed a gap. Such a
 * line holds nothing else that leaves anything ({@link aloneOnLine}).
 */
function withoutSilentLines(markdown: string, silent: ReadonlySet<FoundEmbed>): string {
    if (silent.size === 0) {
        return markdown;
    }
    const starts = new Set([...silent].map((embed) => lineStart(markdown, embed.from)));
    const kept: string[] = [];
    let at = 0;
    for (const line of markdown.split("\n")) {
        if (!starts.has(at)) {
            kept.push(line);
        }
        at += line.length + 1;
    }
    return kept.join("\n");
}

function escapeHtml(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

type Bytes = Awaited<ReturnType<ContainerContext["blobs"]["bytes"]>>;

/** Stores one outgoing file against the sender, as a `file` container when the caller asked for one. */
async function storeOutbound(
    ctx: ContainerContext,
    options: ExportOptions,
    bytes: Bytes,
    filename: string,
    contentType: string
): Promise<OutboundAttachment> {
    const file = new File([bytes], filename, { type: contentType });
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
            config: { blobId: stored.id, filename, contentType, size: bytes.byteLength }
        });
        return { containerId: holder.id, fileId: holder.id, blobId: stored.id, filename, contentType };
    }
    // The platform deduplicates by digest, so the picture exists once however many times it is
    // sent, whichever container it is reached through.
    const stored = await ctx.blobs.upload(options.storeIn, file, { role: "outbound" });
    return { containerId: options.storeIn, blobId: stored.id, filename, contentType };
}

/** What the export knows about a draft's embeds once every question about them has been answered. */
interface EmbedPlan {
    markdown: string;
    embeds: FoundEmbed[];
    labels: Map<string, ContainerLabel>;
    /** The part this embed's type writes into the body, when it is written in rather than attached. */
    inlined: (ref: EmbedRef) => MessagePart | undefined;
    /** Whether this is a reference to a file, which is the file being handed over. */
    sendsFile: (ref: EmbedRef) => boolean;
    /** The references that are attached and leave nothing in either body ({@link silentReferences}). */
    silent: ReadonlySet<FoundEmbed>;
}

/** The plain-text body: each embed replaced by what it leaves behind, widths stripped, empty lines folded. */
function outboundText(plan: EmbedPlan): string {
    const { markdown, embeds, labels, inlined, silent } = plan;
    let text = markdown;
    // From the end, so each replacement leaves every earlier offset valid.
    for (const embed of [...embeds].reverse()) {
        const label = labels.get(embed.ref.containerId) ?? { title: "A page in Note", url: "" };
        // An embed goes out as its attachment and leaves nothing behind in the text: the picture is
        // directly below the words, and a filename repeated as a caption is a caption for a reader who
        // can already see the file. A reference is a word in a sentence, so it stays a word — and a
        // referenced file on a line of its own is not in a sentence, so it leaves nothing either. One
        // that is written into the body leaves its plain-text form in the plain-text body.
        const replacement =
            embed.ref.mode === "embed" ? (inlined(embed.ref)?.text ?? "") : silent.has(embed) ? "" : label.title;
        text = `${text.slice(0, embed.from)}${replacement}${text.slice(embed.to)}`;
    }
    // A line that held nothing but an embed is now an empty line; two of them in a row are a gap in
    // the message that nobody typed.
    text = text.replace(/\n{3,}/g, "\n\n").trim();
    // And a picture leaves at whatever width the recipient's client draws it. `{width=40}` is this
    // dialect's, not markdown's (`options.ts`), so anywhere else it is four visible words of
    // punctuation under a photograph — the same reason nothing else about this instance travels.
    return stripWidths(text);
}

/** The HTML body, with each embed written in, named, or left out where it stood. */
function outboundHtml(plan: EmbedPlan): string {
    const { labels, inlined } = plan;
    // The same source, drawn by the same projection the service would have used, with each embed
    // replaced at the node it is: written in, its title for a reference, or nothing for an attachment.
    // A referenced file that leaves nothing is gone before the drawing, on the same lines the
    // plain-text body leaves it out of — so a mail says exactly what a chat message would.
    return astToHtml(toAst(withoutSilentLines(plan.markdown, plan.silent)), {
        embed: (ref, block) => {
            if (ref.mode !== "embed") {
                const title = escapeHtml(labels.get(ref.containerId)?.title ?? "A page in Note");
                return block ? `<p>${title}</p>` : title;
            }
            // A plugin's own drawing of itself, held to what a message body may contain: this
            // goes out of the instance, where nothing of ours is checking it any more.
            return sanitiseMessageFragment(inlined(ref)?.html ?? "");
        }
    });
}

/**
 * Stores every file the draft hands over, in order: each embed's export (or the bytes a written-in
 * part names) and each referenced file once.
 */
async function outboundAttachments(
    ctx: ContainerContext,
    options: ExportOptions,
    plan: EmbedPlan
): Promise<OutboundAttachment[]> {
    const { embeds, labels, inlined, sendsFile } = plan;
    const accepts = options.accepts ?? ["image/png"];
    const rejects = options.rejects ?? [];
    const attachments: OutboundAttachment[] = [];
    const sentCids = new Set<string>();
    // A file referenced twice in one message is still one file handed over.
    const sentFiles = new Set<string>();
    for (const embed of embeds) {
        if (sendsFile(embed.ref)) {
            if (sentFiles.has(embed.ref.containerId)) {
                continue;
            }
            sentFiles.add(embed.ref.containerId);
        } else if (embed.ref.mode !== "embed") {
            continue;
        }
        const containerId = embed.ref.containerId;
        const title = labels.get(containerId)?.title ?? "Attachment";

        const part = inlined(embed.ref);
        if (part) {
            // No render: the part names bytes its container already has. The same picture embedded
            // twice is one part, which the body points at twice.
            for (const file of part.files ?? []) {
                if (sentCids.has(file.cid)) {
                    continue;
                }
                sentCids.add(file.cid);
                options.onProgress?.(title);
                const bytes = await ctx.blobs.bytes(file.blobId, containerId);
                const stored = await storeOutbound(ctx, options, bytes, file.filename, file.contentType);
                attachments.push({ ...stored, cid: file.cid });
            }
            continue;
        }

        const offer = await offerFor(ctx, containerId, accepts, rejects, embed.ref.exportAs);
        const filename = exportFilename(title, offer);
        options.onProgress?.(title);
        const rendered = await ctx.exports.render(containerId, { mimeType: offer.mimeType });
        const bytes = await ctx.blobs.bytes(rendered.blobId, containerId);
        attachments.push(await storeOutbound(ctx, options, bytes, filename, rendered.contentType));
    }
    return attachments;
}

/**
 * Turns a draft into what actually goes out: the text with links in place of embeds, and one rendered
 * file per embed — or, for a caller that asks for {@link ExportOptions.inline}, an HTML body with the
 * containers that can be written in written in, and a file only for the rest.
 *
 * Pure functions cannot do this — a title is a request, a render is a job, and an upload is bytes —
 * so this is the async half, and the syntax conversion each integration needs on top of it stays in
 * that integration (RocketChat's dialect is not markdown; SMTP's is).
 */
export async function exportEmbeds(ctx: ContainerContext, markdown: string, options: ExportOptions): Promise<Outbound> {
    const labels = await labelEmbeds(ctx, markdown);
    const embeds = findEmbeds(markdown);
    const parts = options.inline
        ? await messageParts(
              ctx,
              embeds.map((embed) => embed.ref)
          )
        : new Map<string, MessagePart>();
    // A format chosen on the card is a request for a file, so it is never written in.
    const inlined = (ref: EmbedRef): MessagePart | undefined =>
        ref.mode === "embed" && !ref.exportAs ? parts.get(ref.containerId) : undefined;
    // A reference to a file is the file being handed over (see the top of this file).
    const sendsFile = (ref: EmbedRef): boolean =>
        ref.mode === "link" && labels.get(ref.containerId)?.type === FILE_TYPE;
    const silent = silentReferences(markdown, embeds, sendsFile);
    const plan: EmbedPlan = { markdown, embeds, labels, inlined, sendsFile, silent };

    const text = outboundText(plan);
    const html = options.inline ? outboundHtml(plan) : undefined;
    const attachments = await outboundAttachments(ctx, options, plan);

    return html === undefined ? { text, attachments } : { text, html, attachments };
}
