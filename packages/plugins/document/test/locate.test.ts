import { locateInSource } from "../src/lib/locate";
import { manifest } from "../manifest";
import plugin from "../src/index";
import type { RevealTarget } from "@note/plugin-api";
import { describe, expect, it } from "vitest";

/**
 * **Where a block of a document is, in the document** (ADR 0028, ADR 0084).
 *
 * A document captures its subtree, so opening a section, a fence, a table or an embedded page opens
 * the page and hands it what was asked for. This is the arithmetic that then has to find it, and it
 * is worth a unit test because all three kinds of block are located by a *different* coordinate —
 * an embed names its container in the source, a section stores a path into the outline, a code block
 * stores an index into the fences — and the only thing they have in common is the answer's shape.
 */

const source = [
    "# Report", // the title heading: `documentSections` returns its children as the top level
    "",
    "Something before anything else.",
    "",
    "## Findings",
    "",
    "The table says it best.",
    "",
    "!embed[01991a1e-0000-7000-8000-00000000000a]",
    "",
    "### Detail",
    "",
    "```ts deploy",
    "run();",
    "```",
    "",
    "## Next steps",
    "",
    "!embed[01991a1e-0000-7000-8000-00000000000b]",
    ""
].join("\n");

const doc = { id: "01991a1e-0000-7000-8000-00000000000f", title: "Report", type: "document" };
const findings = { id: "01991a1e-0000-7000-8000-00000000000c", title: "Findings", type: "document.section" };
const detail = { id: "01991a1e-0000-7000-8000-00000000000d", title: "Detail", type: "document.section" };
const fence = { id: "01991a1e-0000-7000-8000-00000000000e", title: "deploy", type: "document.code" };
const table = { id: "01991a1e-0000-7000-8000-00000000000a", title: "Numbers", type: "table" };

/**
 * The `config` each row stores, which a reveal target does not carry — a section's index path into
 * the outline (ADR 0011) and a fence's index into the fences (ADR 0084).
 */
const containers = {
    get: async (id: string) =>
        (
            ({
                "01991a1e-0000-7000-8000-00000000000c": { type: "document.section", config: { path: [0] } },
                "01991a1e-0000-7000-8000-00000000000d": { type: "document.section", config: { path: [0, 0] } },
                "01991a1e-0000-7000-8000-00000000000e": { type: "document.code", config: { index: 0 } }
            }) as Record<string, { type: string; config: unknown }>
        )[id]
};

function target(
    entry: { id: string; type: string },
    path: { id: string; title: string; type: string }[]
): RevealTarget {
    return { containerId: entry.id, type: entry.type, title: "", path };
}

/** What the located range actually contains, which is the only readable way to assert on offsets. */
async function located(of: RevealTarget): Promise<string | undefined> {
    const span = await locateInSource(source, "01991a1e-0000-7000-8000-00000000000f", of, containers);
    return span ? source.slice(span.from, span.to) : undefined;
}

describe("locating a block in its document", () => {
    it("finds an embedded container by the line that names it", async () => {
        // The cheap answer, and the only one that needs no request: an embed writes its container id
        // into the markdown, so the document already knows where it is.
        expect(await located(target(table, [doc, findings]))).toBe("!embed[01991a1e-0000-7000-8000-00000000000a]");
    });

    it("finds a section by the path its row stores, not by its title", async () => {
        const text = await located(target(findings, [doc]));
        expect(text?.startsWith("## Findings")).toBe(true);
        // To just before the next heading at that level or above — the section is its whole subtree.
        expect(text).toContain("### Detail");
        expect(text).not.toContain("## Next steps");
    });

    it("walks a nested section's path one level at a time", async () => {
        const text = await located(target(detail, [doc, findings]));
        expect(text?.startsWith("### Detail")).toBe(true);
        expect(text).toContain("```ts deploy");
    });

    it("finds a code block by its index among the fences", async () => {
        expect(await located(target(fence, [doc, findings, detail]))).toBe("```ts deploy\nrun();\n```");
    });

    it("takes the innermost thing it can place, not the outermost", async () => {
        /**
         * The table is inside the Findings section, so the section's range *contains* it and would be
         * a correct-looking answer. It is not the one the reader pointed at, and scrolling to the top
         * of a section to show a table three paragraphs into it is the difference between "here" and
         * "somewhere around here".
         */
        expect(await located(target(table, [doc, findings]))).toBe("!embed[01991a1e-0000-7000-8000-00000000000a]");
    });

    it("falls back outwards for something this document cannot place", async () => {
        // A block of an embedded page: this document has the page's embed line and nothing about
        // what is inside it. Landing on the page it is in is honest; landing nowhere is not.
        const inner = { id: "01991a1e-0000-7000-8000-000000000011", type: "table" };
        const page = { id: "01991a1e-0000-7000-8000-00000000000b", title: "Appendix", type: "document" };
        expect(await located(target(inner, [doc, page]))).toBe("!embed[01991a1e-0000-7000-8000-00000000000b]");
    });

    it("locates nothing for a container that is not beneath this document", async () => {
        // `path` is root-first and this document is not on it, so there is no part of the ancestry
        // that is "inside here". Answering with a guess would scroll to whatever shared an id shape.
        const elsewhere = { id: "01991a1e-0000-7000-8000-000000000012", type: "table" };
        expect(
            await located(
                target(elsewhere, [{ id: "01991a1e-0000-7000-8000-000000000013", title: "Other", type: "document" }])
            )
        ).toBeUndefined();
    });

    it("locates nothing when the coordinate no longer resolves", async () => {
        // A heading edited a settle ago: the row is still there and its path names a section that is
        // not. `false` from `reveal` is what then opens the block on its own, which still renders.
        const stale = { id: "01991a1e-0000-7000-8000-000000000014", type: "document.section" };
        expect(await located(target(stale, [doc]))).toBeUndefined();
    });
});

/**
 * The claim `openCapture` makes, checked against the code that has to keep it — the same check mail,
 * RocketChat and the calendar each carry. Capture without a `reveal` is strictly worse than no
 * capture: it opens the page and shows nothing, having thrown away the block that was clicked on.
 */
describe("the capture declaration", () => {
    it("declares openCapture on the document and on nothing else", () => {
        const capturing = manifest.containerTypes.filter(
            (type) => (type as { openCapture?: boolean }).openCapture === true
        );
        expect(capturing.map((type) => type.type)).toEqual(["document"]);
    });

    it("backs it with a reveal", () => {
        const impl = plugin.containerTypes.find((type) => type.type === "document");
        expect(impl?.reveal).toBeTypeOf("function");
    });
});
