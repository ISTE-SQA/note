import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { chatCommandCompletions, commandOptions } from "../src/lib/command-complete";
import type { ChatCommand } from "../src/lib/commands";

const commands: ChatCommand[] = [
    { command: "topic", params: "Topic", description: "Set the room's topic" },
    { command: "poll", params: "Type your question", description: "Create a simple poll", appId: "app" },
    { command: "kick", params: "@username", description: "Remove someone from the room" }
];

function complete(doc: string, pos = doc.length) {
    const state = EditorState.create({ doc });
    return chatCommandCompletions(() => commands)(new CompletionContext(state, pos, false));
}

describe("slash command completion", () => {
    it("offers every command for a bare slash, by name", () => {
        const result = complete("/");
        expect(result?.from).toBe(0);
        expect(result?.options.map((option) => option.label)).toEqual(["/kick", "/poll", "/topic"]);
    });

    it("narrows by prefix, then by a word in the description", () => {
        expect(commandOptions(commands, "po").map((option) => option.label)).toEqual(["/poll"]);
        expect(commandOptions(commands, "room").map((option) => option.label)).toEqual(["/kick", "/topic"]);
    });

    it("writes the command and a space, and shows what it takes", () => {
        const [poll] = commandOptions(commands, "poll");
        expect(poll).toMatchObject({
            apply: "/poll ",
            displayLabel: "/poll Type your question",
            detail: "Create a simple poll"
        });
    });

    it("only at the start of the message, and only before the first space", () => {
        expect(complete("hello /po")).toBeNull();
        expect(complete(" /po")).toBeNull();
        expect(complete("/poll Lunch?")).toBeNull();
        expect(complete("/po\n")).toBeNull();
    });

    it("offers nothing when the server's commands are not known", () => {
        const state = EditorState.create({ doc: "/" });
        expect(chatCommandCompletions(() => [])(new CompletionContext(state, 1, false))).toBeNull();
    });
});
