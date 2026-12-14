import { readFileSync } from "node:fs";
import type { Container, PluginRpcEnvelope } from "@note/protocol";
import { formHandlers, type FormSource, type SurfaceWatch } from "../service/forms.js";
import type { SurfaceEvent } from "../service/surfaces.js";
import { readForm, readFormValues } from "../src/lib/surface.js";
import { readAnswer, type UiAnswer } from "../src/lib/uikit.js";
import { describe, expect, it } from "vitest";

/**
 * Running a command, pressing inside its form and submitting it (ADR 0231), against a fake account
 * that answers with what the real poll app sent on the local RocketChat (`fixtures/poll-modal.json`).
 */
const recorded = JSON.parse(readFileSync(new URL("./fixtures/poll-modal.json", import.meta.url), "utf8")) as {
    open: { type: string; appId: string; view: unknown };
    addChoice: { type: string; view: unknown };
};

function container(id: string, type: string, parentId: string | null, config: Record<string, unknown> = {}): Container {
    return { id, type, parentId, title: id, config } as unknown as Container;
}

function world(options: {
    opens?: boolean;
    notices?: string[];
    run?: () => void;
    press?: () => UiAnswer;
    submit?: (state: unknown) => UiAnswer;
}) {
    const store = new Map<string, Container>([
        [
            "server",
            container("server", "rocketchat-server", null, {
                commands: [
                    { command: "poll", appId: recorded.open.appId, description: "Create a simple poll" },
                    { command: "topic" }
                ]
            })
        ],
        ["room", container("room", "rocketchat-channel", "server", { channelId: "R1" })],
        ["draft", container("draft", "rocketchat-draft", "room", { threadId: "", draft: true })]
    ]);
    const deleted: string[] = [];
    /** Each draft's text, as the platform would project it; set by a test, written by the service. */
    const texts = new Map<string, string>();
    const calls: { kind: string; request: unknown }[] = [];
    const echoes: string[] = [];
    let trigger = "";
    const source: FormSource = {
        async runCommand(request) {
            calls.push({ kind: "run", request });
            trigger = request.triggerId;
            options.run?.();
        },
        async viewAction(request) {
            calls.push({ kind: "press", request });
            return options.press?.() ?? { kind: "done" };
        },
        async submitView(request) {
            calls.push({ kind: "submit", request });
            return options.submit?.(request.state) ?? { kind: "done" };
        },
        async listenForSurfaces(): Promise<SurfaceWatch> {
            return {
                async wait(triggerId: string): Promise<SurfaceEvent | undefined> {
                    return options.opens && triggerId === trigger
                        ? { type: "modal.open", triggerId, appId: recorded.open.appId, view: recorded.open.view }
                        : undefined;
                },
                notices: () => options.notices ?? [],
                close() {}
            };
        },
        async close() {}
    };
    const handlers = formHandlers({
        client: {
            async getContainerText(id) {
                return { text: texts.get(id) ?? "" };
            },
            async writeContent(id, text) {
                texts.set(id, text);
                return text.length;
            },
            async getContainer(id) {
                const found = store.get(id);
                if (!found) {
                    throw new Error("404");
                }
                return found;
            },
            async findContainer(id) {
                return store.get(id);
            },
            async updateContainer(id, patch) {
                const updated = { ...store.get(id)!, ...(patch.config ? { config: patch.config } : {}) } as Container;
                store.set(id, updated);
                return updated;
            },
            async createContainer(request) {
                const made = {
                    ...container(`made-${store.size}`, request.type, request.parentId ?? null, request.config ?? {}),
                    title: request.title ?? ""
                } as Container;
                store.set(made.id, made);
                return made;
            },
            async deleteContainer(id) {
                deleted.push(id);
                store.delete(id);
            }
        },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        key: "service-token",
        serverOf: async () => store.get("server")!,
        connect: async () => source,
        echo: async (_server, room) => {
            echoes.push(room.id);
        },
        waits: { app: 5, builtIn: 5, afterPress: 5 }
    });
    const envelope = (payload: Record<string, unknown>): PluginRpcEnvelope =>
        ({ containerId: "room", action: "x", payload, userId: "u" }) as unknown as PluginRpcEnvelope;
    return { store, deleted, calls, echoes, handlers, envelope, texts };
}

