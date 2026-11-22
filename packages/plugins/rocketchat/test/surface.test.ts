import { readFileSync } from "node:fs";
import { commandIn, draftedCommand, readCommands, readableDescription } from "../src/lib/commands.js";
import {
    describeForm,
    findViewAction,
    formFields,
    formText,
    matchAnswers,
    missingFields,
    readForm,
    readView,
    viewState
} from "../src/lib/surface.js";
import { checkAnswers, readKnownForm } from "../src/lib/surface/known-form.js";
import { readAnswer } from "../src/lib/uikit.js";
import { describe, expect, it } from "vitest";

/**
 * A form an app opened (ADR 0231), read from what the official poll app really sends: the fixture was
 * recorded from Poll Plus 3.0.0 on the local RocketChat 8.9.0 — `/poll Lunch?`, then "Add a choice".
 */
const recorded = JSON.parse(readFileSync(new URL("./fixtures/poll-modal.json", import.meta.url), "utf8")) as {
    open: { type: string; triggerId: string; appId: string; view: unknown };
    addChoice: { type: string; view: unknown };
};

const view = readView(recorded.open.view)!;

describe("reading a modal", () => {
    it("keeps the poll app's form: a title, a submit, the fields and the row of settings", () => {
        expect(view).toMatchObject({
            appId: recorded.open.appId,
            title: { text: "Create a Poll" },
            submit: { text: "Create" },
            close: { text: "Dismiss" }
        });
        expect(view.id).toMatch(/^create-poll-modal-/);
        const fields = formFields(view);
        expect(fields.map((field) => field.key)).toEqual([
            "poll/question",
            "poll/option-0",
            "poll/option-1",
            "config/mode",
            "config/visibility",
            "config/additionalChoices",
            "config/wordCloud"
        ]);
        expect(fields[0]).toMatchObject({ label: "Insert your question", initial: "Lunch?", optional: false });
        // An option has no label, so it is called what its placeholder says.
        expect(fields[1]).toMatchObject({ label: "Insert an option", optional: true, kind: "text" });
        expect(fields[3]).toMatchObject({ kind: "choice", initial: "multiple", pressed: true });
    });

    it("reads the redrawn form after Add a choice, with one more option", () => {
        const after = readView(recorded.addChoice.view)!;
        expect(after.id).toBe(view.id);
        expect(formFields(after).filter((field) => field.blockId === "poll")).toHaveLength(4);
    });

    it("is not a view without an app or an id, and never throws", () => {
        expect(readView(undefined)).toBeUndefined();
        expect(readView({ id: "x", blocks: [] })).toBeUndefined();
        expect(readView({ appId: "a", id: "x", blocks: "nope" })).toEqual({ appId: "a", id: "x", blocks: [] });
    });

    it("keeps an input it does not draw as a marker with its words", () => {
        const odd = readView({
            appId: "a",
            id: "v",
            blocks: [
                {
                    type: "input",
                    blockId: "b",
                    label: { type: "plain_text", text: "When" },
                    element: { type: "datepicker", actionId: "d", placeholder: { type: "plain_text", text: "Pick" } }
                }
            ]
        })!;
        expect(odd.blocks[0]).toMatchObject({ type: "input", element: { type: "unsupported", kind: "datepicker" } });
        expect(formFields(odd)).toEqual([]);
    });
});

describe("filling it in", () => {
    it("builds state the way the poll app reads it back, initial values included", () => {
        const state = viewState(view, { "poll/option-0": "Pizza", "poll/option-1": "Sushi", "config/mode": "single" });
        expect(state).toEqual({
            poll: { question: "Lunch?", "option-0": "Pizza", "option-1": "Sushi" },
            config: {
                mode: "single",
                visibility: "open",
                additionalChoices: "disallowAddingChoices",
                wordCloud: "disabled"
            }
        });
    });

    it("sends nothing the form does not have, and no choice that is not an option", () => {
        const state = viewState(view, { "poll/option-9": "Ghost", "config/mode": "everything", "x/y": "z" });
        expect(state.poll).toEqual({ question: "Lunch?" });
        expect(state.config?.mode).toBe("multiple");
        expect(state.x).toBeUndefined();
    });

    it("says which required field is empty", () => {
        expect(missingFields(view, {}).map((field) => field.key)).toEqual([]);
        expect(missingFields(view, { "poll/question": "  " }).map((field) => field.key)).toEqual(["poll/question"]);
    });

    it("finds a press only on what the form drew", () => {
        expect(findViewAction(view, { blockId: "config", actionId: "addChoice", value: "3" })).toMatchObject({
            appId: recorded.open.appId,
            actionId: "addChoice"
        });
        expect(findViewAction(view, { blockId: "config", actionId: "mode", value: "single" })?.value).toBe("single");
        expect(findViewAction(view, { blockId: "config", actionId: "mode", value: "drop table" })).toBeUndefined();
        expect(findViewAction(view, { blockId: "poll", actionId: "question" })).toBeUndefined();
    });
});

