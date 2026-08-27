import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { highlightTree, tagHighlighter, tags } from "@lezer/highlight";
import { syncScriptLanguage } from "../src/lib/syncscript.js";

/**
 * A highlighter that names each tag after itself, so an assertion below reads as the claim it is
 * making — "this is a function" rather than "this has the class the palette happens to give one".
 */
const named = tagHighlighter([
    { tag: tags.function(tags.variableName), class: "function" },
    { tag: tags.propertyName, class: "propertyName" },
    { tag: tags.variableName, class: "variable" },
    { tag: tags.number, class: "number" },
    { tag: tags.string, class: "string" },
    { tag: tags.escape, class: "escape" },
    { tag: tags.comment, class: "comment" },
    { tag: tags.operator, class: "operator" },
    { tag: [tags.brace, tags.paren, tags.squareBracket, tags.separator], class: "punctuation" },
    { tag: tags.invalid, class: "invalid" }
]);

/**
 * The grammar is HyLiMo's; the engine that runs it is ours (`src/lib/monarch.ts`). What is checked
 * here is the engine, through the grammar — the cases where Monarch's semantics and CodeMirror's
 * line-at-a-time model do not line up on their own, plus the structural decisions that are the whole
 * point of highlighting a language with no keywords.
 */

/** Every highlighted token of `source`, as `[text, classes]`, whitespace dropped. */
function tokens(source: string): [string, string][] {
    const state = EditorState.create({ doc: source, extensions: [syncScriptLanguage] });
    const tree = ensureSyntaxTree(state, source.length, 5000);
    expect(tree).not.toBeNull();
    const found: [string, string][] = [];
    highlightTree(tree!, named, (from, to, classes) => {
        const text = source.slice(from, to);
        if (text.trim().length > 0) {
            found.push([text, classes]);
        }
    });
    return found;
}

/** The classes a highlighter would put on `text`, for the first token whose text matches. */
function classOf(source: string, text: string): string | undefined {
    return tokens(source).find(([token]) => token === text)?.[1];
}

describe("the SyncScript stream parser", () => {
    it("calls an identifier followed by an argument list a function", () => {
        const found = tokens("rect(width = 10)");
        expect(found[0]?.[0]).toBe("rect");
        expect(found[0]?.[1]).toContain("function");
    });

    it("calls an identifier followed by a trailing lambda a function", () => {
        const found = tokens("classDiagram {\n}");
        expect(found[0]?.[0]).toBe("classDiagram");
        expect(found[0]?.[1]).toContain("function");
    });

    it("does not call an identifier a function when the brace is on the next line", () => {
        // Monarch's call lookahead is `[^\S\n]*[{(]`, which stops at the newline. The engine has to
        // agree, and it does so only because CodeMirror hands it one line at a time.
        const found = tokens("thing\n{\n}");
        expect(found[0]?.[0]).toBe("thing");
        expect(found[0]?.[1]).not.toContain("function");
    });

    it("calls what follows a dot a property", () => {
        const found = tokens("a.b");
        const property = found.find(([text]) => text === "b");
        expect(property?.[1]).toContain("propertyName");
    });

    it("distinguishes a property from a method", () => {
        const found = tokens("a.b(1)");
        expect(found.find(([text]) => text === "b")?.[1]).toContain("function");
    });

    it("treats a symbolic identifier between expressions as an operator", () => {
        expect(classOf("a + b", "+")).toContain("operator");
    });

    it("ends an expression at the end of a line", () => {
        // `expression.after` is left by the newline, so the `-` opening the second line is a
        // *variable* (a unary use) rather than the operator it would be mid-expression. This is the
        // case CodeMirror cannot get right without `applyNewline`.
        const found = tokens("a\n-b");
        expect(found.find(([text]) => text === "-")?.[1]).not.toContain("operator");
    });

    it("keeps a block comment open across lines", () => {
        const found = tokens("/* one\ntwo */ x");
        expect(found.some(([text, tag]) => text.includes("two") && tag.includes("comment"))).toBe(true);
        expect(found.find(([text]) => text === "x")?.[1]).toContain("variable");
    });

    it("keeps a block comment open across a blank line", () => {
        // The only path through `blankLine`: a line with no characters never reaches `token`.
        const found = tokens("/* one\n\ntwo */ x");
        expect(found.find(([text]) => text === "x")?.[1]).toContain("variable");
    });

    it("highlights a string, its escapes and its interpolation", () => {
        const found = tokens('"a\\nb${x}c"');
        expect(found.find(([text]) => text === "\\n")?.[1]).toContain("escape");
        expect(found.find(([text]) => text === "x")?.[1]).toContain("variable");
    });

    it("leaves an unterminated string open, exactly as the lexer does", () => {
        // Neither HyLiMo's own lexer nor its Monarch grammar recovers at the newline: a string is
        // single-line in SyncScript, so a raw newline inside one is an error rather than a
        // terminator, and everything after it goes on being string until the next quote. Recovering
        // here would be this engine disagreeing with the grammar it is running, which is the one
        // thing it must never do — the red run-on *is* the diagnostic.
        const found = tokens('"open\nrect(1)');
        expect(found.find(([text]) => text === "rect")).toBeUndefined();
        expect(found.some(([text, tag]) => text.includes("rect") && tag.includes("string"))).toBe(true);
    });

    it("highlights numbers", () => {
        expect(classOf("x = 1.5e-3", "1.5e-3")).toContain("number");
    });

    it("reads a backtick-escaped identifier as one token", () => {
        const found = tokens("`a b` = 1");
        expect(found[0]?.[0]).toBe("`a b`");
    });

    it("comments a line out to its end and no further", () => {
        const found = tokens("// rect(1)\nrect(1)");
        expect(found[0]?.[1]).toContain("comment");
        expect(found.find(([text]) => text === "rect")?.[1]).toContain("function");
    });

    it("does not underflow the state stack on unbalanced braces", () => {
        expect(() => tokens("}}}}\nrect(1)")).not.toThrow();
        expect(tokens("}}}}\nrect(1)").find(([text]) => text === "rect")?.[1]).toContain("function");
    });
});