describe("running a command", () => {
    it("holds the form the app opened on the draft, and remembers its fields for the agent", async () => {
        const { store, calls, handlers, envelope } = world({ opens: true });
        const answer = await handlers.runCommand(envelope({ draftId: "draft", text: "/poll Lunch?" }));
        expect(answer).toEqual({ form: true, draftId: "draft" });
        expect(calls[0]).toMatchObject({ kind: "run", request: { command: "poll", params: "Lunch?", roomId: "R1" } });
        const form = readForm(store.get("draft")!.config as Record<string, unknown>);
        expect(form).toMatchObject({ command: "poll", args: "Lunch?", view: { title: { text: "Create a Poll" } } });
        const forms = (store.get("server")!.config as { forms: Record<string, { fields: { field: string }[] }> }).forms;
        expect(forms.poll?.fields[0]?.field).toBe("poll/question");
    });

    it("takes the line the agent drafted the form as off the draft once it is the form", async () => {
        const { store, handlers, envelope } = world({ opens: true });
        const before = store.get("draft")!;
        store.set("draft", {
            ...before,
            config: { ...(before.config as object), command: "/poll Lunch?", answers: { "poll/option-0": "A" } }
        });
        expect(await handlers.runCommand(envelope({ draftId: "draft", text: "/poll Lunch?" }))).toMatchObject({
            form: true,
            draftId: "draft"
        });
        const config = store.get("draft")!.config as Record<string, unknown>;
        expect(config.command).toBeUndefined();
        expect(config.answers).toEqual({ "poll/option-0": "A" });
        expect(readForm(config)?.command).toBe("poll");
    });

    it("puts the form in a draft of its own when more was written after the command", async () => {
        const { store, calls, handlers, envelope } = world({ opens: true });
        const before = store.get("draft")!;
        store.set("draft", { ...before, config: { ...(before.config as object), answers: { "poll/option-0": "A" } } });
        const answer = await handlers.runCommand(envelope({ draftId: "draft", text: "/poll Lunch?\nSee you there" }));
        expect(answer).toMatchObject({ form: true, rest: true });
        const held = store.get((answer as { draftId: string }).draftId)!;
        expect(held.id).not.toBe("draft");
        expect(held).toMatchObject({ type: "rocketchat-draft", parentId: "room", title: "Create a Poll" });
        // The form, and the answers that were drafted for it, are the new draft's alone.
        const config = held.config as Record<string, unknown>;
        expect(readForm(config)?.args).toBe("Lunch?");
        expect(config.answers).toEqual({ "poll/option-0": "A" });
        const left = store.get("draft")!.config as Record<string, unknown>;
        expect(readForm(left)).toBeUndefined();
        expect(left.answers).toBeUndefined();
        // Only the first line went to RocketChat.
        expect(calls[0]).toMatchObject({ request: { params: "Lunch?" } });
    });

    it("keeps the draft for what was written after a command that opened nothing", async () => {
        const { deleted, handlers, envelope } = world({});
        expect(await handlers.runCommand(envelope({ draftId: "draft", text: "/topic Friday\nand hi" }))).toEqual({
            ran: true,
            rest: true
        });
        expect(deleted).toEqual([]);
    });

    it("lets a command that opened nothing be done, and its draft go", async () => {
        const { deleted, handlers, envelope, echoes } = world({});
        expect(await handlers.runCommand(envelope({ draftId: "draft", text: "/topic Friday" }))).toEqual({ ran: true });
        expect(deleted).toEqual(["draft"]);
        expect(echoes).toEqual(["room"]);
    });

    it("keeps the draft when the server only answered with words", async () => {
        const { deleted, handlers, envelope } = world({ notices: ["User not found"] });
        expect(await handlers.runCommand(envelope({ draftId: "draft", text: "/topic" }))).toEqual({
            ran: true,
            kept: true,
            said: ["User not found"]
        });
        expect(deleted).toEqual([]);
    });

    it("runs nothing the server does not have, and nothing for a draft from another room", async () => {
        const { calls, handlers, envelope, store } = world({ opens: true });
        expect(await handlers.runCommand(envelope({ draftId: "draft", text: "/kick bob" }))).toEqual({
            refused: "This server has no such command."
        });
        store.set("elsewhere", container("elsewhere", "rocketchat-draft", "other-room"));
        await expect(handlers.runCommand(envelope({ draftId: "elsewhere", text: "/poll" }))).rejects.toThrow(
            "does not belong"
        );
        expect(calls).toEqual([]);
    });

    it("says RocketChat's own refusal", async () => {
        const { handlers, envelope } = world({
            run: () => {
                throw new Error("The command provided does not exist");
            }
        });
        expect(await handlers.runCommand(envelope({ draftId: "draft", text: "/poll" }))).toEqual({
            refused: "The command provided does not exist"
        });
    });
});

