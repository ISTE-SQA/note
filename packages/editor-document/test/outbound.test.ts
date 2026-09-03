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
 * attachment, because it is a link already; and **nothing may carry a URL into this instance**, since
 * the reader is on a chat server or at a mail address and has no account here.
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
