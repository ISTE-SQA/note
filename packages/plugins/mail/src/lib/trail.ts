import { astToHtml, toAst } from "@note/editor-model";
import { CONTENT } from "@note/editor-document";
import { everyChild, type ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { quote, quoteHeader } from "./compose.js";
import { readMessage, text } from "./config.js";
import type { DraftFields } from "./draft.js";
import { removeActive, serialised } from "./html.js";

/**
 * What a reply or a forward carries under the words somebody typed: the message it is about, quoted
 * in full, with that message's own trail inside it — which is the whole conversation, and what every
 * other mail client sends.
 *
 * It used to be nothing for a reply. A reply started empty because the thread is drawn right above the
 * composer, and that held for the person writing and for nobody else: the recipient got "Thursday
 * works" with no question under it, anyone added on Cc joined mid-conversation, and the Outlook user
 * at the other end, who replies above the history, got a thread that lost its past one answer at a
 * time.
 *
 * **Added at the send, not written into the draft**, which is what Gmail does. The composer stays the
 * two lines being written; "nothing in this one yet" and "throw this away?" keep reading only what was
 * typed; and a draft the agent edits cannot drop or mangle the quote, because the quote is not in it.
 *
 * **Both halves of the mail get their own quote**, which is the other reason it cannot live in the
 * draft. The plain-text half quotes the markdown the mirror keeps, behind `>`. The HTML half quotes
 * **the sender's own HTML**, which the mirror stores beside that markdown (`htmlBlobId`) — so a reply
 * to an invoice, a newsletter or an Outlook thread full of signatures quotes it as it looked rather than
 * as the column of text turndown reduced it to. Its inline pictures go along as inline parts again,
 * which is what Thunderbird and Outlook do; a quote whose logos arrive as broken images is a quote
 * that looks like a forgery.
 */
export interface Trail {
    /** The plain-text quote, as markdown: the header block and the body behind `>`. */
    markdown: string;
    /** The same quote for the HTML half: the header block, then the original in a cited blockquote. */
    html: string;
    /** The original's pictures the quote shows by `cid:`, as the file containers that hold them. */
    inline: { id: string; cid: string }[];
}

/**
 * The quote for this draft, or `null` when it has none: a new mail, a forward that already carries its
 * quote in its body (see `DraftFields.quoteOnSend`), or a message that has gone.
 *
 * A message whose HTML will not load is quoted from its markdown, and one whose body will not load is
 * quoted by its headers alone: a mail is never refused for want of a quote.
 */
export async function quotedTrail(ctx: ContainerContext, fields: DraftFields, storeIn: string): Promise<Trail | null> {
    if (!fields.quoteOnSend || !fields.answering) {
        return null;
    }
    const message = await ctx.containers.get(fields.answering).catch(() => undefined);
    if (!message) {
        return null;
    }
    const subject = message.title || fields.subject;
    const info = readMessage(message);
    const markdown = withoutInlineData(await markdownOf(ctx, message));
    const header = astToHtml(toAst(quoteHeader(info, subject)));

    const original = await originalHtmlOf(ctx, message);
    const quoted = original
        ? quotableHtml(original, await partsOf(ctx, message), `${crypto.randomUUID()}@note`)
        : { html: astToHtml(toAst(markdown)), inline: [], pictures: [] };
    const stored = await Promise.all(quoted.pictures.map((picture) => storePicture(ctx, storeIn, picture)));

    return {
        markdown: quote(info, subject, markdown),
        html: `${header}${CITE_OPEN}${quoted.html}</blockquote>`,
        inline: [...quoted.inline, ...stored.flatMap((part) => (part ? [part] : []))]
    };
}

/**
 * Gmail's own blockquote, give or take the class: `type="cite"` is what Thunderbird and Apple Mail
 * mark a quote with and what every reader folds on — this plugin's included (`quoted.ts`) — and the
 * rule down the side is what makes it read as a quote in a client that folds nothing.
 */
const CITE_OPEN = '<blockquote type="cite" style="margin:0 0 0 0.8ex;border-left:1px solid #ccc;padding-left:1ex">';

/**
 * A picture written into the original as a `data:` URI, to be sent as an inline part under `cid`.
 *
 * Which is nearly all of them: the mirror reads mail with `simpleParser`, which puts every `cid:`
 * part into the HTML it hands back as a `data:` URI, so the stored original has its pictures inline.
 * Sent that way they break exactly where it matters — Gmail and Outlook on the web show no `data:`
 * image in a received mail — and they make the body several times larger than the words in it.
 */
export interface InlinePicture {
    cid: string;
    /** The `data:` URI, exactly as it stood. */
    uri: string;
}

/** A picture the original shows by `cid:`, as the mirror stored it: a file under the message. */
export interface StoredPart {
    /** The `file` container. */
    id: string;
    /** Its bytes. Two parts with the same blob are the same picture, whatever their `cid` says. */
    blobId: string;
}

/**
 * The sender's HTML, made into something that can sit inside a mail going to somebody else.
 *
 * **Not `sanitiseMailHtml`**, which cleans a mail for *this* reader: it holds back remote pictures,
 * because loading one tells the sender the mail was opened. A quote is going to the recipient, whose
 * client makes that decision for them, so its pictures stay as they were. What is taken out is what
 * takes out the same things everywhere — scripts, frames, forms, handlers, `javascript:` links
 * ({@link removeActive}) — and the sender's stylesheets come along, because they are most of what makes
 * a mail look like itself.
 *
 * **One part per picture.** An Outlook reply carries every picture of every mail it quotes, under a new
 * `cid` each time — each signature's logo and its row of social icons, again for every message in the
 * trail. The platform stores identical bytes once, so parts with the same blob are the same picture,
 * and every reference to it is pointed at the first one's `cid`: a reply to a long thread sends its
 * logo once rather than once per message it quotes. A `cid:` that matches no stored part is left as
 * it is, and draws as the broken image it already was in the original.
 */
export function quotableHtml(
    source: string,
    parts: ReadonlyMap<string, StoredPart>,
    cidSuffix: string
): Omit<Trail, "markdown"> & { pictures: InlinePicture[] } {
    const parsed = new DOMParser().parseFromString(source, "text/html");
    removeActive(parsed);

    const byBlob = new Map<string, string>();
    const inline: Trail["inline"] = [];
    const byUri = new Map<string, string>();
    const pictures: InlinePicture[] = [];
    for (const image of parsed.querySelectorAll("img")) {
        const src = image.getAttribute("src") ?? "";
        if (/^data:image\//i.test(src)) {
            // The same logo under every message of a thread is the same URI: one part for all of them.
            let cid = byUri.get(src);
            if (!cid && byUri.size < MAX_PICTURES) {
                cid = `quoted-${byUri.size + 1}.${cidSuffix}`;
                byUri.set(src, cid);
                pictures.push({ cid, uri: src });
            }
            if (cid) {
                image.setAttribute("src", `cid:${cid}`);
            }
            continue;
        }
        if (!/^cid:/i.test(src)) {
            continue;
        }
        const part = parts.get(src.slice(4).replace(/^<|>$/g, ""));
        if (!part) {
            continue;
        }
        let cid = byBlob.get(part.blobId);
        if (!cid) {
            cid = src.slice(4).replace(/^<|>$/g, "");
            byBlob.set(part.blobId, cid);
            inline.push({ id: part.id, cid });
        }
        image.setAttribute("src", `cid:${cid}`);
    }

    // The body's own look, which the parser keeps on `<body>` and `serialised` leaves behind with it:
    // the background a newsletter is drawn on, the font an Outlook mail is written in.
    const look = parsed.body.getAttribute("style");
    const body = serialised(parsed);
    return { html: look ? `<div style="${escapeAttribute(look)}">${body}</div>` : body, inline, pictures };
}

/**
 * Pictures made into parts, at most. Under the service's bound on inline parts with room to spare for
 * the reply's own; any beyond it stay `data:` URIs, which some clients show and none refuse to send.
 */
const MAX_PICTURES = 60;

/**
 * One quoted picture, stored under the draft as a `file` container — the shape the composer stores
 * its own pictures in (`exportEmbeds`), because the service is handed container ids and reads the
 * bytes itself. Gone with the draft once the mail is sent. A picture that will not store stays out of
 * the parts, and its `cid:` draws as a broken image rather than the mail not going.
 */
async function storePicture(
    ctx: ContainerContext,
    storeIn: string,
    picture: InlinePicture
): Promise<{ id: string; cid: string } | undefined> {
    const decoded = fromDataUri(picture.uri);
    if (!decoded) {
        return undefined;
    }
    try {
        const filename = `${picture.cid.split(".")[0]}.${decoded.contentType.split("/")[1]?.split("+")[0] || "bin"}`;
        const holder = await ctx.containers.create({ type: "file", parentId: storeIn, title: filename });
        const stored = await ctx.blobs.upload(
            holder.id,
            new File([decoded.bytes], filename, { type: decoded.contentType }),
            {
                role: "outbound"
            }
        );
        await ctx.containers.update(holder.id, {
            config: { blobId: stored.id, filename, contentType: decoded.contentType, size: decoded.bytes.byteLength }
        });
        return { id: holder.id, cid: picture.cid };
    } catch {
        return undefined;
    }
}

/** The bytes and type of a `data:` URI, base64 or percent-encoded; `undefined` for one that is not. */
export function fromDataUri(uri: string): { contentType: string; bytes: Uint8Array<ArrayBuffer> } | undefined {
    const match = /^data:([^;,]*)((?:;[^;,]*)*),(.*)$/s.exec(uri);
    if (!match) {
        return undefined;
    }
    const contentType = match[1] || "application/octet-stream";
    try {
        if (/;base64/i.test(match[2])) {
            const binary = atob(match[3].replace(/\s+/g, ""));
            const bytes = new Uint8Array(binary.length);
            for (let index = 0; index < binary.length; index += 1) {
                bytes[index] = binary.charCodeAt(index);
            }
            return { contentType, bytes };
        }
        return {
            contentType,
            bytes: new TextEncoder().encode(decodeURIComponent(match[3])) as Uint8Array<ArrayBuffer>
        };
    } catch {
        return undefined;
    }
}

function escapeAttribute(value: string): string {
    return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/**
 * Pictures written into the markdown as `data:` URIs, reduced to their alt text.
 *
 * Turndown keeps an inline `data:` image as markdown, so a mail that carried its pictures that way
 * has megabytes of base64 in the text the mirror stored — which is unreadable in a plain-text part and,
 * sent along with the HTML, enough on its own to go over what one request to the platform may carry.
 * The HTML half still shows the picture.
 */
function withoutInlineData(markdown: string): string {
    return markdown.replace(/!\[([^\]]*)\]\(data:[^)]*\)/g, "$1");
}

