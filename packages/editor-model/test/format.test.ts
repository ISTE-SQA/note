import { describe, expect, it } from "vitest";
import { activeFormats, toggleFormat, type InlineFormat } from "../src/format.js";

/** Applies an edit the way an editor would, so a test can read the result as a document. */
function apply(source: string, from: number, to: number, format: InlineFormat): string {
    const edit = toggleFormat(source, from, to, format);
    return source.slice(0, edit.from) + edit.insert + source.slice(edit.to);
}

/** The same, but showing where the selection ends up, marked with «». */
function applyWithSelection(source: string, from: number, to: number, format: InlineFormat): string {
    const edit = toggleFormat(source, from, to, format);
    const next = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);
    return `${next.slice(0, edit.select.from)}«${next.slice(edit.select.from, edit.select.to)}»${next.slice(edit.select.to)}`;
}

const at = (source: string, text: string): [number, number] => {
    const from = source.indexOf(text);
    return [from, from + text.length];
};

describe("turning a format on", () => {
    it("wraps the selection", () => {
        expect(apply("say hello now", ...at("say hello now", "hello"), "strong")).toBe("say **hello** now");
        expect(apply("say hello now", ...at("say hello now", "hello"), "emphasis")).toBe("say *hello* now");
        expect(apply("say hello now", ...at("say hello now", "hello"), "strikethrough")).toBe("say ~~hello~~ now");
        expect(apply("say hello now", ...at("say hello now", "hello"), "code")).toBe("say `hello` now");
    });

    /** ` ** bold ** ` is not emphasis in any implementation; it is asterisks with spaces around them. */
    it("leaves the whitespace at the edges of the selection outside the markers", () => {
        expect(apply("say hello now", ...at("say hello now", " hello "), "strong")).toBe("say **hello** now");
    });

    it("absorbs spans of the same format that are inside the selection", () => {
        expect(apply("a **b** c", ...at("a **b** c", "a **b** c"), "strong")).toBe("**a b c**");
    });

    it("opens an empty pair when nothing is selected", () => {
        expect(applyWithSelection("say  now", 4, 4, "strong")).toBe("say **«»** now");
    });

    it("selects what it wrapped, so a second toggle undoes the first", () => {
        expect(applyWithSelection("say hello now", ...at("say hello now", "hello"), "strong")).toBe(
            "say **«hello»** now"
        );
        const once = toggleFormat("say hello now", 4, 9, "strong");
        const source = `say **hello** now`;
        expect(apply(source, once.select.from, once.select.to, "strong")).toBe("say hello now");
    });
});

describe("turning a format off", () => {
    it("unwraps a span the selection covers", () => {
        expect(apply("say **hello** now", ...at("say **hello** now", "hello"), "strong")).toBe("say hello now");
    });

    it("unwraps from a caret inside the span, with nothing selected", () => {
        const source = "say **hello** now";
        const caret = source.indexOf("hello") + 2;
        expect(apply(source, caret, caret, "strong")).toBe("say hello now");
    });

    /** The part that inserting markers by hand cannot do: the span has to split around the selection. */
    it("splits the span when only its middle is selected", () => {
        expect(apply("**abc**", ...at("**abc**", "b"), "strong")).toBe("**a**b**c**");
        expect(applyWithSelection("**abc**", ...at("**abc**", "b"), "strong")).toBe("**a**«b»**c**");
    });

    it("keeps only the side that is left when an edge is selected", () => {
        expect(apply("**abc**", ...at("**abc**", "ab"), "strong")).toBe("ab**c**");
        expect(apply("**abc**", ...at("**abc**", "bc"), "strong")).toBe("**a**bc");
    });

    it("does not leave a pair around whitespace when the remainder is a space", () => {
        expect(apply("**a b**", ...at("**a b**", "b"), "strong")).toBe("**a **b");
    });
});

describe("what the selection already is", () => {
    it("names every format covering the range", () => {
        const source = "plain **bold** ~~struck~~ `code` *slanted*";
        expect(activeFormats(source, ...at(source, "bold"))).toEqual(["strong"]);
        expect(activeFormats(source, ...at(source, "struck"))).toEqual(["strikethrough"]);
        expect(activeFormats(source, ...at(source, "code"))).toEqual(["code"]);
        expect(activeFormats(source, ...at(source, "slanted"))).toEqual(["emphasis"]);
        expect(activeFormats(source, ...at(source, "plain"))).toEqual([]);
    });

    it("names both when they are nested", () => {
        const source = "***both***";
        expect(activeFormats(source, ...at(source, "both")).sort()).toEqual(["emphasis", "strong"]);
    });

    it("names nothing for a range that only overlaps a span", () => {
        const source = "say **hello** now";
        expect(activeFormats(source, ...at(source, "say **hel"))).toEqual([]);
    });
});
