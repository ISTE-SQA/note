import { documentSections, flattenSections, type DocumentSection } from "../src/sections.js";
import { describe, expect, it } from "vitest";

/**
 * The outline a document's headings declare (ADR 0011) — the shape the platform turns into one
 * container per section.
 *
 * These are worth being fussy about because the derivation is destructive downstream: a section that
 * this function stops reporting is a container row the projection deletes, taking its embeds and
 * links with it.
 */

/** The tree as `level:title` lines, indented by nesting — the shape is what these tests are about. */
function outline(sections: readonly DocumentSection[], depth = 0): string {
    return sections
        .map(
            (section) =>
                `${"  ".repeat(depth)}${section.level}:${section.title}` +
                (section.children.length > 0 ? `\n${outline(section.children, depth + 1)}` : "")
        )
        .join("\n");
}

describe("documentSections", () => {
    it("finds nothing in a document with no headings", () => {
        expect(documentSections("just prose\n\nand more of it\n")).toEqual([]);
    });

    it("nests by heading level rather than by order", () => {
        const source = ["# One", "a", "## Two", "b", "### Three", "c", "## Four", "d", "# Five", "e"].join("\n");
        // `# One` is not the only top-level heading, so it is a section and not the title.
        expect(outline(documentSections(source))).toBe(
            ["1:One", "  2:Two", "    3:Three", "  2:Four", "1:Five"].join("\n")
        );
    });

    it("ends a section where the next heading at its level or above begins", () => {
        const source = "# One\nbody of one\n## Inner\nbody of inner\n# Two\nbody of two\n";
        const [one, two] = documentSections(source);

        expect(source.slice(one!.from, one!.to)).toBe("# One\nbody of one\n## Inner\nbody of inner\n");
        expect(source.slice(one!.children[0]!.from, one!.children[0]!.to)).toBe("## Inner\nbody of inner\n");
        // The last section runs to the end of the document.
        expect(source.slice(two!.from, two!.to)).toBe("# Two\nbody of two\n");
    });

    it("keeps a deeper heading under the one above it when a level is skipped", () => {
        // `##` never appears. Inventing one to make the levels contiguous would put a container in
        // the tree that has no heading in the document.
        expect(outline(documentSections("# One\n### Deep\ntext\n# Two\n"))).toBe(
            ["1:One", "  3:Deep", "1:Two"].join("\n")
        );
    });

    it("ignores a heading inside a blockquote or a list item", () => {
        // Those belong to the block that contains them; hoisting one out would make the outline
        // disagree with what the reader sees.
        const source = "# Real\n\n> # Quoted\n\n- # Listed\n\n## Also real\n";
        expect(outline(documentSections(source))).toBe("2:Also real");
    });

    it("names a section after its heading with the markup removed", () => {
        const [section] = documentSections("# A\n## Some **bold** `code`\n");
        expect(section!.title).toBe("Some bold code");
    });

    it("reports a heading with no words as an empty name rather than dropping it", () => {
        // It is still a place in the document, and the row has to exist for the text under it to
        // belong somewhere.
        const source = "# Title\n\n##\n\nstranded prose\n";
        const [section] = documentSections(source);
        expect(section!.title).toBe("");
        expect(source.slice(section!.from, section!.to)).toBe("##\n\nstranded prose\n");
    });

    describe("the exception at the top (ADR 0011)", () => {
        it("makes no section for a leading heading that is the only one of its level", () => {
            // `# Report` is the document's name. A section called "Report" holding the whole page,
            // inside a document called "Report", is a level of tree that says nothing.
            const source = "# Report\n\nintro\n\n## First\n\na\n\n## Second\n\nb\n";
            expect(outline(documentSections(source))).toBe(["2:First", "2:Second"].join("\n"));
        });

        it("still makes one when a second heading shares its level", () => {
            const source = "# One\n\na\n\n# Two\n\nb\n";
            expect(outline(documentSections(source))).toBe(["1:One", "1:Two"].join("\n"));
        });

        it("still makes one when a later heading is shallower", () => {
            // The `##` opens the document but the `#` below outranks it, so nothing here is a title.
            const source = "## Sub\n\na\n\n# Over\n\nb\n";
            expect(outline(documentSections(source))).toBe(["2:Sub", "1:Over"].join("\n"));
        });

        it("still makes one when prose comes first", () => {
            // The paragraph above the heading would have nowhere to live if the heading were the
            // document's title, so the heading is an ordinary section.
            const source = "a stray sentence\n\n# Notes\n\nb\n";
            expect(outline(documentSections(source))).toBe("1:Notes");
        });

        it("ignores blank lines before the leading heading", () => {
            expect(outline(documentSections("\n\n   \n# Title\n\n## Inner\n"))).toBe("2:Inner");
        });

        it("leaves a document that is only a title with no sections at all", () => {
            expect(documentSections("# Just a title\n\nsome prose\n")).toEqual([]);
        });
    });
});

describe("flattenSections", () => {
    it("walks the tree in the order a reader meets it", () => {
        const source = "# One\n## A\n### i\n## B\n# Two\n";
        expect(flattenSections(documentSections(source)).map((section) => section.title)).toEqual([
            "One",
            "A",
            "i",
            "B",
            "Two"
        ]);
    });
});
