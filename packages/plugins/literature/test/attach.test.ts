import { attachPdf } from "../service/attach.js";
import type { LookupDeps } from "../service/sources.js";
import { silentLogger, type PluginServiceClient } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";

/**
 * Filing the paper under the citation (§7.10), against a fake platform and a fake arXiv.
 *
 * The properties worth holding: that a second import of the same paper fetches nothing, that a
 * failure leaves no empty file container behind, and that a name chosen by a foreign server cannot
 * become a path.
 */

let nextId = 0;

function fakePlatform() {
    const containers = new Map<string, Container>();
    const blobs = new Map<string, { containerId: string; bytes: Uint8Array; safety: string }>();
    const deleted: string[] = [];

    const source: Container = {
        id: "lit1",
        type: "literature",
        pluginId: "dev.note.literature",
        parentId: "home",
        sortKey: "lit1",
        title: "Attention Is All You Need",
        icon: null,
        color: null,
        ownerId: "owner",
        config: null,
        linkTo: null,
        hasChildren: false,
        permission: "edit",
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        sourceCreatedAt: null,
        sourceUpdatedAt: null,
        deletedAt: null
    };
    containers.set(source.id, source);

    const client = {
        async *iterateChildren(parentId: string) {
            for (const container of containers.values()) {
                if (container.parentId === parentId) {
                    yield container;
                }
            }
        },
        async createContainer(input: Record<string, unknown>) {
            const id = `f${++nextId}`;
            const container: Container = {
                ...source,
                id,
                type: String(input.type),
                parentId: (input.parentId as string) ?? null,
                title: String(input.title ?? ""),
                icon: (input.icon as string | null) ?? null,
                config: null
            };
            containers.set(id, container);
            return container;
        },
        async updateContainer(id: string, patch: { title?: string; config?: Record<string, unknown> }) {
            const existing = containers.get(id)!;
            const updated = {
                ...existing,
                title: patch.title ?? existing.title,
                config: patch.config ?? existing.config
            };
            containers.set(id, updated);
            return updated;
        },
        async deleteContainer(id: string) {
            deleted.push(id);
            containers.delete(id);
        },
        async uploadBlob(containerId: string, bytes: Uint8Array, options: { safety?: string } = {}) {
            const id = `b${++nextId}`;
            blobs.set(id, { containerId, bytes, safety: options.safety ?? "unsafe" });
            return { id, status: "ready" };
        }
    } as unknown as PluginServiceClient;

    return { client, containers, blobs, deleted };
}

const pdf = new TextEncoder().encode("%PDF-1.7\na paper");

/** A fake arXiv that counts what was asked for, so "fetched nothing" is a thing a test can say. */
function fakeWeb(body: Uint8Array | string = pdf) {
    const calls: string[] = [];
    const fetch = (async (input: string | URL) => {
        calls.push(String(input));
        return new Response(typeof body === "string" ? body : new Uint8Array(body));
    }) as unknown as typeof globalThis.fetch;
    return { deps: { fetch, assertFetchable: async () => {} } satisfies LookupDeps, calls };
}

function deps(web = fakeWeb()) {
    return {
        web,
        make: (client: PluginServiceClient) => ({ client, lookup: web.deps, logger: silentLogger, maxBytes: 10_000 })
    };
}

describe("attaching the PDF", () => {
    it("creates a file under the source and stores the bytes", async () => {
        const platform = fakePlatform();
        const { web, make } = deps();

        const result = await attachPdf(
            "lit1",
            "https://arxiv.org/pdf/1706.03762v5",
            "1706.03762v5.pdf",
            make(platform.client)
        );

        expect(result.attached).toBe(true);
        expect(web.calls).toEqual(["https://arxiv.org/pdf/1706.03762v5"]);

        const file = [...platform.containers.values()].find((container) => container.type === "file")!;
        expect(file.parentId).toBe("lit1");
        expect(file.title).toBe("1706.03762v5.pdf");
        expect(file.config).toMatchObject({
            contentType: "application/pdf",
            filename: "1706.03762v5.pdf",
            size: pdf.byteLength,
            sourceUrl: "https://arxiv.org/pdf/1706.03762v5"
        });
    });

    /**
     * A paper somebody asked for by name is not a mail attachment: it is the thing they wanted, and
     * greeting it with "this file has not been marked safe" would be the platform doubting a choice
     * it had just carried out (§3.4).
     */
    it("vouches for what it fetched", async () => {
        const platform = fakePlatform();
        const { make } = deps();
        await attachPdf("lit1", "https://arxiv.org/pdf/1706.03762v5", "p.pdf", make(platform.client));
        expect([...platform.blobs.values()][0].safety).toBe("safe");
    });

    it("fetches nothing the second time", async () => {
        const platform = fakePlatform();
        const { web, make } = deps();
        const url = "https://arxiv.org/pdf/1706.03762v5";

        await attachPdf("lit1", url, "1706.03762v5.pdf", make(platform.client));
        const again = await attachPdf("lit1", url, "1706.03762v5.pdf", make(platform.client));

        expect(again.attached).toBe(false);
        expect(again.message).toMatch(/already attached/);
        expect(web.calls).toHaveLength(1);
        expect([...platform.containers.values()].filter((container) => container.type === "file")).toHaveLength(1);
    });

    it("recognises the same paper under a renamed row", async () => {
        const platform = fakePlatform();
        const { make } = deps();
        const url = "https://arxiv.org/pdf/1706.03762v5";
        const first = await attachPdf("lit1", url, "1706.03762v5.pdf", make(platform.client));
        await platform.client.updateContainer(first.containerId!, { title: "The transformer paper.pdf" });

        // Same address, and neither the row's name nor the one the caller offers matches any more:
        // `sourceUrl` is what stops a rename from turning into a second download.
        expect((await attachPdf("lit1", url, "attention.pdf", make(platform.client))).attached).toBe(false);
    });

    it("leaves no empty container behind when the upload fails", async () => {
        const platform = fakePlatform();
        const { make } = deps();
        const context = make(platform.client);
        context.client = {
            ...platform.client,
            uploadBlob: async () => {
                throw new Error("object storage is having a day");
            }
        } as unknown as PluginServiceClient;

        await expect(attachPdf("lit1", "https://arxiv.org/pdf/x", "x.pdf", context)).rejects.toThrow(/having a day/);
        expect(platform.deleted).toHaveLength(1);
        expect([...platform.containers.values()].filter((container) => container.type === "file")).toHaveLength(0);
    });

    it("refuses an answer that is not a PDF, and creates nothing", async () => {
        const platform = fakePlatform();
        const { make } = deps(fakeWeb("<!doctype html><title>Sign in</title>"));

        await expect(attachPdf("lit1", "https://example.org/x.pdf", "x.pdf", make(platform.client))).rejects.toThrow(
            /not a PDF/
        );
        expect([...platform.containers.values()].filter((container) => container.type === "file")).toHaveLength(0);
    });

    it("takes the path out of a name a foreign server chose", async () => {
        const platform = fakePlatform();
        const { make } = deps();
        await attachPdf("lit1", "https://example.org/x.pdf", "../../etc/passwd", make(platform.client));
        const file = [...platform.containers.values()].find((container) => container.type === "file")!;
        expect(file.title).toBe("..-..-etc-passwd.pdf");
    });

    it("always ends in .pdf, whatever it was called", async () => {
        const platform = fakePlatform();
        const { make } = deps();
        await attachPdf("lit1", "https://example.org/x", "", make(platform.client));
        const file = [...platform.containers.values()].find((container) => container.type === "file")!;
        expect(file.title).toBe("paper.pdf");
    });
});