describe("inside the form", () => {
    async function opened(options: Parameters<typeof world>[0]) {
        const made = world({ opens: true, ...options });
        await made.handlers.runCommand(made.envelope({ draftId: "draft", text: "/poll Lunch?" }));
        return made;
    }

    it("presses Add a choice and holds the redrawn form, with what was typed", async () => {
        const { store, calls, handlers, envelope } = await opened({ press: () => readAnswer(recorded.addChoice) });
        const answer = await handlers.formAction(
            envelope({
                draftId: "draft",
                blockId: "config",
                actionId: "addChoice",
                value: "3",
                values: { "poll/option-0": "Pizza" }
            })
        );
        expect(answer).toEqual({ form: true });
        const press = calls.find((call) => call.kind === "press")!.request as Record<string, unknown>;
        expect(press).toMatchObject({ appId: recorded.open.appId, actionId: "addChoice", value: "3", roomId: "R1" });
        expect(String(press.viewId)).toMatch(/^create-poll-modal-/);
        const config = store.get("draft")!.config as Record<string, unknown>;
        // The question and three options: the button asked for a third.
        expect(readForm(config)!.view.blocks.filter((block) => block.type === "input")).toHaveLength(4);
        expect(readFormValues(config)).toEqual({ "poll/option-0": "Pizza" });
    });

    it("presses nothing the form did not draw", async () => {
        const { calls, handlers, envelope } = await opened({});
        const answer = await handlers.formAction(envelope({ draftId: "draft", blockId: "config", actionId: "finish" }));
        expect(answer).toHaveProperty("refused");
        expect(calls.some((call) => call.kind === "press")).toBe(false);
    });

    it("submits only the form's own fields, and the draft goes once the app took it", async () => {
        let sent: unknown;
        const { deleted, handlers, envelope, echoes } = await opened({
            submit: (state) => {
                sent = state;
                return { kind: "done" };
            }
        });
        const answer = await handlers.submitForm(
            envelope({
                draftId: "draft",
                values: { "poll/option-0": "Pizza", "poll/option-1": "Sushi", "made/up": "x" }
            })
        );
        expect(answer).toEqual({ done: true });
        expect(sent).toMatchObject({ poll: { question: "Lunch?", "option-0": "Pizza", "option-1": "Sushi" } });
        expect((sent as Record<string, unknown>).made).toBeUndefined();
        expect(deleted).toEqual(["draft"]);
        expect(echoes).toContain("room");
    });

    it("keeps the draft and says which field the app refused", async () => {
        const { deleted, handlers, envelope, store } = await opened({
            submit: () => ({ kind: "error", message: "Say something", fields: { question: "Say something" } })
        });
        const answer = await handlers.submitForm(envelope({ draftId: "draft", values: { "poll/question": "" } }));
        expect(answer).toEqual({ refused: "Say something", fields: { question: "Say something" } });
        expect(deleted).toEqual([]);
        expect(readFormValues(store.get("draft")!.config as Record<string, unknown>)).toEqual({ "poll/question": "" });
    });
});

/** Keys sorted backwards at every depth: what `jsonb` may hand back for what was written. */
function reordered(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(reordered);
    }
    if (value && typeof value === "object") {
        return Object.fromEntries(
            Object.keys(value)
                .sort()
                .reverse()
                .map((key) => [key, reordered((value as Record<string, unknown>)[key])])
        );
    }
    return value;
}