describe("what the agent drafted", () => {
    it("puts answers into the fields they name — by key, by label, by placeholder, by option words", () => {
        const { values, unmatched } = matchAnswers(view, {
            "Insert your question": "Where do we eat?",
            "poll/option-0": "Pizza",
            "option-1": "Sushi",
            "config/mode": "Single choice"
        });
        expect(values).toEqual({
            "poll/question": "Where do we eat?",
            "poll/option-0": "Pizza",
            "poll/option-1": "Sushi",
            "config/mode": "single"
        });
        expect(unmatched).toEqual([]);
    });

    it("keeps what has no field yet aside, and fills it once Add a choice made one", () => {
        const answers = { "poll/option-0": "A", "poll/option-1": "B", "poll/option-2": "C" };
        expect(matchAnswers(view, answers).unmatched).toEqual([
            { field: "poll/option-2", value: "C", reason: "no-field" }
        ]);
        const after = readView(recorded.addChoice.view)!;
        const later = matchAnswers(after, answers);
        expect(later.values["poll/option-2"]).toBe("C");
        expect(later.unmatched).toEqual([]);
    });

    it("never overrides what a person typed, and takes a list of pairs too", () => {
        const { values } = matchAnswers(
            view,
            [
                { field: "poll/option-0", value: "Agent" },
                { field: "config/mode", value: "nonsense" }
            ],
            { "poll/option-0": "Mine" }
        );
        expect(values["poll/option-0"]).toBe("Mine");
        expect(values["config/mode"]).toBeUndefined();
    });

    it("describes the form the way answers name its fields", () => {
        const described = describeForm(view);
        expect(described.title).toBe("Create a Poll");
        expect(described.buttons).toEqual(["Add a choice"]);
        expect(described.fields[0]).toEqual({
            field: "poll/question",
            label: "Insert your question",
            kind: "text",
            required: true
        });
        expect(described.fields.find((field) => field.field === "config/mode")?.options).toContainEqual({
            value: "single",
            label: "Single choice"
        });
    });

    it("spreads a list over a numbered row of fields, waiting ones included", () => {
        for (const name of ["options", "option", "poll/option", "poll/options"]) {
            const { values, unmatched } = matchAnswers(view, {
                question: "Lunch?",
                mode: "single",
                [name]: ["Pizza", "Sushi", "Thai", "Burgers"]
            });
            expect(values["poll/question"]).toBe("Lunch?");
            expect(values["poll/option-0"]).toBe("Pizza");
            expect(values["poll/option-1"]).toBe("Sushi");
            expect(unmatched).toEqual([
                { field: "poll/option-2", value: "Thai", reason: "no-field" },
                { field: "poll/option-3", value: "Burgers", reason: "no-field" }
            ]);
        }
        const grown = matchAnswers(readView(recorded.addChoice.view)!, { options: ["Pizza", "Sushi", "Thai"] });
        expect(grown.values["poll/option-2"]).toBe("Thai");
        // A list for something that is not a row stays what it was.
        expect(matchAnswers(view, { toppings: ["a", "b"] }).unmatched).toEqual([
            { field: "toppings", value: "a, b", reason: "no-field" }
        ]);
    });

    it("takes a choice by its value, its words, or both as the agent was once told them", () => {
        for (const said of ["single", "Single choice", "single (Single choice)"]) {
            const { values, unmatched } = matchAnswers(view, { "config/mode": said });
            expect(values["config/mode"]).toBe("single");
            expect(unmatched).toEqual([]);
        }
        expect(matchAnswers(view, { "config/mode": "ranked" }).unmatched).toEqual([
            { field: "config/mode", value: "ranked", reason: "no-option", label: expect.any(String) }
        ]);
    });

    it("reads a stored form back off a draft, and words it for the row", () => {
        const stored = readForm({ form: { view: recorded.open.view, command: "poll", args: "Lunch?", openedAt: "t" } });
        expect(stored?.command).toBe("poll");
        expect(formText(stored!.view, { "poll/option-0": "Pizza" })).toBe(
            "Create a Poll\nInsert your question: Lunch?\nInsert an option: Pizza"
        );
        expect(readForm({ form: { view: { blocks: [] } } })).toBeUndefined();
    });
});

describe("an app's answer", () => {
    it("carries a modal's view, a close and a refusal by field", () => {
        expect(readAnswer(recorded.addChoice)).toMatchObject({ kind: "view", surface: "modal" });
        expect(readAnswer({ type: "modal.close" })).toEqual({ kind: "close" });
        expect(readAnswer({ type: "errors", errors: { question: "Say something" } })).toEqual({
            kind: "error",
            message: "Say something",
            fields: { question: "Say something" }
        });
    });
});

