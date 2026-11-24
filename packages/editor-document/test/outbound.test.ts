// @vitest-environment jsdom
import { exportEmbeds } from "../src/editor/outbound";
import type { ContainerContext } from "@note/plugin-api";
import { defaultExportOffers, type ExportOffer } from "@note/protocol";
import { describe, expect, it } from "vitest";

/**
 * What happens to an embedded container when the text it is in leaves this product (§7.6, §7.7).
 *
 * Three properties, and the third is the one that keeps being got wrong. An embed must not arrive in
 * somebody's inbox or transcript as the literal `!embed[019ff…]`; a **reference** must not become an
 * attachment, because it is a link already — unless it is a reference to a **file**, which is the
 * file being handed over; and **nothing may carry a URL into this instance**, since the reader is on
 * a chat server or at a mail address and has no account here.
 *
 * jsdom because a `ContainerContext` is built against a window; nothing here draws anything.
 */

const TABLE = "019ffb2e-afd1-7187-83a9-4b06ab5f6911";
const PAGE = "019ffb26-97c8-76b7-b059-acfe2f192816";

interface Calls {
    rendered: { containerId: string; mimeType: string | undefined }[];
    created: { type: string; parentId: string }[];
    uploaded: string[];
}

/** Just enough platform to answer what `exportEmbeds` asks, and to record what it asked. */
function fakeCtx(offers: Record<string, ExportOffer[]> = {}): { ctx: ContainerContext; calls: Calls } {
    const calls: Calls = { rendered: [], created: [], uploaded: [] };
    let made = 0;
    const ctx = {
        containers: {
            get: async (id: string) => ({ id, title: `Page ${id}` }),
            create: async (request: { type: string; parentId: string }) => {
                made += 1;
                calls.created.push({ type: request.type, parentId: request.parentId });
                return { id: `file-${made}` };
            },
            update: async () => undefined
        },
        exports: {
            formatsFor: async (id: string) => offers[id] ?? [...defaultExportOffers],
            render: async (id: string, options?: { mimeType?: string }) => {
                calls.rendered.push({ containerId: id, mimeType: options?.mimeType });
                return { blobId: `blob-${id}`, contentType: options?.mimeType ?? "image/png" };
            }
        },
        blobs: {
            bytes: async () => new Uint8Array([1, 2, 3]).buffer,
            upload: async (containerId: string) => {
                calls.uploaded.push(containerId);
                return { id: `stored-${calls.uploaded.length}` };
            }
        }
    } as unknown as ContainerContext;
    return { ctx, calls };
}

/** Only ever asserted *against*: this address must not appear in anything that leaves. */
const origin = "http://localhost:3000";