describe("only a form the app opened here is pressed or submitted (review 2026-12-14, H4)", () => {
    async function opened() {
        const made = world({ opens: true });
        await made.handlers.runCommand(made.envelope({ draftId: "draft", text: "/poll Lunch?" }));
        return made;
    }

    /** The draft's config with its `form` changed by `change`, as a grantee with `edit` could write it. */
    function forge(store: Map<string, Container>, id: string, change: (form: Record<string, unknown>) => void): void {
        const config = structuredClone(store.get(id)!.config) as Record<string, unknown>;
        change(config.form as Record<string, unknown>);
        store.set(id, { ...store.get(id)!, config } as Container);
    }

    it("refuses a form whose app, view or controls somebody rewrote, and tells no app anything", async () => {
        const changes: ((form: Record<string, unknown>) => void)[] = [
            (form) => ((form.view as Record<string, unknown>).appId = "another-app"),
            (form) => ((form.view as Record<string, unknown>).id = "another-view"),
            (form) => {
                const blocks = (form.view as { blocks: Record<string, unknown>[] }).blocks;
                blocks.push({ type: "actions", appId: "another-app", blockId: "x", elements: [] });
            },
            (form) => delete form.seal
        ];
        for (const change of changes) {
            const { store, calls, handlers, envelope } = await opened();
            forge(store, "draft", change);
            const pressed = await handlers.formAction(
                envelope({ draftId: "draft", blockId: "config", actionId: "addChoice", value: "3" })
            );
            const submitted = await handlers.submitForm(envelope({ draftId: "draft", values: {} }));
            expect(pressed).toEqual({ refused: expect.stringContaining("not the one the app opened here") });
            expect(submitted).toEqual({ refused: expect.stringContaining("not the one the app opened here") });
            expect(calls.filter((call) => call.kind !== "run")).toEqual([]);
        }
    });

    it("refuses a sealed form copied onto another draft", async () => {
        const { store, calls, handlers, envelope } = await opened();
        store.set("other", container("other", "rocketchat-draft", "room", { ...store.get("draft")!.config! }));
        const answer = await handlers.submitForm(envelope({ draftId: "other", values: {} }));
        expect(answer).toHaveProperty("refused");
        expect(calls.some((call) => call.kind === "submit")).toBe(false);
    });

    it("refuses a form written onto a draft by somebody, though it looks like one an app sent", async () => {
        const { store, calls, handlers, envelope } = world({});
        store.set(
            "draft",
            container("draft", "rocketchat-draft", "room", {
                threadId: "",
                draft: true,
                form: { view: { ...(recorded.open.view as object), appId: "another-app" }, openedAt: "" }
            })
        );
        expect(readForm(store.get("draft")!.config as Record<string, unknown>)).toBeDefined();
        expect(await handlers.submitForm(envelope({ draftId: "draft", values: {} }))).toHaveProperty("refused");
        expect(calls).toEqual([]);
    });

    it("still submits the app's form after the platform has reordered its keys", async () => {
        const { store, calls, handlers, envelope } = await opened();
        const draft = store.get("draft")!;
        store.set("draft", { ...draft, config: reordered(JSON.parse(JSON.stringify(draft.config))) } as Container);
        expect(await handlers.submitForm(envelope({ draftId: "draft", values: {} }))).toEqual({ done: true });
        expect(calls.find((call) => call.kind === "submit")?.request).toMatchObject({ appId: recorded.open.appId });
    });

    it("seals a form a button in a message opened, and a form an app redrew", async () => {
        const made = world({ press: () => readAnswer(recorded.addChoice) });
        const { handlers, store, envelope, calls } = made;
        const opened = await handlers.draftForPress(store.get("room")!, "", {
            kind: "view",
            surface: "modal",
            view: recorded.open.view
        });
        const press = { draftId: opened!.draftId, blockId: "config", actionId: "addChoice", value: "3" };
        expect(await handlers.formAction(envelope(press))).toEqual({ form: true });
        expect(await handlers.submitForm(envelope({ draftId: opened!.draftId, values: {} }))).toEqual({ done: true });
        expect(calls.map((call) => call.kind)).toEqual(["press", "submit"]);
    });
});

describe("a form opened from a message", () => {
    it("becomes a draft in the room, in the message's thread", async () => {
        const { store, handlers } = world({});
        const made = await handlers.draftForPress(store.get("room")!, "T1", {
            kind: "view",
            surface: "modal",
            view: recorded.open.view
        });
        const draft = store.get(made!.draftId)!;
        expect(draft).toMatchObject({ type: "rocketchat-draft", parentId: "room", title: "Create a Poll" });
        expect((draft.config as Record<string, unknown>).threadId).toBe("T1");
        expect(
            await handlers.draftForPress(store.get("room")!, "", { kind: "view", surface: "banner" })
        ).toBeUndefined();
    });
});

