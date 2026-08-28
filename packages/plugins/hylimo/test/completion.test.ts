import type { Completion } from "@codemirror/autocomplete";
import { describe, expect, it } from "vitest";
import { readable } from "../src/lib/completion.js";

/**
 * What a completion has to be renamed to before CodeMirror will show it.
 *
 * HyLiMo gives every item a `filterText` of `.toString` — dotted, because the same list serves
 * `person.toS`, where the range being replaced starts at the dot — and the LSP client uses that as
 * the option's `label`, which is the string the menu filters on. CodeMirror matches a
 * *single-character* query only at the start of a label, so one letter matched nothing and the menu
 * looked like it needed two.
 */

const item = (over: Partial<Completion> = {}): Completion =>
    ({ label: ".class", displayLabel: "class", detail: "class", apply: "class", ...over }) as Completion;

describe("a completion on its way to the menu", () => {
    it("loses the dot when the dot is not being typed", () => {
        expect(readable([item()], false)[0]!.label).toBe("class");
    });

    it("keeps it for a member access, where the range being replaced starts with one", () => {
        expect(readable([item()], true)[0]!.label).toBe(".class");
    });

    it("keeps inserting what the server asked for", () => {
        // The client already set `apply` to the server's own text, and it is not the label.
        expect(readable([item({ apply: "class" })], false)[0]!.apply).toBe("class");
    });

    it("inserts the label it had when there was no `apply` to keep", () => {
        // `apply` is left out when the label *is* the text — and that text still has its dot.
        expect(readable([item({ apply: undefined })], false)[0]!.apply).toBe(".class");
    });

    it("drops a detail that only repeats the name", () => {
        // HyLiMo sets `detail` to the label for every item; the menu read `classclass`.
        expect(readable([item()], false)[0]!.detail).toBeUndefined();
    });

    it("keeps a detail that says something else", () => {
        expect(readable([item({ detail: "a UML class" })], false)[0]!.detail).toBe("a UML class");
    });

    it("leaves an undotted label alone", () => {
        const only = readable([item({ label: "layout", displayLabel: undefined, detail: undefined })], false)[0]!;
        expect(only.label).toBe("layout");
    });
});