describe("what leaves with a message", () => {
    it("turns a reference into its title and renders nothing", async () => {
        const { ctx, calls } = fakeCtx();
        const outbound = await exportEmbeds(ctx, `see !embed[${PAGE}]{mode=link} for the rest`, { storeIn: "room" });
        expect(outbound.text).toBe(`see Page ${PAGE} for the rest`);
        expect(outbound.attachments).toEqual([]);
        expect(calls.rendered).toEqual([]);
    });

    it("sends an embed as its picture and nothing else — no caption, no link", async () => {
        const { ctx, calls } = fakeCtx();
        const outbound = await exportEmbeds(ctx, `the numbers:\n\n!embed[${TABLE}]{mode=embed}`, { storeIn: "room" });
        expect(outbound.text).toBe("the numbers:");
        expect(calls.rendered.map((call) => call.containerId)).toEqual([TABLE]);
        expect(outbound.attachments).toEqual([
            {
                containerId: "room",
                blobId: "stored-1",
                filename: `Page ${TABLE}.png`,
                contentType: "image/png"
            }
        ]);
    });

    it("handles several without disturbing each other's offsets", async () => {
        const { ctx, calls } = fakeCtx();
        const outbound = await exportEmbeds(ctx, `!embed[${TABLE}]{mode=embed} then !embed[${PAGE}]{mode=link}`, {
            storeIn: "room"
        });
        expect(outbound.text).toBe(`then Page ${PAGE}`);
        expect(calls.rendered.map((call) => call.containerId)).toEqual([TABLE]);
    });

    it("ignores an embed inside a code fence, which is somebody showing the syntax", async () => {
        const { ctx, calls } = fakeCtx();
        const source = `\`\`\`\n!embed[${TABLE}]{mode=embed}\n\`\`\``;
        const outbound = await exportEmbeds(ctx, source, { storeIn: "room" });
        expect(outbound.text).toBe(source);
        expect(calls.rendered).toEqual([]);
    });

    it("labels a container it cannot read rather than refusing to send the message", async () => {
        const { ctx } = fakeCtx();
        ctx.containers.get = async () => {
            throw new Error("no");
        };
        const outbound = await exportEmbeds(ctx, `!embed[${PAGE}]{mode=link}`, { storeIn: "room" });
        expect(outbound.text).toBe("A page in Note");
    });

    it("never writes this instance's address into what is sent", async () => {
        const { ctx } = fakeCtx();
        const outbound = await exportEmbeds(
            ctx,
            `look:\n\n!embed[${TABLE}]{mode=embed}\n\nand !embed[${PAGE}]{mode=link}`,
            { storeIn: "room" }
        );
        expect(outbound.text).not.toContain(origin);
        expect(outbound.text).not.toContain("/c/");
    });

    it("nor a width, which is this dialect's and means nothing to the recipient", async () => {
        const { ctx } = fakeCtx();
        const outbound = await exportEmbeds(ctx, "look: ![a chart](https://x.dev/a.png){width=40}", {
            storeIn: "room"
        });
        expect(outbound.text).toBe("look: ![a chart](https://x.dev/a.png)");
    });

    it("makes a file container per picture when the sender hands its service ids", async () => {
        // Mail's shape: `send` is given attachment *containers* and reads their bytes server-side,
        // rather than making this browser upload a forwarded attachment a second time.
        const { ctx, calls } = fakeCtx();
        const outbound = await exportEmbeds(ctx, `!embed[${TABLE}]{mode=embed}`, {
            storeIn: "draft",
            asFiles: true
        });
        expect(calls.created).toEqual([{ type: "file", parentId: "draft" }]);
        expect(calls.uploaded).toEqual(["file-1"]);
        expect(outbound.attachments[0]).toMatchObject({ containerId: "file-1", fileId: "file-1" });
    });

    it("names the file after the container, with what a filename may not hold taken out", async () => {
        const { ctx } = fakeCtx();
        ctx.containers.get = async (id: string) => ({ id, title: 'Q3: profit/loss "final"' }) as never;
        const outbound = await exportEmbeds(ctx, `!embed[${TABLE}]{mode=embed}`, { storeIn: "room" });
        expect(outbound.attachments[0]?.filename).toBe("Q3- profit-loss -final-.png");
    });
});

/**
 * Which file an embed leaves as (§5.2).
 *
 * The old answer was `png`, hard-coded at both call sites, and it was wrong for everything that is
 * already a file: an event went as a photograph of an event card, a PDF as a screenshot of its first
 * page. What replaced it is a negotiation with two halves and no special cases — the container type's
 * order, filtered by what the destination takes — so these tests are about the *rule* rather than
 * about calendars, and the one calendar-shaped fixture is here to show the rule producing the answer
 * a calendar needs.
 */