describe("what the agent is told", () => {
    it("lists the commands, which open forms, and the fields of one somebody opened", async () => {
        const { handlers, envelope } = await (async () => {
            const made = world({ opens: true });
            await made.handlers.runCommand(made.envelope({ draftId: "draft", text: "/poll" }));
            return made;
        })();
        const answer = (await handlers.commands(envelope({}))) as {
            commands: { command: string; opensForm?: boolean; form?: { fields: unknown[] } }[];
        };
        expect(answer.commands[0]).toMatchObject({ command: "/poll", opensForm: true });
        expect(answer.commands[0]!.form?.fields.length).toBeGreaterThan(3);
        expect(answer.commands[1]).toEqual({ command: "/topic" });
    });
});

describe("the agent drafting a form", () => {
    async function withKnownForm() {
        const made = world({ opens: true });
        // Somebody opened /poll once, so its fields are known on the server.
        await made.handlers.runCommand(made.envelope({ draftId: "draft", text: "/poll Lunch?" }));
        return made;
    }

    it("checks first and writes nothing", async () => {
        const { store, handlers, envelope } = await withKnownForm();
        const before = store.size;
        expect(
            await handlers.checkForm(envelope({ command: "/poll Friday?", answers: { options: ["A", "B", "C"] } }))
        ).toEqual({
            ok: true,
            command: "/poll Friday?",
            answers: { "poll/option-0": "A", "poll/option-1": "B", "poll/option-2": "C" },
            // The form draws two options; the third is one press of its button, asked for separately.
            stepsNeeded: [
                {
                    why: expect.stringContaining('pressing "Add a choice" 1 time'),
                    presses: [{ control: "Add a choice" }]
                }
            ]
        });
        expect(store.size).toBe(before);
    });

    it("drafts the form as its command and cleaned answers, and no text", async () => {
        const { store, handlers, envelope } = await withKnownForm();
        const answer = (await handlers.draftForm(
            envelope({ command: "poll Friday?", answers: { "config/mode": "Single choice" } })
        )) as { draftId: string };
        const made = store.get(answer.draftId)!;
        expect(made).toMatchObject({ type: "rocketchat-draft", parentId: "room", title: "Create a Poll" });
        expect(made.config).toEqual({
            threadId: "",
            draft: true,
            command: "/poll Friday?",
            answers: { "config/mode": "single" }
        });
    });

    it("makes nothing from answers that do not fit, and says why", async () => {
        const { store, handlers, envelope } = await withKnownForm();
        const before = store.size;
        const answer = (await handlers.draftForm(envelope({ command: "/poll X", answers: { mood: "great" } }))) as {
            refused: string;
        };
        expect(answer.refused).toContain('"mood" is not a field of this form.');
        expect(store.size).toBe(before);
    });

    it("refuses answers for a form nobody has opened, a command with no form, and an unknown one", async () => {
        const { handlers, envelope } = world({});
        expect(
            ((await handlers.draftForm(envelope({ command: "/poll X", answers: { a: "b" } }))) as { refused: string })
                .refused
        ).toContain("not known on this server yet");
        expect(
            ((await handlers.draftForm(envelope({ command: "/topic X" }))) as { refused: string }).refused
        ).toContain("opens no form");
        expect(((await handlers.draftForm(envelope({ command: "/nope" }))) as { refused: string }).refused).toContain(
            "Commands that open a form: /poll"
        );
        // Without answers a form nobody has opened can still be drafted: the person fills it in.
        expect(await handlers.draftForm(envelope({ command: "/poll X" }))).toMatchObject({ command: "/poll X" });
    });

    it("replaces an earlier form draft of the room's", async () => {
        const { store, handlers, envelope } = await withKnownForm();
        await handlers.draftForm(
            envelope({ draftId: "draft", command: "/poll Other?", answers: { question: "Other?" } })
        );
        const config = store.get("draft")!.config as Record<string, unknown>;
        expect(config.form).toBeUndefined();
        expect(config).toMatchObject({ command: "/poll Other?", answers: { "poll/question": "Other?" } });
    });
});

