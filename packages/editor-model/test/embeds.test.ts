import { describe, expect, it } from "vitest";
import { decodeEmbed, encodeEmbed, findEmbeds } from "../src/embeds.js";

const ID = "0192f8a1-2b3c-7def-8123-456789abcdef";
const OTHER_ID = "0192f8a1-2b3c-7def-8123-456789abcdff";

describe("encoding", () => {
    it("writes the mode explicitly so a re-read cannot drift", () => {
        expect(encodeEmbed({ containerId: ID, mode: "embed" })).toBe(`!embed[${ID}]{mode=embed}`);
        expect(encodeEmbed({ containerId: ID, mode: "link" })).toBe(`!embed[${ID}]{mode=link}`);
    });

    it("round-trips through decode", () => {
        for (const mode of ["embed", "link"] as const) {
            expect(decodeEmbed(encodeEmbed({ containerId: ID, mode }))).toEqual({ containerId: ID, mode });
        }
    });

    it("writes a width only when one was chosen", () => {
        expect(encodeEmbed({ containerId: ID, mode: "embed", width: 45 })).toBe(`!embed[${ID}]{mode=embed,width=45}`);
        // Not `width=100`: a document that recorded the default everywhere is a document in which the
        // default can never be improved again.
        expect(encodeEmbed({ containerId: ID, mode: "embed" })).not.toContain("width");
        expect(encodeEmbed({ containerId: ID, mode: "embed", width: undefined })).not.toContain("width");
    });
});

describe("widths", () => {
    it("round-trips a chosen width", () => {
        expect(decodeEmbed(encodeEmbed({ containerId: ID, mode: "embed", width: 45 }))).toEqual({
            containerId: ID,
            mode: "embed",
            width: 45
        });
    });

    it("takes a percent sign, and rounds to whole percents", () => {
        expect(decodeEmbed(`!embed[${ID}]{mode=embed,width=45%}`)?.width).toBe(45);
        expect(decodeEmbed(`!embed[${ID}]{mode=embed,width=45.4}`)?.width).toBe(45);
    });

    it("clamps rather than believing, and ignores what is not a width at all", () => {
        expect(decodeEmbed(`!embed[${ID}]{mode=embed,width=400}`)?.width).toBe(100);
        expect(decodeEmbed(`!embed[${ID}]{mode=embed,width=-20}`)?.width).toBe(10);
        expect(decodeEmbed(`!embed[${ID}]{mode=embed,width=wide}`)?.width).toBeUndefined();
        expect(decodeEmbed(`!embed[${ID}]{mode=embed}`)?.width).toBeUndefined();
    });
});

describe("decoding", () => {
    it("defaults to embed mode", () => {
        const plain = { containerId: ID, mode: "embed" };
        expect(decodeEmbed(`!embed[${ID}]`)).toEqual(plain);
        expect(decodeEmbed(`!embed[${ID}]{}`)).toEqual(plain);
        expect(decodeEmbed(`!embed[${ID}]{mode=sideways}`)).toEqual(plain);
    });

    it("ignores unknown options and tolerates spacing", () => {
        // `edit=on` among them: it was written by a build in which an embed could be read-only, and
        // an embedded container is simply part of the page it is on now.
        expect(decodeEmbed(`  !embed[${ID}]{ placement = right , mode = link , edit = on }  `)).toEqual({
            containerId: ID,
            mode: "link"
        });
    });

    it("rejects anything that is not exactly one embed", () => {
        expect(decodeEmbed("")).toBeNull();
        expect(decodeEmbed("!embed[nope]")).toBeNull();
        expect(decodeEmbed(`!embed[${ID}`)).toBeNull();
        expect(decodeEmbed(`x !embed[${ID}]`)).toBeNull();
        expect(decodeEmbed(`!embed[${ID}] and more`)).toBeNull();
        expect(decodeEmbed(`!embed[${ID.toUpperCase()}x]`)).toBeNull();
    });
});