describe("which format an embed leaves as", () => {
    const EVENT: ExportOffer[] = [
        { mimeType: "text/calendar", via: "type", extension: "ics", label: "Appointment (iCalendar)" },
        ...defaultExportOffers
    ];

    it("takes the type's first choice when the destination accepts everything", async () => {
        const { ctx, calls } = fakeCtx({ [TABLE]: EVENT });
        const outbound = await exportEmbeds(ctx, `!embed[${TABLE}]{mode=embed}`, {
            storeIn: "draft",
            accepts: ["*/*"]
        });
        expect(calls.rendered).toEqual([{ containerId: TABLE, mimeType: "text/calendar" }]);
        expect(outbound.attachments[0]?.filename).toBe(`Page ${TABLE}.ics`);
    });

    it("falls through to the next offer the destination will take", async () => {
        // The chat case, and the whole point of the design: nothing here knows what an event is, and
        // an event still arrives in a chat room as something the room can draw.
        const { ctx, calls } = fakeCtx({ [TABLE]: EVENT });
        const outbound = await exportEmbeds(ctx, `!embed[${TABLE}]{mode=embed}`, {
            storeIn: "room",
            accepts: ["image/*", "application/pdf"]
        });
        expect(calls.rendered).toEqual([{ containerId: TABLE, mimeType: "application/pdf" }]);
        expect(outbound.attachments[0]?.filename).toBe(`Page ${TABLE}.pdf`);
    });

    it("honours a format chosen on the card over what would have been negotiated", async () => {
        const { ctx, calls } = fakeCtx({ [TABLE]: EVENT });
        await exportEmbeds(ctx, `!embed[${TABLE}]{mode=embed,export=image/png}`, {
            storeIn: "draft",
            accepts: ["*/*"]
        });
        expect(calls.rendered).toEqual([{ containerId: TABLE, mimeType: "image/png" }]);
    });

    it("negotiates instead when the chosen format is no longer offered", async () => {
        // A file replaced by one of another type, a diagram that has stopped compiling. Sending the
        // negotiated answer beats failing the send on a preference nobody remembers expressing.
        const { ctx, calls } = fakeCtx({ [TABLE]: EVENT });
        await exportEmbeds(ctx, `!embed[${TABLE}]{mode=embed,export=application/x-bibtex}`, {
            storeIn: "draft",
            accepts: ["*/*"]
        });
        expect(calls.rendered).toEqual([{ containerId: TABLE, mimeType: "text/calendar" }]);
    });

    it("sends a picture when the type cannot be asked at all", async () => {
        // One embed whose plugin the registry could not describe must not stop a message being sent.
        const { ctx, calls } = fakeCtx();
        ctx.exports.formatsFor = async () => {
            throw new Error("no such plugin");
        };
        await exportEmbeds(ctx, `!embed[${TABLE}]{mode=embed}`, { storeIn: "room", accepts: ["image/*"] });
        expect(calls.rendered).toEqual([{ containerId: TABLE, mimeType: "image/png" }]);
    });

    it("still sends a picture when the caller says nothing, as both callers once did", async () => {
        const { ctx, calls } = fakeCtx({ [TABLE]: EVENT });
        await exportEmbeds(ctx, `!embed[${TABLE}]{mode=embed}`, { storeIn: "room" });
        expect(calls.rendered).toEqual([{ containerId: TABLE, mimeType: "image/png" }]);
    });
});

/**
 * What a mail writes into its body instead of attaching (ADR 0050).
 *
 * A table in a mail used to be a render job and a PDF at the bottom; a pasted screenshot was a render
 * job too, for bytes the platform already had. The type now answers `messagePartFor` and the embed is
 * written where it stood. The tests hold the three things that make that safe: nothing is rendered
 * for a part, a type with no part is attached exactly as before, and a caller that does not ask —
 * RocketChat — is untouched.
 */