describe("the agent's steps in a form draft", () => {
    it("opens the form, sets a menu and adds a choice, then says what the form holds", async () => {
        const made = world({ opens: true, press: () => readAnswer(recorded.addChoice) });
        const { store, calls, handlers, envelope } = made;
        // Somebody opened /poll once, so its fields are known; then the agent drafts and steps.
        await handlers.runCommand(envelope({ draftId: "draft", text: "/poll Lunch?" }));
        const drafted = (await handlers.draftForm(
            envelope({ command: "/poll Friday?", answers: { options: ["A", "B", "C"], mode: "single" } })
        )) as { draftId: string };
        const answer = (await handlers.formSteps(
            envelope({
                draftId: drafted.draftId,
                command: "/poll Friday?",
                presses: [{ control: "config/mode", value: "Single choice" }, { control: "Add a choice" }]
            })
        )) as { done: string[]; fields: { field: string; value: unknown }[]; waiting?: unknown };
        expect(answer.done).toEqual([
            "opened /poll Friday?",
            "set config/mode to Single choice",
            "pressed Add a choice"
        ]);
        const presses = calls.filter((call) => call.kind === "press").map((call) => call.request);
        expect(presses[0]).toMatchObject({ blockId: "config", actionId: "mode", value: "single" });
        expect(presses[1]).toMatchObject({ actionId: "addChoice" });
        expect(answer.fields.find((field) => field.field === "poll/option-2")?.value).toBe("C");
        expect(answer.waiting).toBeUndefined();
        expect(readForm(store.get(drafted.draftId)!.config as Record<string, unknown>)).toBeDefined();
    });

    it("stops at a control the form does not have, and never offers the submit", async () => {
        const { handlers, envelope } = world({ opens: true });
        await handlers.runCommand(envelope({ draftId: "draft", text: "/poll Lunch?" }));
        const answer = (await handlers.formSteps(
            envelope({ draftId: "draft", command: "/poll Lunch?", presses: [{ control: "Create" }] })
        )) as {
            refused: string;
            done: string[];
        };
        expect(answer.refused).toContain('The form has no control "Create"');
        expect(answer.refused).toContain("The submit is the person's.");
        expect(answer.done).toEqual([]);
    });

    it("runs nothing but an app's command, whatever the draft was changed to since (M15)", async () => {
        const { store, calls, handlers, envelope } = world({ opens: true });
        // A draft's config is anybody's with `edit` on the room: a built-in, or a second line, in place of
        // the form draftForm checked, is refused before anything reaches the server.
        for (const command of ["/topic Hijacked", "/poll Lunch?\n/topic Hijacked"]) {
            store.set("draft", container("draft", "rocketchat-draft", "room", { threadId: "", draft: true, command }));
            const answer = (await handlers.formSteps(
                envelope({ draftId: "draft", command, presses: ["Add a choice"] })
            )) as {
                refused: string;
            };
            expect(answer.refused).toContain("is not one line naming an app's command");
        }
        expect(calls).toEqual([]);
    });
});

