import { randomUUID } from "node:crypto";
import type { Container, PluginRpcEnvelope, UpdateContainerRequest } from "@note/protocol";
import type { CreateContainerInput, Logger } from "@note/plugin-sdk-server";
import { commandIn, readCommands } from "../src/lib/commands.js";
import {
    checkAnswers,
    describeForm,
    readKnownForm,
    findViewAction,
    readForm,
    readFormValues,
    readView,
    viewFits,
    viewState,
    type FormValues,
    type StoredForm,
    type UiView
} from "../src/lib/surface.js";
import { record, type UiAnswer } from "../src/lib/uikit.js";
import type { SurfaceEvent } from "./surfaces.js";

/**
 * Slash commands and the forms apps open for them, as the service runs them (ADR 0231).
 *
 * Three gestures, each a person's press and none of them the agent's — they are RPC actions the
 * manifest does not declare, so the platform asks for `edit` on the room and no tool reaches them:
 *
 * - **`runCommand`** runs the command on the first line of a draft. An app's command usually answers
 *   by opening a form, and **a form is the whole of a draft, never a part of one**: when the command
 *   was all the draft said, the form takes its place (`form`, and the browser empties the text); when
 *   more was written after it, the form goes into a draft of its own and the rest stays where it was,
 *   a message. Either way the form's draft stays — half-filled, reopened later, or filled in by the
 *   agent's `answers` — until it is submitted or thrown away. A command that opens nothing has done
 *   what it does, and its draft goes — unless the server answered with something to read ("User not
 *   found"), when it stays to be corrected, or more was written after it, which stays as a message.
 * - **`formAction`** presses something inside the form ("Add a choice"), checked against the stored
 *   view as a press in a message is checked against its stored blocks.
 * - **`submitForm`** submits it. The values come from the window that showed them, and only fields the
 *   stored view has are sent (`viewState`): what is submitted is what somebody was shown.
 *
 * A refusal is an answer (`{ refused }`), never a throw: the platform turns every thrown service error
 * into "the service refused that action", and the app's own words are what the person needs.
 */

/** The parts of a RocketChat account this needs. `RocketChatSource` is one. */
export interface FormSource {
    runCommand(request: {
        command: string;
        params: string;
        roomId: string;
        threadId?: string;
        triggerId: string;
    }): Promise<void>;
    viewAction(request: {
        appId: string;
        viewId: string;
        roomId: string;
        blockId: string;
        actionId: string;
        value: string | undefined;
        triggerId: string;
    }): Promise<UiAnswer>;
    submitView(request: {
        appId: string;
        viewId: string;
        state: Record<string, Record<string, string | string[]>>;
        triggerId: string;
    }): Promise<UiAnswer>;
    listenForSurfaces(): Promise<SurfaceWatch>;
    close(): Promise<void>;
}

export interface SurfaceWatch {
    wait(triggerId: string, ms: number): Promise<SurfaceEvent | undefined>;
    notices(roomId: string): string[];
    close(): void;
}

export interface FormClient {
    getContainer(id: string): Promise<Container>;
    updateContainer(id: string, patch: UpdateContainerRequest): Promise<Container>;
    createContainer(request: CreateContainerInput): Promise<Container>;
    deleteContainer(id: string): Promise<void>;
}

export interface FormDeps {
    client: FormClient;
    logger: Logger;
    /** The server container above a room or a draft. */
    serverOf(containerId: string): Promise<Container>;
    connect(server: Container): Promise<FormSource>;
    /** Reads the room back at once, so what the app posted appears where it was asked for. */
    echo(serverId: string, room: Container): Promise<void>;
    /** How long to wait for an app's form after the REST call, and for a built-in's notice. */
    waits?: { app: number; builtIn: number; afterPress: number };
}