describe("what a mail writes into its body", () => {
    const IMAGE = "019ffb30-0000-7000-8000-000000000001";
    const TABLE_PART = { html: "<table><tr><td>1</td></tr></table>", text: "a | b" };
    const IMAGE_PART = {
        html: `<img src="cid:${IMAGE}@note">`,
        text: "",
        files: [{ cid: `${IMAGE}@note`, blobId: "shot", filename: "shot.png", contentType: "image/png" }]
    };

    function withParts(parts: Record<string, unknown>) {
        const made = fakeCtx();
        const asked: string[] = [];
        made.ctx.exports.messagePartFor = async (id: string) => {
            asked.push(id);
            return parts[id] as never;
        };
        return { ...made, asked };
    }

    it("writes a table where it stood and renders nothing", async () => {
        const { ctx, calls } = withParts({ [TABLE]: TABLE_PART });
        const outbound = await exportEmbeds(ctx, `the numbers:\n\n!embed[${TABLE}]{mode=embed}\n\nafter`, {
            storeIn: "draft",
            accepts: ["*/*"],
            asFiles: true,
            inline: true
        });
        // The part as its plugin wrote it, through the sanitiser the splice goes through — which
        // parses the fragment, so a `<table>` written without one comes back with its `<tbody>`.
        expect(outbound.html).toBe(
            `<p>the numbers:</p>\n<table><tbody><tr><td>1</td></tr></tbody></table>\n<p>after</p>`
        );
        expect(outbound.text).toBe("the numbers:\n\na | b\n\nafter");
        expect(calls.rendered).toEqual([]);
        expect(outbound.attachments).toEqual([]);
    });

    it("sends a picture's own bytes under its Content-ID, once however often it is shown", async () => {
        const { ctx, calls } = withParts({ [IMAGE]: IMAGE_PART });
        const outbound = await exportEmbeds(ctx, `!embed[${IMAGE}]{mode=embed}\n\nagain !embed[${IMAGE}]{mode=embed}`, {
            storeIn: "draft",
            asFiles: true,
            inline: true
        });
        expect(calls.rendered).toEqual([]);
        expect(outbound.html).toContain(`<img src="cid:${IMAGE}@note">`);
        expect(outbound.html?.match(/<img/g)).toHaveLength(2);
        expect(outbound.attachments).toEqual([
            {
                containerId: "file-1",
                fileId: "file-1",
                blobId: "stored-1",
                filename: "shot.png",
                contentType: "image/png",
                cid: `${IMAGE}@note`
            }
        ]);
    });

    it("attaches a container whose type has no part, and leaves nothing of it in the body", async () => {
        const { ctx, calls } = withParts({});
        const outbound = await exportEmbeds(ctx, `look\n\n!embed[${PAGE}]{mode=embed}`, {
            storeIn: "draft",
            accepts: ["*/*"],
            inline: true
        });
        expect(calls.rendered.map((call) => call.containerId)).toEqual([PAGE]);
        expect(outbound.html).toBe("<p>look</p>\n");
        expect(outbound.attachments[0]?.cid).toBeUndefined();
    });

    it("attaches instead when somebody chose a format on the card", async () => {
        const { ctx, calls, asked } = withParts({ [TABLE]: TABLE_PART });
        const outbound = await exportEmbeds(ctx, `!embed[${TABLE}]{mode=embed,export=application/pdf}`, {
            storeIn: "draft",
            accepts: ["*/*"],
            inline: true
        });
        expect(asked).toEqual([]);
        expect(calls.rendered).toEqual([{ containerId: TABLE, mimeType: "application/pdf" }]);
        expect(outbound.html).not.toContain("<table>");
    });

    /**
     * A part is a plugin's markup going into somebody else's inbox, where nothing of ours checks it
     * any more, so the splice sanitises it (security review 2026-09-17, L22). The two shipped types
     * escape what they interpolate; a third-party one that concatenates a cell somebody typed does
     * not have to be trusted to.
     */
    it("cleans what a plugin wrote before it goes into the body", async () => {
        const { ctx } = withParts({
            [TABLE]: {
                html: '<table onclick="steal()"><tr><td><img src="https://tracker.test/p.gif">1</td></tr></table>',
                text: "a | b"
            }
        });
        const outbound = await exportEmbeds(ctx, `!embed[${TABLE}]{mode=embed}`, { storeIn: "draft", inline: true });
        expect(outbound.html).not.toContain("onclick");
        expect(outbound.html).not.toContain("tracker.test");
        expect(outbound.html).toContain("<table>");
        expect(outbound.html).toContain("1");
    });

    it("attaches when the type cannot be asked, rather than refusing to send", async () => {
        const { ctx, calls } = fakeCtx();
        ctx.exports.messagePartFor = async () => {
            throw new Error("no such plugin");
        };
        await exportEmbeds(ctx, `!embed[${TABLE}]{mode=embed}`, { storeIn: "draft", inline: true });
        expect(calls.rendered.map((call) => call.containerId)).toEqual([TABLE]);
    });

    it("writes a reference as its title, escaped, and no address into this instance", async () => {
        const { ctx } = withParts({});
        ctx.containers.get = async (id: string) => ({ id, title: "Q3 <draft> & notes" }) as never;
        const outbound = await exportEmbeds(ctx, `see !embed[${PAGE}]{mode=link}`, { storeIn: "draft", inline: true });
        expect(outbound.html).toBe("<p>see Q3 &lt;draft&gt; &amp; notes</p>");
        expect(outbound.html).not.toContain(origin);
        expect(outbound.html).not.toContain("data-note-embed");
    });

    it("asks nothing and writes no body for a caller that did not ask — a chat room", async () => {
        const { ctx, calls, asked } = withParts({ [TABLE]: TABLE_PART });
        const outbound = await exportEmbeds(ctx, `!embed[${TABLE}]{mode=embed}`, { storeIn: "room" });
        expect(asked).toEqual([]);
        expect(outbound).not.toHaveProperty("html");
        expect(calls.rendered.map((call) => call.containerId)).toEqual([TABLE]);
    });
});