describe("findEmbeds", () => {
    it("finds an embed in a paragraph, with the span the source occupies", () => {
        const source = `see !embed[${ID}]{mode=link} here`;
        expect(findEmbeds(source)).toEqual([
            {
                ref: { containerId: ID, mode: "link" },
                from: 4,
                to: 4 + `!embed[${ID}]{mode=link}`.length
            }
        ]);
        const [found] = findEmbeds(source);
        expect(source.slice(found!.from, found!.to)).toBe(`!embed[${ID}]{mode=link}`);
    });

    it("finds an embed alone in a paragraph", () => {
        expect(findEmbeds(`!embed[${ID}]`)).toMatchObject([{ ref: { containerId: ID, mode: "embed" }, from: 0 }]);
    });

    it("finds every embed in the document, in source order", () => {
        const source = [
            `# Heading with !embed[${ID}]`,
            "",
            `- item !embed[${OTHER_ID}]{mode=link}`,
            "",
            "| a |",
            "| - |",
            `| !embed[${ID}] |`,
            "",
            `> quoted !embed[${OTHER_ID}]`
        ].join("\n");
        expect(findEmbeds(source).map((found) => found.ref.containerId)).toEqual([ID, OTHER_ID, ID, OTHER_ID]);
        for (const found of findEmbeds(source)) {
            expect(source.slice(found.from, found.to)).toContain(found.ref.containerId);
        }
    });

    // The server mirrors this into `container_reference`; a false positive is an edge the user
    // never made, and would be visible as a phantom backlink on the target.
    it("does not see an embed inside a fenced code block", () => {
        expect(findEmbeds(`\`\`\`\n!embed[${ID}]\n\`\`\``)).toEqual([]);
        expect(findEmbeds(`\`\`\`md\ntext !embed[${ID}] text\n\`\`\``)).toEqual([]);
    });

    it("does not see an embed inside inline code", () => {
        expect(findEmbeds(`write \`!embed[${ID}]\` to embed`)).toEqual([]);
    });

    it("sees an indented embed — four spaces no longer make a code block", () => {
        expect(findEmbeds(`    !embed[${ID}]`)).toHaveLength(1);
    });

    it("does not see an escaped embed", () => {
        expect(findEmbeds(`\\!embed[${ID}]`)).toEqual([]);
    });

    it("does not see a malformed id", () => {
        expect(findEmbeds("!embed[nope] !embed[] !embed[../x]")).toEqual([]);
    });

    it("finds nothing in an empty document", () => {
        expect(findEmbeds("")).toEqual([]);
    });
});

/**
 * The format one embed leaves as, when the text it is in is sent (§5.2).
 *
 * It lives in the source for the same reason a width does (ADR 0001): it moves with the text under a
 * CRDT splice, undoes in one operation, and copies by being copied. It also gets its own lifetime
 * right for free — the only text that carries one is text that has not been sent.
 */
describe("a chosen export format", () => {
    it("round-trips", () => {
        expect(decodeEmbed(encodeEmbed({ containerId: ID, mode: "embed", exportAs: "text/calendar" }))).toEqual({
            containerId: ID,
            mode: "embed",
            exportAs: "text/calendar"
        });
    });

    it("is written only when one was chosen", () => {
        // Not the negotiated default: a draft that names the format it was going to use anyway is a
        // draft that can never benefit from a better default.
        expect(encodeEmbed({ containerId: ID, mode: "embed" })).not.toContain("export");
        expect(encodeEmbed({ containerId: ID, mode: "embed", exportAs: undefined })).not.toContain("export");
    });

    it("survives beside a width, in either order", () => {
        const both = encodeEmbed({ containerId: ID, mode: "embed", width: 45, exportAs: "image/svg+xml" });
        expect(decodeEmbed(both)).toEqual({ containerId: ID, mode: "embed", width: 45, exportAs: "image/svg+xml" });
        expect(decodeEmbed(`!embed[${ID}]{export=image/svg+xml,mode=embed,width=45}`)).toEqual({
            containerId: ID,
            mode: "embed",
            width: 45,
            exportAs: "image/svg+xml"
        });
    });

    it("ignores what is not a MIME type at all", () => {
        // Shape only — what a type can actually produce is that type's business, and this is a parser.
        // But an option list is comma-separated, so a value with a comma in it was never one value.
        expect(decodeEmbed(`!embed[${ID}]{mode=embed,export=pdf}`)?.exportAs).toBeUndefined();
        expect(decodeEmbed(`!embed[${ID}]{mode=embed,export=}`)?.exportAs).toBeUndefined();
        expect(decodeEmbed(`!embed[${ID}]{mode=embed,export=<script>}`)?.exportAs).toBeUndefined();
    });

    it("normalises case, so two spellings are not two formats", () => {
        expect(decodeEmbed(`!embed[${ID}]{mode=embed,export=Text/Calendar}`)?.exportAs).toBe("text/calendar");
    });
});
