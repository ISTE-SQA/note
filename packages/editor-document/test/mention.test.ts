// @vitest-environment jsdom
import { matchMentions, mentionCompletions, mentions, type Mentionable } from "../src/editor/mention-complete";
import { slashCommands } from "../src/editor/slash";
import { CompletionContext, currentCompletions, startCompletion } from "@codemirror/autocomplete";
import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { noteMarkdownExtensions } from "@note/editor-model";
import MarkdownView from "../src/render/MarkdownView.vue";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, h } from "vue";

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

describe("mentions in rendered markdown", () => {
    const names: Record<string, string> = { "anna.berg": "Anna Berg", ben: "" };

    function draw(source: string, opened: string[] = []): HTMLElement {
        const host = document.createElement("div");
        document.body.append(host);
        const mention = {
            name: (username: string) => names[username],
            open: (username: string) => opened.push(username)
        };
        createApp({ render: () => h(MarkdownView, { source, mention }) }).mount(host);
        return host;
    }

    it("draws a known handle as the person's name, and opens them on a click", () => {
        const opened: string[] = [];
        const host = draw("thanks @anna.berg.", opened);
        const chip = host.querySelector<HTMLButtonElement>("button.note-mention")!;

        expect(chip.textContent).toBe("Anna Berg");
        expect(chip.dataset.username).toBe("anna.berg");
        // The sentence's full stop stays the sentence's.
        expect(host.textContent).toBe("thanks Anna Berg.");
        chip.click();
        expect(opened).toEqual(["anna.berg"]);
    });

    it("keeps the handle for somebody with no display name", () => {
        expect(draw("hi @ben").querySelector(".note-mention")?.textContent).toBe("@ben");
    });

    it("leaves addresses, strangers and code alone", () => {
        const host = draw("mail me@anna.berg, ask @nobody, or run `@anna.berg`");
        expect(host.querySelectorAll(".note-mention")).toHaveLength(0);
    });

    it("draws @all as a pill with nobody to open", () => {
        const chip = draw("@all standup").querySelector(".note-mention");
        expect(chip?.tagName).toBe("SPAN");
        expect(chip?.textContent).toBe("@all");
    });
});
