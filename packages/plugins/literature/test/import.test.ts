import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { describe, expect, it, vi } from "vitest";
import { createFromBibtex, importBibtexFiles, isBibtexFile, withoutDuplicates } from "../src/lib/import.js";
import { parseSources, readSource, sourceConfig } from "../src/lib/model.js";

/**
 * A `.bib` file with several entries in it becoming several sources, once each.
 *
 * The drop and the paste share this path, so this is where "only the first entry arrived" or "the
 * same export dropped twice doubled the shelf" would show.
 */

const bib = `
@article{sutton2018, title = {Reinforcement Learning}, doi = {10.5555/3312046}}

@book{knuth1984, title = {The TeXbook}}
@comment{between (two entries}
@misc{again, title = {Same DOI, other key}, doi = {https://doi.org/10.5555/3312046}}
@article{Knuth1984, title = {Same key, other case}}
@inproceedings{vaswani2017, title = {Attention Is All You Need}}
`;

function existing(id: string, config: Record<string, unknown>, title: string): Container {
    return { id, type: "literature", parentId: "shelf", title, config } as unknown as Container;
}

function context(children: Container[] = []): ContainerContext & { created: unknown[] } {
    const created: unknown[] = [];
    const ctx = {
        containerId: "shelf",
        container: { value: { id: "shelf", parentId: "root" } },
        containers: {
            children: vi.fn(async () => ({ items: children, nextCursor: null })),
            create: vi.fn(async (input: unknown) => {
                created.push(input);
                return { id: `new-${created.length}` };
            })
        },
        ui: { toast: vi.fn() },
        log: { warn: vi.fn(), debug: vi.fn() },
        created
    };
    (ctx as unknown as { capabilities: unknown }).capabilities = {
        get: vi.fn(async () => ({
            name: "literature.fromBibtex",
            providerId: "dev.note.literature",
            invoke: (args: unknown) => createFromBibtex(args as never, ctx as unknown as ContainerContext)
        }))
    };
    return ctx as unknown as ContainerContext & { created: unknown[] };
}

function file(name: string, text: string, type = ""): File {
    return { name, type, text: async () => text } as unknown as File;
}

describe("withoutDuplicates", () => {
    it("drops a repeated key or DOI within the file, whatever its case or resolver", () => {
        const { fresh, duplicates } = withoutDuplicates(parseSources(bib), []);
        expect(fresh.map((one) => one.source.citationKey)).toEqual(["sutton2018", "knuth1984", "vaswani2017"]);
        expect(duplicates).toBe(2);
    });

    it("drops what the shelf already holds", () => {
        const shelf = [readSource({ citationKey: "vaswani2017", fields: {} }, "Attention")];
        const { fresh, duplicates } = withoutDuplicates(parseSources(bib), shelf);
        expect(fresh.map((one) => one.source.citationKey)).toEqual(["sutton2018", "knuth1984"]);
        expect(duplicates).toBe(3);
    });
});

describe("createFromBibtex", () => {
    it("creates every entry when duplicates were not asked about", async () => {
        const ctx = context();
        const result = await createFromBibtex({ bibtex: bib, parentId: "shelf" }, ctx);
        expect(result).toEqual({ ids: ["new-1", "new-2", "new-3", "new-4", "new-5"], skipped: 0 });
    });

    it("skips the shelf's own sources and the file's repeats when asked", async () => {
        const [first] = parseSources("@book{knuth1984, title = {The TeXbook}}");
        const ctx = context([existing("k", sourceConfig(first.source), first.title)]);
        const result = await createFromBibtex({ bibtex: bib, parentId: "shelf", skipDuplicates: true }, ctx);
        expect(result.skipped).toBe(3);
        expect(ctx.created.map((one) => (one as { title: string }).title)).toEqual([
            "Reinforcement Learning",
            "Attention Is All You Need"
        ]);
    });
});

describe("importBibtexFiles", () => {
    it("recognises a .bib by its name or by either BibTeX type", () => {
        expect(isBibtexFile({ name: "refs.BIB", type: "" })).toBe(true);
        expect(isBibtexFile({ name: "refs", type: "text/x-bibtex" })).toBe(true);
        expect(isBibtexFile({ name: "refs", type: "application/x-bibtex" })).toBe(true);
        expect(isBibtexFile({ name: "paper.pdf", type: "application/pdf" })).toBe(false);
    });

    it("imports each file and says per file what happened, refusing what is not BibTeX", async () => {
        const ctx = context();
        const ids = await importBibtexFiles(
            ctx,
            [file("refs.bib", bib), file("paper.pdf", "%PDF", "application/pdf"), file("empty.bib", "nothing")],
            "shelf"
        );
        expect(ids).toHaveLength(3);
        const toasts = vi.mocked(ctx.ui.toast).mock.calls;
        expect(toasts[0]).toEqual([
            "Only .bib files can be imported here",
            expect.objectContaining({ kind: "warning", description: "paper.pdf" })
        ]);
        expect(toasts[1]).toEqual([
            "Imported 3 sources from refs.bib",
            expect.objectContaining({ kind: "success", description: "Skipped 2 duplicates already here." })
        ]);
        expect(toasts[2]).toEqual(["No BibTeX entries in empty.bib", { kind: "warning" }]);
    });

    it("says there was nothing new when the same file is dropped again", async () => {
        const ctx = context([existing("v", { citationKey: "vaswani2017", fields: {} }, "Attention")]);
        await importBibtexFiles(ctx, [file("one.bib", "@article{vaswani2017, title = {Attention}}")], "shelf");
        expect(vi.mocked(ctx.ui.toast).mock.calls[0]).toEqual([
            "Nothing new in one.bib",
            expect.objectContaining({ kind: "info", description: "Skipped 1 duplicate already here." })
        ]);
    });
});