describe("the agent's steps name the command they run (review 2026-12-14, M15)", () => {
    it("refuses steps whose command is missing or is not the draft's, before anything is sent", async () => {
        const { store, calls, handlers, envelope } = world({ opens: true });
        store.set(
            "draft",
            container("draft", "rocketchat-draft", "room", { threadId: "", draft: true, command: "/poll Lunch?" })
        );
        for (const command of [undefined, "", "/poll Dinner?"]) {
            const answer = (await handlers.formSteps(
                envelope({ draftId: "draft", ...(command === undefined ? {} : { command }), presses: ["Add a choice"] })
            )) as { refused: string };
            expect(answer.refused).toContain('That draft\'s form is "/poll Lunch?"');
        }
        expect(calls).toEqual([]);
    });

    it("takes the line with or without its slash, and the line the open form was opened with", async () => {
        const { calls, handlers, envelope } = world({ opens: true, press: () => readAnswer(recorded.addChoice) });
        await handlers.runCommand(envelope({ draftId: "draft", text: "/poll Lunch?" }));
        const answer = (await handlers.formSteps(
            envelope({ draftId: "draft", command: "poll Lunch?", presses: ["Add a choice"] })
        )) as { done: string[] };
        expect(answer.done).toEqual(["pressed Add a choice"]);
        expect(calls.map((call) => call.kind)).toEqual(["run", "press"]);
    });

    it("opens again a form somebody wrote onto the draft, rather than pressing it", async () => {
        const { store, calls, handlers, envelope } = world({
            opens: true,
            press: () => readAnswer(recorded.addChoice)
        });
        store.set(
            "draft",
            container("draft", "rocketchat-draft", "room", {
                threadId: "",
                draft: true,
                form: {
                    view: { ...(recorded.open.view as object), appId: "another-app" },
                    command: "poll",
                    openedAt: ""
                }
            })
        );
        const answer = (await handlers.formSteps(
            envelope({ draftId: "draft", command: "/poll", presses: ["Add a choice"] })
        )) as { done: string[] };
        expect(answer.done).toEqual(["opened /poll", "pressed Add a choice"]);
        const press = calls.find((call) => call.kind === "press")!.request as Record<string, unknown>;
        expect(press.appId).toBe(recorded.open.appId);
    });
});

describe("the agent's steps, as it actually writes them", () => {
    async function known() {
        const made = world({ opens: true, press: () => readAnswer(recorded.addChoice) });
        await made.handlers.runCommand(made.envelope({ draftId: "draft", text: "/poll Lunch?" }));
        return made;
    }

    it("drafts, opens and presses in one call, with presses as plain words", async () => {
        const { store, calls, handlers, envelope } = await known();
        const answer = (await handlers.draftForm(
            envelope({
                command: "/poll",
                answers: { question: "Q", options: ["A", "B", "C"] },
                presses: ["Add a choice"]
            })
        )) as { draftId: string; done: string[]; waiting?: unknown };
        expect(answer.done).toEqual(["opened /poll", "pressed Add a choice"]);
        expect(answer.waiting).toBeUndefined();
        expect(calls.filter((call) => call.kind === "press")).toHaveLength(1);
        expect(readForm(store.get(answer.draftId)!.config as Record<string, unknown>)).toBeDefined();
    });

    it("refuses an argument it does not take, rather than doing nothing quietly", async () => {
        const { handlers, envelope } = await known();
        const answer = (await handlers.formSteps(
            envelope({ draftId: "draft", command: "/poll Lunch?", press: "Add a choice" })
        )) as {
            refused: string;
        };
        expect(answer.refused).toContain("Unknown argument press");
        expect(answer.refused).toContain("`presses`");
    });

    it("says so when there is nothing to do", async () => {
        const { handlers, envelope } = await known();
        const answer = (await handlers.formSteps(envelope({ draftId: "draft", command: "/poll Lunch?" }))) as {
            refused: string;
        };
        expect(answer.refused).toContain("nothing to do");
    });
});

describe("the draft's text after its command ran, written by the service", () => {
    it("empties a draft the form took the place of", async () => {
        const { handlers, envelope, texts } = world({ opens: true });
        texts.set("draft", "/poll Lunch?");
        await handlers.runCommand(envelope({ draftId: "draft", text: "/poll Lunch?" }));
        expect(texts.get("draft")).toBe("");
    });

    it("leaves the lines after the command, whether a form opened or not", async () => {
        const opened = world({ opens: true });
        opened.texts.set("draft", "/poll Lunch?\nSee you there");
        await opened.handlers.runCommand(opened.envelope({ draftId: "draft", text: "/poll Lunch?\nSee you there" }));
        expect(opened.texts.get("draft")).toBe("See you there");
        const ran = world({});
        ran.texts.set("draft", "/topic Friday\nand hi");
        await ran.handlers.runCommand(ran.envelope({ draftId: "draft", text: "/topic Friday\nand hi" }));
        expect(ran.texts.get("draft")).toBe("and hi");
    });

    it("does not overwrite what was typed while the command ran", async () => {
        const { handlers, envelope, texts } = world({ opens: true });
        texts.set("draft", "/poll Lunch? and more typed since");
        await handlers.runCommand(envelope({ draftId: "draft", text: "/poll Lunch?" }));
        expect(texts.get("draft")).toBe("/poll Lunch? and more typed since");
    });
});