describe("slash commands", () => {
    const commands = readCommands({
        commands: [
            { command: "poll", appId: "app", description: "Create a simple poll" },
            { command: "topic", params: "Slash_Topic_Params" },
            { command: "bad name" },
            "nope"
        ]
    });

    it("reads the mirrored list leniently", () => {
        expect(commands.map((command) => command.command)).toEqual(["poll", "topic"]);
    });

    it("knows a command only at the start, only one the server has, and keeps the rest as its arguments", () => {
        expect(commandIn("/poll Lunch on Friday?", commands)).toMatchObject({
            command: { command: "poll" },
            args: "Lunch on Friday?"
        });
        expect(commandIn("  /POLL", commands)?.args).toBe("");
        expect(commandIn("/etc/hosts is a file", commands)).toBeUndefined();
        expect(commandIn("/unknown thing", commands)).toBeUndefined();
        // Only the first line is the command; the rest is a message of its own.
        expect(commandIn("/poll First?\n/poll Second?", commands)).toMatchObject({
            args: "First?",
            rest: "/poll Second?"
        });
        expect(commandIn("/poll\nLunch?", commands)).toMatchObject({ args: "", rest: "Lunch?" });
        expect(commandIn("/poll Lunch?\n\n", commands)?.rest).toBe("");
        expect(commandIn("say /poll", commands)).toBeUndefined();
    });

    it("knows a form the agent drafted, by its command or by a lone command line with answers", () => {
        const app = [{ command: "poll", appId: "app" }, { command: "topic" }];
        expect(draftedCommand({ command: "/poll Lunch?" }, "", app)).toMatchObject({ args: "Lunch?" });
        expect(draftedCommand({ answers: { a: "b" } }, "/poll Lunch?", app)?.command.command).toBe("poll");
        // Typed by a person, no answers: a message being written, not a drafted form.
        expect(draftedCommand({}, "/poll Lunch?", app)).toBeUndefined();
        // Not an app's command, or more than its line: not a form.
        expect(draftedCommand({ command: "/topic Friday" }, "", app)).toBeUndefined();
        expect(draftedCommand({ answers: {} }, "/poll Lunch?\nhi", app)).toBeUndefined();
    });

    it("reads a form's title for its command from the forms somebody opened", () => {
        const read = readCommands({
            commands: [{ command: "poll", appId: "app" }],
            forms: { poll: { title: "Create a Poll", fields: [] } }
        });
        expect(read[0]?.formTitle).toBe("Create a Poll");
    });

    it("turns RocketChat's translation keys into words where they are words", () => {
        expect(readableDescription("Ban_user_from_room")).toBe("Ban user from room");
        expect(readableDescription("Slash_Topic_Description")).toBeUndefined();
        expect(readableDescription("Send attachment as email")).toBe("Send attachment as email");
        expect(readableDescription("")).toBeUndefined();
    });
});

describe("checking the agent's answers against a known form", () => {
    const known = readKnownForm(describeForm(view))!;

    it("cleans names and choices to the form's own", () => {
        expect(
            checkAnswers(known, {
                question: "Lunch?",
                "config/mode": "Single choice",
                visibility: "confidential (Confidential vote)",
                options: ["Pizza", "Sushi", "Thai", "Burgers"]
            })
        ).toEqual({
            answers: {
                "poll/question": "Lunch?",
                "config/mode": "single",
                "config/visibility": "confidential",
                "poll/option-0": "Pizza",
                "poll/option-1": "Sushi",
                "poll/option-2": "Thai",
                "poll/option-3": "Burgers"
            }
        });
        // In the form's own order, whatever order they were given in.
        const given = checkAnswers(known, {
            "poll/option-1": "B",
            "config/mode": "single",
            question: "Q",
            options: ["A"]
        });
        expect(Object.keys((given as { answers: object }).answers)).toEqual([
            "poll/question",
            "poll/option-0",
            "poll/option-1",
            "config/mode"
        ]);
        // A numbered field past those drawn is fine: the form has a button that adds them.
        expect(checkAnswers(known, { "poll/option-4": "Tacos" })).toEqual({ answers: { "poll/option-4": "Tacos" } });
    });

    it("refuses a field it does not have and a choice it does not offer, and lists what it has", () => {
        const result = checkAnswers(known, { toppings: "cheese", "config/mode": "ranked", question: ["a", "b"] });
        expect("problems" in result).toBe(true);
        const problems = (result as { problems: string[] }).problems;
        expect(problems[0]).toBe('"toppings" is not a field of this form.');
        expect(
            problems.some((line) => line.startsWith('"ranked" is not a choice for "config/mode". Its choices:'))
        ).toBe(true);
        expect(problems.some((line) => line === '"question" takes one text, not a list.')).toBe(true);
        expect(problems.at(-1)).toContain("poll/option-0, poll/option-1, … (a numbered row");
        expect(problems.at(-1)).toContain("config/mode (");
    });

    it("reads a form remembered before options were values and labels", () => {
        const old = readKnownForm({
            title: "Create a Poll",
            fields: [
                { field: "config/mode", label: "Multiple choices", kind: "choice", options: ["single (Single choice)"] }
            ]
        })!;
        expect(checkAnswers(old, { mode: "Single choice" })).toEqual({ answers: { "config/mode": "single" } });
    });
});