/** What every answer to the browser is made of. */
export type FormAnswer =
    /** `draftId`: the draft that holds the form — the one that ran it, or a new one beside it (`rest`). */
    | { form: true; draftId?: string; rest?: true; said?: string[] }
    /** `rest`: the draft stays, holding what was written after the command. */
    | { ran: true; kept?: boolean; rest?: true; said?: string[]; surface?: string }
    | { done: true; said?: string[] }
    | { closed: true }
    | { refused: string; fields?: Record<string, string> };

/** How many commands' forms the server container remembers for the agent. */
const MAX_REMEMBERED = 24;

function configOf(container: Container): Record<string, unknown> {
    return (container.config as Record<string, unknown> | null) ?? {};
}

function textAt(container: Container, key: string): string {
    const value = configOf(container)[key];
    return typeof value === "string" ? value : "";
}

function message(error: unknown, fallback: string): string {
    return error instanceof Error && error.message ? error.message : fallback;
}

function sameJson(left: unknown, right: unknown): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
}

export function formHandlers(deps: FormDeps) {
    const waits = deps.waits ?? { app: 3_000, builtIn: 800, afterPress: 1_200 };

    /** The draft a gesture is about, which must be in the room the platform checked. */
    async function draftIn(envelope: PluginRpcEnvelope, draftId: unknown): Promise<Container | string> {
        if (typeof draftId !== "string" || !draftId) {
            return "Which draft?";
        }
        const draft = await deps.client.getContainer(draftId).catch(() => undefined);
        if (!draft || draft.deletedAt) {
            return "That draft is gone.";
        }
        if (draft.type !== "rocketchat-draft" || draft.parentId !== envelope.containerId) {
            throw new Error("That draft does not belong to this room.");
        }
        return draft;
    }

    /** The room, its upstream id and its server. */
    async function placeOf(
        envelope: PluginRpcEnvelope
    ): Promise<{ room: Container; roomId: string; server: Container }> {
        const room = await deps.client.getContainer(envelope.containerId);
        const roomId = textAt(room, "channelId");
        if (room.type !== "rocketchat-channel" || !roomId) {
            throw new Error("That is not a mirrored room");
        }
        return { room, roomId, server: await deps.serverOf(room.id) };
    }

    /**
     * The form written onto the draft — over what the draft says *now*, so a window's `formValues`
     * written a moment ago survives — and remembered on the server for the agent.
     */
    async function storeForm(draftId: string, form: StoredForm, values?: FormValues): Promise<void> {
        const current = await deps.client.getContainer(draftId);
        await deps.client.updateContainer(draftId, {
            config: { ...configOf(current), form, ...(values ? { formValues: values } : {}) }
        });
    }

    /**
     * What the command's form asks, kept on the server container (`forms`) so the agent can name the
     * fields of a form it has never been shown (`rocketchat.commands`). The fields, not the view: no
     * value anybody typed, and nothing that changes from one opening to the next, so it is written
     * only when the form itself changes.
     */
    async function remember(server: Container, command: string, view: UiView): Promise<void> {
        const current = await deps.client.getContainer(server.id);
        const config = configOf(current);
        const forms = { ...((config.forms as Record<string, unknown> | undefined) ?? {}) };
        const described = describeForm(view);
        if (sameJson(forms[command], described)) {
            return;
        }
        forms[command] = described;
        const names = Object.keys(forms);
        for (const name of names.slice(0, Math.max(0, names.length - MAX_REMEMBERED))) {
            delete forms[name];
        }
        await deps.client.updateContainer(server.id, { config: { ...config, forms } });
    }

    /** A draft holding nothing but a form: one an app opened beside a message, or from a press. */
    async function formDraft(
        room: Container,
        threadId: string,
        form: StoredForm,
        extra: Record<string, unknown> = {}
    ): Promise<Container> {
        return deps.client.createContainer({
            type: "rocketchat-draft",
            parentId: room.id,
            title: form.view.title?.text.slice(0, 120) || "Form",
            config: { threadId, draft: true, form, ...extra }
        });
    }

    /** A view the app sent, if it is a modal this can hold. */
    function modalOf(type: string, raw: unknown): UiView | undefined {
        if (!type.startsWith("modal")) {
            return undefined;
        }
        const view = readView(raw);
        return view && viewFits(view) ? view : undefined;
    }

    /** Opens the socket a gesture listens on, runs it, and closes both. */
    async function listening<T>(
        server: Container,
        act: (source: FormSource, watch: SurfaceWatch, triggerId: string) => Promise<T>
    ): Promise<T | { refused: string }> {
        const source = await deps.connect(server);
        let watch: SurfaceWatch;
        try {
            watch = await source.listenForSurfaces();
        } catch (error) {
            await source.close();
            return { refused: message(error, "Could not reach RocketChat.") };
        }
        try {
            return await act(source, watch, randomUUID());
        } finally {
            watch.close();
            await source.close();
        }
    }

    /**
     * What an app's answer to a press or a submit leaves the draft as. A redrawn or second form is
     * stored; a refusal keeps what was typed and says which field; anything else is the app accepting.
     */
    async function settle(
        draft: Container,
        form: StoredForm,
        answer: UiAnswer,
        values: FormValues,
        watch: SurfaceWatch,
        triggerId: string
    ): Promise<"stored" | "accepted" | "closed" | { refused: string; fields?: Record<string, string> }> {
        if (answer.kind === "error") {
            await storeForm(draft.id, form, values);
            return { refused: answer.message, ...(answer.fields ? { fields: answer.fields } : {}) };
        }
        if (answer.kind === "close") {
            return "closed";
        }
        let view = answer.kind === "view" ? modalOf(`${answer.surface}.`, answer.view) : undefined;
        if (answer.kind === "view" && !view) {
            return {
                refused: `The app wants to show a ${answer.surface} here, which Note does not draw. Finish in RocketChat.`
            };
        }
        if (!view) {
            // Accepted in the reply; a second form, if there is one, comes on the stream.
            const event = await watch.wait(triggerId, waits.afterPress);
            view = event ? modalOf(event.type, event.view) : undefined;
        }
        if (!view) {
            return "accepted";
        }
        await storeForm(draft.id, { ...form, view, openedAt: form.openedAt }, values);
        return "stored";
    }

    /**
     * What the agent asked for, checked (ADR 0231): the command a form draft is, and its answers
     * cleaned against the form as this server knows it — or the reason it cannot be drafted, in words
     * the agent can act on. Shared by `rocketchat.checkForm`, which only answers, and
     * `rocketchat.draftForm`, which then writes the draft; so a person is asked to approve only a draft
     * that will be made, and no draft holds answers its form cannot take.
     */
    async function checked(
        envelope: PluginRpcEnvelope
    ): Promise<{ line: string; title: string; answers: Record<string, string | string[]> } | { refused: string }> {
        const payload = (envelope.payload ?? {}) as { command?: unknown; answers?: unknown };
        const { server } = await placeOf(envelope);
        const config = configOf(server);
        const commands = readCommands(config);
        const withForms = commands.filter((command) => command.appId).map((command) => `/${command.command}`);
        const typed = typeof payload.command === "string" ? payload.command.trim() : "";
        const call = commandIn(typed.startsWith("/") ? typed : `/${typed}`, commands);
        if (!call) {
            return {
                refused:
                    `"${typed}" is not a command on this server. ` +
                    (withForms.length > 0
                        ? `Commands that open a form: ${withForms.join(", ")}.`
                        : "No command here opens a form.")
            };
        }
        const name = call.command.command;
        if (!call.command.appId) {
            return {
                refused: `/${name} opens no form. Draft it as a message whose content is the command line (create_container).`
            };
        }
        if (call.rest) {
            return { refused: "The command is one line: the command and what follows it on that line." };
        }
        const line = `/${name}${call.args ? ` ${call.args}` : ""}`;
        const answers = payload.answers;
        const given = Array.isArray(answers) ? answers.length > 0 : Object.keys(record(answers) ?? {}).length > 0;
        const known = readKnownForm(record(config.forms)?.[name]);
        if (!given) {
            return { line, title: known?.title || `/${name}`, answers: {} };
        }
        if (!known) {
            return {
                refused:
                    `The form /${name} opens is not known on this server yet — nobody has opened it in Note. Draft ` +
                    "it without answers (the arguments on the command line are passed to the app), and the " +
                    "person fills the form in."
            };
        }
        const result = checkAnswers(known, answers);
        if ("problems" in result) {
            return { refused: `These answers do not fit the form /${name} opens:\n- ${result.problems.join("\n- ")}` };
        }
        return { line, title: known.title || `/${name}`, answers: result.answers };
    }

    return {
        /** Runs the command the draft's text starts with (ADR 0231). */
        async runCommand(envelope: PluginRpcEnvelope): Promise<FormAnswer> {
            const payload = (envelope.payload ?? {}) as { draftId?: unknown; text?: unknown; threadId?: unknown };
            const draft = await draftIn(envelope, payload.draftId);
            if (typeof draft === "string") {
                return { refused: draft };
            }
            const { room, roomId, server } = await placeOf(envelope);
            const text = typeof payload.text === "string" ? payload.text : "";
            const call = commandIn(text, readCommands(configOf(server)));
            if (!call) {
                return { refused: "This server has no such command." };
            }
            const threadId = typeof payload.threadId === "string" ? payload.threadId : "";
            const answer = await listening(server, async (source, watch, triggerId): Promise<FormAnswer> => {
                try {
                    await source.runCommand({
                        command: call.command.command,
                        params: call.args,
                        roomId,
                        ...(threadId ? { threadId } : {}),
                        triggerId
                    });
                } catch (error) {
                    return { refused: message(error, `RocketChat did not run /${call.command.command}.`) };
                }
                const event = await watch.wait(triggerId, call.command.appId ? waits.app : waits.builtIn);
                const said = watch.notices(roomId);
                const view = event ? modalOf(event.type, event.view) : undefined;
                if (view) {
                    const form: StoredForm = {
                        view,
                        command: call.command.command,
                        ...(call.args ? { args: call.args } : {}),
                        openedAt: new Date().toISOString()
                    };
                    await remember(server, call.command.command, view).catch((error: unknown) =>
                        deps.logger.warn("could not remember a command's form", error)
                    );
                    const told = said.length > 0 ? { said } : {};
                    if (!call.rest) {
                        // The form takes the draft's place, and the line the agent drafted it as with it.
                        const config: Record<string, unknown> = { ...configOf(draft), form };
                        delete config.command;
                        await deps.client.updateContainer(draft.id, { config });
                        return { form: true, draftId: draft.id, ...told };
                    }
                    // More was written after the command: that is a message, and the form is a draft
                    // of its own. The agent's answers were for the form, so they go with it.
                    const left = { ...configOf(draft) };
                    const { answers } = left;
                    const held = await formDraft(room, threadId, form, answers ? { answers } : {});
                    if (answers || left.command) {
                        delete left.answers;
                        delete left.command;
                        await deps.client.updateContainer(draft.id, { config: left });
                    }
                    return { form: true, draftId: held.id, rest: true, ...told };
                }
                if (said.length > 0) {
                    // The server answered with words and opened nothing: usually "that did not work".
                    // The draft stays, so the command can be corrected rather than typed again.
                    return { ran: true, kept: true, said };
                }
                const surface = event ? { surface: event.type.split(".")[0] } : {};
                if (call.rest) {
                    return { ran: true, rest: true, ...surface };
                }
                await deps.client.deleteContainer(draft.id).catch(() => undefined);
                return { ran: true, ...surface };
            });
            if ("ran" in answer || "form" in answer) {
                await deps
                    .echo(server.id, room)
                    .catch((error: unknown) => deps.logger.warn("could not read a room back after a command", error));
            }
            return answer;
        },

        /** Presses a button, or picks from a menu, inside the draft's form. */
        async formAction(envelope: PluginRpcEnvelope): Promise<FormAnswer> {
            const payload = (envelope.payload ?? {}) as {
                draftId?: unknown;
                blockId?: unknown;
                actionId?: unknown;
                value?: unknown;
                values?: unknown;
            };
            const draft = await draftIn(envelope, payload.draftId);
            if (typeof draft === "string") {
                return { refused: draft };
            }
            const form = readForm(configOf(draft));
            if (!form) {
                return { refused: "That form is not open any more." };
            }
            const press = {
                blockId: typeof payload.blockId === "string" ? payload.blockId : "",
                actionId: typeof payload.actionId === "string" ? payload.actionId : "",
                ...(typeof payload.value === "string" ? { value: payload.value } : {})
            };
            const action = findViewAction(form.view, press);
            if (!action) {
                return { refused: "That is no longer in the form. It may have changed since it was drawn." };
            }
            const values = readFormValues({ formValues: payload.values });
            const { roomId, server } = await placeOf(envelope);
            return listening(server, async (source, watch, triggerId): Promise<FormAnswer> => {
                let answer: UiAnswer;
                try {
                    answer = await source.viewAction({
                        appId: action.appId,
                        viewId: form.view.id,
                        roomId,
                        blockId: action.blockId,
                        actionId: action.actionId,
                        value: action.value,
                        triggerId
                    });
                } catch (error) {
                    return { refused: message(error, "The app did not take that.") };
                }
                const settled = await settle(draft, form, answer, values, watch, triggerId);
                if (settled === "closed") {
                    await deps.client.deleteContainer(draft.id).catch(() => undefined);
                    return { closed: true };
                }
                if (typeof settled === "object") {
                    return settled;
                }
                if (settled === "accepted") {
                    await storeForm(draft.id, form, values);
                }
                return { form: true };
            });
        },

        /** Submits the draft's form with what the window showed. */
        async submitForm(envelope: PluginRpcEnvelope): Promise<FormAnswer> {
            const payload = (envelope.payload ?? {}) as { draftId?: unknown; values?: unknown };
            const draft = await draftIn(envelope, payload.draftId);
            if (typeof draft === "string") {
                return { refused: draft };
            }
            const form = readForm(configOf(draft));
            if (!form) {
                return { refused: "That form is not open any more." };
            }
            const values = readFormValues({ formValues: payload.values });
            const { room, roomId, server } = await placeOf(envelope);
            const answer = await listening(server, async (source, watch, triggerId): Promise<FormAnswer> => {
                let reply: UiAnswer;
                try {
                    reply = await source.submitView({
                        appId: form.view.appId,
                        viewId: form.view.id,
                        state: viewState(form.view, values),
                        triggerId
                    });
                } catch (error) {
                    await storeForm(draft.id, form, values);
                    return { refused: message(error, "The app did not take that.") };
                }
                const settled = await settle(draft, form, reply, values, watch, triggerId);
                if (typeof settled === "object") {
                    return settled;
                }
                if (settled === "stored") {
                    return { form: true };
                }
                const said = watch.notices(roomId);
                await deps.client.deleteContainer(draft.id).catch(() => undefined);
                return { done: true, ...(said.length > 0 ? { said } : {}) };
            });
            if ("done" in answer) {
                await deps
                    .echo(server.id, room)
                    .catch((error: unknown) => deps.logger.warn("could not read a room back after a form", error));
            }
            return answer;
        },

        /**
         * A form an app opened in answer to a press in a **message** (ADR 0230's `view`), put into a
         * new draft in the room so it is drawn, kept and submitted like any other. Answers with the
         * draft, or nothing when the view is not a modal this can hold.
         */
        async draftForPress(
            room: Container,
            threadId: string,
            answer: UiAnswer
        ): Promise<{ draftId: string } | undefined> {
            if (answer.kind !== "view") {
                return undefined;
            }
            const view = modalOf(`${answer.surface}.`, answer.view);
            if (!view) {
                return undefined;
            }
            const draft = await formDraft(room, threadId, { view, openedAt: new Date().toISOString() });
            return { draftId: draft.id };
        },

        /**
         * The commands this server has, for the agent: what each is, and — for one whose form somebody
         * has opened before — the fields it asks, named the way a draft's `answers` names them.
         */
        async commands(envelope: PluginRpcEnvelope): Promise<Record<string, unknown>> {
            const server = await deps.serverOf(envelope.containerId);
            const config = configOf(server);
            const forms = (config.forms as Record<string, unknown> | undefined) ?? {};
            return {
                commands: readCommands(config).map((command) => ({
                    command: `/${command.command}`,
                    ...(command.params ? { params: command.params } : {}),
                    ...(command.description ? { description: command.description } : {}),
                    ...(command.appId ? { opensForm: true } : {}),
                    ...(forms[command.command] ? { form: forms[command.command] } : {})
                })),
                howTo:
                    "To draft a form (a command with opensForm), call rocketchat.checkForm with the command " +
                    "line and `answers`, fix what it says does not fit, then rocketchat.draftForm with the " +
                    "same. Name fields as listed (blockId/actionId) or by label; a numbered row " +
                    "(poll/option-0, poll/option-1, …) takes one list under its name, more items than it " +
                    "shows included — they fill in as the person adds the fields. The draft is the form: " +
                    "the person opens it, checks it and submits. A command with no form is a message " +
                    "whose content is the command line."
            };
        },

        /** The agent's answers for a form, checked and cleaned; nothing is written (`rocketchat.checkForm`). */
        async checkForm(envelope: PluginRpcEnvelope): Promise<Record<string, unknown>> {
            const result = await checked(envelope);
            return "refused" in result ? result : { ok: true, command: result.line, answers: result.answers };
        },

        /**
         * A draft that is a form, from the agent (`rocketchat.draftForm`): checked as `checkForm` checks
         * it, then written as `command` and `answers` and no text, so the box draws it as the form's card.
         * With `draftId`, replaces what an earlier one of this room's drafts said instead.
         */
        async draftForm(envelope: PluginRpcEnvelope): Promise<Record<string, unknown>> {
            const result = await checked(envelope);
            if ("refused" in result) {
                return result;
            }
            const payload = (envelope.payload ?? {}) as { title?: unknown; draftId?: unknown };
            const title = (typeof payload.title === "string" && payload.title.trim()) || result.title;
            const config = {
                ...(Object.keys(result.answers).length > 0 ? { answers: result.answers } : {}),
                command: result.line
            };
            if (payload.draftId !== undefined) {
                const draft = await draftIn(envelope, payload.draftId);
                if (typeof draft === "string") {
                    return { refused: draft };
                }
                // What it said before is replaced whole: an opened form, and what was typed into it, are
                // for the old answers.
                const kept = { ...configOf(draft) };
                for (const key of ["answers", "command", "form", "formValues"]) {
                    delete kept[key];
                }
                await deps.client.updateContainer(draft.id, {
                    title: title.slice(0, 200),
                    config: { ...kept, ...config }
                });
                return { draftId: draft.id, ...config };
            }
            const room = await deps.client.getContainer(envelope.containerId);
            const made = await deps.client.createContainer({
                type: "rocketchat-draft",
                parentId: room.id,
                title: title.slice(0, 200),
                config: { threadId: "", draft: true, ...config }
            });
            return { draftId: made.id, ...config };
        }
    };
}
