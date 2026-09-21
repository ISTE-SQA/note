// @vitest-environment jsdom
import { matchMentions, mentionCompletions, mentions, type Mentionable } from "../src/editor/mention-complete";
import { slashCommands } from "../src/editor/slash";
import { CompletionContext, currentCompletions, startCompletion } from "@codemirror/autocomplete";
import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { noteMarkdownExtensions } from "@note/editor-model";
import { afterEach, describe, expect, it } from "vitest";

const language = markdown({ extensions: noteMarkdownExtensions });

const people: Mentionable[] = [
    { username: "ben", name: "Ben Falk" },
    { username: "anna.berg", name: "Anna Berg" },
    { username: "chris", name: "" },
    { username: "bernd", name: "Bernd Anders" }
];

/** What the menu offers with the caret at the end: where it replaces from, and the handles. */
function offered(doc: string, pos = doc.length) {
    const state = EditorState.create({ doc, extensions: [language] });
    const result = mentionCompletions(() => people)(new CompletionContext(state, pos, false));
    if (!result || result instanceof Promise) {
        return null;
    }
    return { from: result.from, labels: result.options.map((option) => option.label) };
}

afterEach(() => {
    document.body.innerHTML = "";
});

describe("mention completion", () => {
    it("opens on the @ alone, replacing from it", () => {
        expect(offered("hi @")).toEqual({ from: 3, labels: ["@ben", "@anna.berg", "@chris", "@bernd"] });
    });

    it("finds a person by handle and by display name", () => {
        expect(offered("@chr")?.labels).toEqual(["@chris"]);
        // "Berg" is Anna's surname; her handle only contains it.
        expect(offered("@berg")?.labels).toEqual(["@anna.berg"]);
        expect(offered("@Falk")?.labels).toEqual(["@ben"]);
    });

    it("ranks a handle prefix above a name, and the host's order after that", () => {
        // `bernd` and `ben` both start with "be"; `anna.berg` only by surname.
        expect(offered("@be")?.labels).toEqual(["@ben", "@bernd", "@anna.berg"]);
        // "an": Anna's handle, then Bernd Anders by surname.
        expect(offered("@an")?.labels).toEqual(["@anna.berg", "@bernd"]);
    });

    it("stays shut for an address, in code, and for nobody", () => {
        expect(offered("me@be")).toBeNull();
        const inline = "a `x @be` b";
        expect(offered(inline, inline.indexOf("be") + 2)).toBeNull();
        expect(offered("@zzz")).toBeNull();
    });

    it("writes the handle and a space", async () => {
        const state = EditorState.create({ doc: "@fal", extensions: [language] });
        const result = mentionCompletions(() => people)(new CompletionContext(state, 4, false));
        const option = result && !(result instanceof Promise) ? result.options[0] : undefined;
        expect(option).toMatchObject({ apply: "@ben ", displayLabel: "Ben Falk", detail: "@ben" });
    });

    it("draws each person once", () => {
        expect(matchMentions([...people, people[0]!], "ben").map((person) => person.username)).toEqual(["ben"]);
    });

    it("reaches the editor's one menu through the facet", async () => {
        const view = new EditorView({
            state: EditorState.create({
                doc: "hi @ann",
                extensions: [language, slashCommands(), mentions(() => people)]
            }),
            parent: document.body
        });
        view.dispatch({ selection: { anchor: 7 } });
        startCompletion(view);
        for (let tries = 0; tries < 50 && currentCompletions(view.state).length === 0; tries += 1) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(currentCompletions(view.state).map((option) => option.label)).toEqual(["@anna.berg"]);
        view.destroy();
    });
});