/**
 * A reference to a `file` is the file being handed over (2026-10-15).
 *
 * Shift-dropping a PDF into a chat message, or `/reference`-ing it, used to send the word
 * `contract.pdf` and no PDF — in RocketChat and in mail alike, because both go through here. The file
 * now leaves as itself, negotiated and stored exactly as an embedded file is, and its name is kept
 * only where it is a word in a sentence.
 */
describe("a referenced file", () => {
    const FILE = "019ffb31-0000-7000-8000-00000000f11e";
    const PDF_OFFERS: ExportOffer[] = [
        { mimeType: "application/pdf", via: "type", extension: "pdf", label: "The original file" },
        { mimeType: "image/png", via: "render", extension: "png", label: "Picture" }
    ];

    function withFile() {
        const made = fakeCtx({ [FILE]: PDF_OFFERS });
        const read: string[] = [];
        made.ctx.containers.get = (async (id: string) => {
            read.push(id);
            return id === FILE ? { id, title: "contract.pdf", type: "file" } : { id, title: `Page ${id}` };
        }) as never;
        return { ...made, read };
    }

    it("is attached as the original file, and a line of its own leaves nothing in the text", async () => {
        const { ctx, calls } = withFile();
        const outbound = await exportEmbeds(ctx, `here it is\n\n!embed[${FILE}]{mode=link}`, {
            storeIn: "room",
            accepts: ["image/*", "application/pdf"],
            rejects: ["image/svg+xml"]
        });
        expect(outbound.text).toBe("here it is");
        expect(calls.rendered).toEqual([{ containerId: FILE, mimeType: "application/pdf" }]);
        expect(outbound.attachments).toEqual([
            { containerId: "room", blobId: "stored-1", filename: "contract.pdf", contentType: "application/pdf" }
        ]);
        // Stored against what is sending, never against the file's own place in the tree.
        expect(calls.uploaded).toEqual(["room"]);
    });

    it("keeps its name where it is a word in a sentence, and is still attached", async () => {
        const { ctx, calls } = withFile();
        const outbound = await exportEmbeds(ctx, `see !embed[${FILE}]{mode=link} before Friday`, {
            storeIn: "room",
            accepts: ["*/*"]
        });
        expect(outbound.text).toBe("see contract.pdf before Friday");
        expect(calls.rendered.map((call) => call.containerId)).toEqual([FILE]);
        expect(outbound.attachments).toHaveLength(1);
    });

    it("is sent once however often it is named", async () => {
        const { ctx } = withFile();
        const outbound = await exportEmbeds(
            ctx,
            `!embed[${FILE}]{mode=link} !embed[${FILE}]{mode=link}\n\nand again !embed[${FILE}]{mode=link}`,
            { storeIn: "room", accepts: ["*/*"] }
        );
        expect(outbound.text).toBe("and again contract.pdf");
        expect(outbound.attachments).toHaveLength(1);
    });

    it("goes to mail as a file container under the draft, and out of the HTML body when on its own", async () => {
        const { ctx, calls } = withFile();
        ctx.exports.messagePartFor = async () => undefined as never;
        const outbound = await exportEmbeds(ctx, `the contract:\n\n!embed[${FILE}]{mode=link}`, {
            storeIn: "draft",
            accepts: ["*/*"],
            asFiles: true,
            inline: true
        });
        expect(outbound.html).toBe("<p>the contract:</p>");
        expect(outbound.text).toBe("the contract:");
        expect(calls.created).toEqual([{ type: "file", parentId: "draft" }]);
        expect(outbound.attachments).toEqual([
            {
                containerId: "file-1",
                fileId: "file-1",
                blobId: "stored-1",
                filename: "contract.pdf",
                contentType: "application/pdf"
            }
        ]);
    });

    /** What a mail and a chat message say for the same draft: the HTML body agrees with the text. */
    async function mailed(source: string): Promise<{ html: string | undefined; text: string; attached: number }> {
        const { ctx } = withFile();
        ctx.exports.messagePartFor = async () => undefined as never;
        const mail = await exportEmbeds(ctx, source, {
            storeIn: "draft",
            accepts: ["*/*"],
            asFiles: true,
            inline: true
        });
        const chat = await exportEmbeds(withFile().ctx, source, { storeIn: "room", accepts: ["*/*"] });
        // RocketChat sends the text and nothing else; the mail's text is the same text.
        expect(mail.text).toBe(chat.text);
        expect(chat.attachments).toHaveLength(1);
        return { html: mail.html, text: mail.text, attached: mail.attachments.length };
    }

    it("leaves no name in a mail's HTML on the line under the sentence that introduces it", async () => {
        // One paragraph: the line typed under `the contract:` is not a block of its own in the HTML,
        // which once wrote the file's name there under the attachment RocketChat sent without it.
        const sent = await mailed(`the contract:\n!embed[${FILE}]{mode=link}\nsee you Friday`);
        expect(sent.html).toBe("<p>the contract:<br>see you Friday</p>");
        expect(sent.html).not.toContain("contract.pdf");
        expect(sent.text).toBe("the contract:\n\nsee you Friday");
        expect(sent.attached).toBe(1);
    });

    it("leaves no names in a mail's HTML for files referenced side by side on a line", async () => {
        const sent = await mailed(`here:\n\n!embed[${FILE}]{mode=link} !embed[${FILE}]{mode=link}`);
        expect(sent.html).toBe("<p>here:</p>");
        expect(sent.text).toBe("here:");
        expect(sent.attached).toBe(1);
    });

    it("names a file in a mail's HTML wherever the text names it — a list item", async () => {
        const sent = await mailed(`- !embed[${FILE}]{mode=link}`);
        expect(sent.text).toBe("- contract.pdf");
        expect(sent.html).toContain("contract.pdf");
    });

    it("keeps its name in a mail's HTML where it is mid-sentence", async () => {
        const { ctx } = withFile();
        ctx.exports.messagePartFor = async () => undefined as never;
        const outbound = await exportEmbeds(ctx, `see !embed[${FILE}]{mode=link} please`, {
            storeIn: "draft",
            accepts: ["*/*"],
            asFiles: true,
            inline: true
        });
        expect(outbound.html).toBe("<p>see contract.pdf please</p>");
        expect(outbound.attachments).toHaveLength(1);
    });

    it("reads nothing of a file the sender may not read, and leaves it a name", async () => {
        const { ctx, calls } = withFile();
        ctx.containers.get = async () => {
            throw new Error("forbidden");
        };
        const outbound = await exportEmbeds(ctx, `!embed[${FILE}]{mode=link}`, { storeIn: "room", accepts: ["*/*"] });
        expect(outbound.text).toBe("A page in Note");
        expect(outbound.attachments).toEqual([]);
        expect(calls.rendered).toEqual([]);
        expect(calls.uploaded).toEqual([]);
    });

    it("leaves a reference to anything that is not a file as its title", async () => {
        const { ctx, calls } = withFile();
        const outbound = await exportEmbeds(ctx, `!embed[${PAGE}]{mode=link}`, { storeIn: "room", accepts: ["*/*"] });
        expect(outbound.text).toBe(`Page ${PAGE}`);
        expect(calls.rendered).toEqual([]);
    });
});
