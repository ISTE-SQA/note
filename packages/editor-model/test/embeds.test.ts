import { describe, expect, it } from "vitest";
import { decodeEmbed, encodeEmbed, findEmbeds } from "../src/embeds.js";

const ID = "0192f8a1-2b3c-7def-8123-456789abcdef";
const OTHER_ID = "0192f8a1-2b3c-7def-8123-456789abcdff";

describe("encoding", () => {
    it("writes the mode explicitly so a re-read cannot drift", () => {
        expect(encodeEmbed({ containerId: ID, mode: "embed", editable: false })).toBe(`!embed[${ID}]{mode=embed}`);
        expect(encodeEmbed({ containerId: ID, mode: "link", editable: false })).toBe(`!embed[${ID}]{mode=link}`);
    });

    /**
     * The one option that is written only when it is set. Every embed already on disk says
     * `{mode=embed}`, and spelling the default out would rewrite all of them on the first save.
     */
    it("writes the edit flag only when it is on", () => {
        expect(encodeEmbed({ containerId: ID, mode: "embed", editable: true })).toBe(
            `!embed[${ID}]{mode=embed,edit=on}`
        );
    });

    it("round-trips through decode", () => {
        for (const mode of ["embed", "link"] as const) {
            for (const editable of [false, true]) {
                expect(decodeEmbed(encodeEmbed({ containerId: ID, mode, editable }))).toEqual({
                    containerId: ID,
                    mode,
                    editable
                });
            }
        }
    });
});

describe("decoding", () => {
    it("defaults to embed mode, and to not editable", () => {
        const plain = { containerId: ID, mode: "embed", editable: false };
        expect(decodeEmbed(`!embed[${ID}]`)).toEqual(plain);
        expect(decodeEmbed(`!embed[${ID}]{}`)).toEqual(plain);
        expect(decodeEmbed(`!embed[${ID}]{mode=sideways}`)).toEqual(plain);
        // Anything but `on` is off: an embed nobody deliberately opened up stays a thing to read.
        expect(decodeEmbed(`!embed[${ID}]{edit=yes}`)).toEqual(plain);
        expect(decodeEmbed(`!embed[${ID}]{edit=on}`)).toEqual({ ...plain, editable: true });
    });

    it("ignores unknown options and tolerates spacing", () => {
        expect(decodeEmbed(`  !embed[${ID}]{ placement = right , mode = link , edit = on }  `)).toEqual({
            containerId: ID,
            mode: "link",
            editable: true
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
                ref: { containerId: ID, mode: "link", editable: false },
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
