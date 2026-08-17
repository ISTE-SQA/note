// @vitest-environment jsdom
import { exportEmbeds } from "../src/editor/outbound";
import type { ContainerContext } from "@note/plugin-api";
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
    rendered: string[];
    created: { type: string; parentId: string }[];
    uploaded: string[];
}

/** Just enough platform to answer what `exportEmbeds` asks, and to record what it asked. */
function fakeCtx(): { ctx: ContainerContext; calls: Calls } {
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
            render: async (id: string) => {
                calls.rendered.push(id);
                return { blobId: `blob-${id}`, contentType: "image/png" };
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
        expect(calls.rendered).toEqual([TABLE]);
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
        expect(calls.rendered).toEqual([TABLE]);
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