async function markdownOf(ctx: ContainerContext, message: Container): Promise<string> {
    try {
        const handle = await ctx.document(message.id);
        await handle.ready;
        return handle.doc.getText(CONTENT).toString();
    } catch {
        // The headers alone still say what this answers, which is most of what a quote is for.
        return "";
    }
}

/** The sender's own HTML, as the mirror stored it, or `undefined` for a plain-text mail. */
async function originalHtmlOf(ctx: ContainerContext, message: Container): Promise<string | undefined> {
    const blobId = text(message, "htmlBlobId");
    if (!blobId) {
        return undefined;
    }
    try {
        return new TextDecoder().decode(await ctx.blobs.bytes(blobId, message.id));
    } catch {
        return undefined;
    }
}

/** The message's inline parts by `cid`. Every page of them: a long Outlook thread has dozens. */
async function partsOf(ctx: ContainerContext, message: Container): Promise<Map<string, StoredPart>> {
    const parts = new Map<string, StoredPart>();
    const children = await everyChild(ctx.containers, message.id, { type: "file" }).catch(() => []);
    for (const child of children) {
        const cid = text(child, "cid");
        const blobId = text(child, "blobId");
        if (cid && blobId && !parts.has(cid)) {
            parts.set(cid, { id: child.id, blobId });
        }
    }
    return parts;
}
