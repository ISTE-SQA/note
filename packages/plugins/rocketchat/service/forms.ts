import { randomUUID } from "node:crypto";
import {
    configOf,
    configText,
    type Container,
    type PluginRpcEnvelope,
    type UpdateContainerRequest
} from "@note/protocol";
import type { CreateContainerInput, Logger } from "@note/plugin-sdk-server";
import { commandIn, readCommands, type CommandCall } from "../src/lib/commands.js";
import {
    checkAnswers,
    currentValues,
    stepsNeeded,
    describeForm,
    formFields,
    matchAnswers,
    resolveControl,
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
    getContainerText(id: string): Promise<{ text: string }>;
    writeContent(id: string, text: string, mode?: "replace" | "append"): Promise<number>;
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

function message(error: unknown, fallback: string): string {
    return error instanceof Error && error.message ? error.message : fallback;
}

function sameJson(left: unknown, right: unknown): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
}

/** What every gesture below shares: the service's dependencies and the waits it settled on. */
interface FormContext {
    deps: FormDeps;
    waits: { app: number; builtIn: number; afterPress: number };
}

/** A press found in a stored view, as `findViewAction` answers it. */
type ViewAction = NonNullable<ReturnType<typeof findViewAction>>;

/** What `checked` answers when the agent's form can be drafted. */
interface CheckedForm {
    line: string;
    title: string;
    answers: Record<string, string | string[]>;
    steps?: ReturnType<typeof stepsNeeded>;
}

/** A command being run from a draft: where, what was typed, and what it parsed as. */
interface CommandRun {
    draft: Container;
    room: Container;
    roomId: string;
    server: Container;
    text: string;
    call: CommandCall;
    threadId: string;
}

/**
 * The RPC handlers for the three gestures and the agent's form operations (see the comment at the
 * top of this file). Each handler is a module-level function below, given the shared `FormContext`.
 */
export function formHandlers(deps: FormDeps) {
    const ctx: FormContext = { deps, waits: deps.waits ?? { app: 3_000, builtIn: 800, afterPress: 1_200 } };

    return {
        /** Runs the command the draft's text starts with (ADR 0231). */
        runCommand(envelope: PluginRpcEnvelope): Promise<FormAnswer> {
            return runCommand(ctx, envelope);
        },

        /** Presses a button, or picks from a menu, inside the draft's form. */
        formAction(envelope: PluginRpcEnvelope): Promise<FormAnswer> {
            return formAction(ctx, envelope);
        },

        /** Submits the draft's form with what the window showed. */
        submitForm(envelope: PluginRpcEnvelope): Promise<FormAnswer> {
            return submitForm(ctx, envelope);
        },

        /**
         * A form an app opened in answer to a press in a **message** (ADR 0230's `view`), put into a
         * new draft in the room so it is drawn, kept and submitted like any other. Answers with the
         * draft, or nothing when the view is not a modal this can hold.
         */
        draftForPress(room: Container, threadId: string, answer: UiAnswer): Promise<{ draftId: string } | undefined> {
            return draftForPress(ctx, room, threadId, answer);
        },

        /**
         * The commands this server has, for the agent: what each is, and — for one whose form somebody
         * has opened before — the fields it asks, named the way a draft's `answers` names them.
         */
        commands(envelope: PluginRpcEnvelope): Promise<Record<string, unknown>> {
            return commands(ctx, envelope);
        },

        /** The agent's answers for a form, checked and cleaned; nothing is written (`rocketchat.checkForm`). */
        checkForm(envelope: PluginRpcEnvelope): Promise<Record<string, unknown>> {
            return checkForm(ctx, envelope);
        },

        /**
         * A draft that is a form, from the agent (`rocketchat.draftForm`): checked as `checkForm` checks
         * it, then written as `command` and `answers` and no text, so the box draws it as the form's card.
         * With `draftId`, replaces what an earlier one of this room's drafts said instead.
         */
        draftForm(envelope: PluginRpcEnvelope): Promise<Record<string, unknown>> {
            return draftForm(ctx, envelope);
        },

        /**
         * The agent's steps in a form draft (`rocketchat.formSteps`, ADR 0231): opens its form on the
         * server if it is not open yet — running the command, as the person's Open does — and presses
         * the controls it names, in order: buttons and menus, never the submit, which is not a control
         * of the form's and stays the person's. Every step reaches the app on the RocketChat server, so
         * the capability always asks, once, with the steps in the question. Stops at the first step that
         * does not work, and answers with what was done and what the form holds now.
         */
        formSteps(envelope: PluginRpcEnvelope): Promise<Record<string, unknown>> {
            return formSteps(ctx, envelope);
        }
    };
}

/** The draft a gesture is about, which must be in the room the platform checked. */
async function draftIn(ctx: FormContext, envelope: PluginRpcEnvelope, draftId: unknown): Promise<Container | string> {
    if (typeof draftId !== "string" || !draftId) {
        return "Which draft?";
    }
    const draft = await ctx.deps.client.getContainer(draftId).catch(() => undefined);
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
    ctx: FormContext,
    envelope: PluginRpcEnvelope
): Promise<{ room: Container; roomId: string; server: Container }> {
    const room = await ctx.deps.client.getContainer(envelope.containerId);
    const roomId = configText(room, "channelId");
    if (room.type !== "rocketchat-channel" || !roomId) {
        throw new Error("That is not a mirrored room");
    }
    return { room, roomId, server: await ctx.deps.serverOf(room.id) };
}

/**
 * The form written onto the draft — over what the draft says *now*, so a window's `formValues`
 * written a moment ago survives — and remembered on the server for the agent.
 */
async function storeForm(ctx: FormContext, draftId: string, form: StoredForm, values?: FormValues): Promise<void> {
    const current = await ctx.deps.client.getContainer(draftId);
    await ctx.deps.client.updateContainer(draftId, {
        config: { ...configOf(current), form, ...(values ? { formValues: values } : {}) }
    });
}

/**
 * What the command's form asks, kept on the server container (`forms`) so the agent can name the
 * fields of a form it has never been shown (`rocketchat.commands`). The fields, not the view: no
 * value anybody typed, and nothing that changes from one opening to the next, so it is written
 * only when the form itself changes.
 */
async function remember(ctx: FormContext, server: Container, command: string, view: UiView): Promise<void> {
    const current = await ctx.deps.client.getContainer(server.id);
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
    await ctx.deps.client.updateContainer(server.id, { config: { ...config, forms } });
}

/**
 * The draft's text once its command has run: empty when the form took the draft's place, the lines
 * after the command when there were some. Written here, as a full peer, and not by the window that
 * pressed Enter — a window can close between the service's answer and its own edit, and a command
 * line left behind runs again on the next Enter (the class of fault ADR 0164 is about). Only when
 * the text is still what was run, so nothing typed meanwhile is overwritten.
 */
async function leaveText(ctx: FormContext, draftId: string, ran: string, rest: string): Promise<void> {
    try {
        const { text } = await ctx.deps.client.getContainerText(draftId);
        if (text.trim() !== ran.trim()) {
            return;
        }
        await ctx.deps.client.writeContent(draftId, rest, "replace");
    } catch (error) {
        ctx.deps.logger.warn("could not take a command line off its draft", error);
    }
}

/** A draft holding nothing but a form: one an app opened beside a message, or from a press. */
async function formDraft(
    ctx: FormContext,
    room: Container,
    threadId: string,
    form: StoredForm,
    extra: Record<string, unknown> = {}
): Promise<Container> {
    return ctx.deps.client.createContainer({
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
    ctx: FormContext,
    server: Container,
    act: (source: FormSource, watch: SurfaceWatch, triggerId: string) => Promise<T>
): Promise<T | { refused: string }> {
    const source = await ctx.deps.connect(server);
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
    ctx: FormContext,
    draft: Container,
    form: StoredForm,
    answer: UiAnswer,
    values: FormValues,
    watch: SurfaceWatch,
    triggerId: string
): Promise<"stored" | "accepted" | "closed" | { refused: string; fields?: Record<string, string> }> {
    if (answer.kind === "error") {
        await storeForm(ctx, draft.id, form, values);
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
        const event = await watch.wait(triggerId, ctx.waits.afterPress);
        view = event ? modalOf(event.type, event.view) : undefined;
    }
    if (!view) {
        return "accepted";
    }
    await storeForm(ctx, draft.id, { ...form, view, openedAt: form.openedAt }, values);
    return "stored";
}

/**
 * What the agent asked for, checked (ADR 0231): the command a form draft is, and its answers
 * cleaned against the form as this server knows it — or the reason it cannot be drafted, in words
 * the agent can act on. Shared by `rocketchat.checkForm`, which only answers, and
 * `rocketchat.draftForm`, which then writes the draft; so a person is asked to approve only a draft
 * that will be made, and no draft holds answers its form cannot take.
 */
async function checked(ctx: FormContext, envelope: PluginRpcEnvelope): Promise<CheckedForm | { refused: string }> {
    const payload = (envelope.payload ?? {}) as { command?: unknown; answers?: unknown };
    const { server } = await placeOf(ctx, envelope);
    const config = configOf(server);
    const commands = readCommands(config);
    const typed = typeof payload.command === "string" ? payload.command.trim() : "";
    const call = commandIn(typed.startsWith("/") ? typed : `/${typed}`, commands);
    if (!call) {
        return { refused: notACommand(typed, commands) };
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
    return {
        line,
        title: known.title || `/${name}`,
        answers: result.answers,
        steps: stepsNeeded(known, result.answers)
    };
}

/** The refusal for a command line naming no command of this server, listing those that open a form. */
function notACommand(typed: string, commands: ReturnType<typeof readCommands>): string {
    const withForms = commands.filter((command) => command.appId).map((command) => `/${command.command}`);
    return (
        `"${typed}" is not a command on this server. ` +
        (withForms.length > 0 ? `Commands that open a form: ${withForms.join(", ")}.` : "No command here opens a form.")
    );
}

/** One press in a draft's form, sent to the app, and what it leaves the draft as. */
async function pressOn(
    ctx: FormContext,
    envelope: PluginRpcEnvelope,
    draft: Container,
    form: StoredForm,
    action: ViewAction,
    values: FormValues
): Promise<FormAnswer> {
    const { roomId, server } = await placeOf(ctx, envelope);
    return listening(ctx, server, async (source, watch, triggerId): Promise<FormAnswer> => {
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
        const settled = await settle(ctx, draft, form, answer, values, watch, triggerId);
        if (settled === "closed") {
            await ctx.deps.client.deleteContainer(draft.id).catch(() => undefined);
            return { closed: true };
        }
        if (typeof settled === "object") {
            return settled;
        }
        if (settled === "accepted") {
            await storeForm(ctx, draft.id, form, values);
        }
        return { form: true };
    });
}

async function runCommand(ctx: FormContext, envelope: PluginRpcEnvelope): Promise<FormAnswer> {
    const payload = (envelope.payload ?? {}) as { draftId?: unknown; text?: unknown; threadId?: unknown };
    const draft = await draftIn(ctx, envelope, payload.draftId);
    if (typeof draft === "string") {
        return { refused: draft };
    }
    const { room, roomId, server } = await placeOf(ctx, envelope);
    const text = typeof payload.text === "string" ? payload.text : "";
    const call = commandIn(text, readCommands(configOf(server)));
    if (!call) {
        return { refused: "This server has no such command." };
    }
    const threadId = typeof payload.threadId === "string" ? payload.threadId : "";
    const run: CommandRun = { draft, room, roomId, server, text, call, threadId };
    const answer = await listening(ctx, server, (source, watch, triggerId) =>
        sendCommand(ctx, run, source, watch, triggerId)
    );
    if ("ran" in answer || "form" in answer) {
        await ctx.deps
            .echo(server.id, room)
            .catch((error: unknown) => ctx.deps.logger.warn("could not read a room back after a command", error));
    }
    return answer;
}

/** Runs the command on the socket `listening` opened, and settles the draft by what came back. */
async function sendCommand(
    ctx: FormContext,
    run: CommandRun,
    source: FormSource,
    watch: SurfaceWatch,
    triggerId: string
): Promise<FormAnswer> {
    const { call, roomId, threadId, draft, text } = run;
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
    const event = await watch.wait(triggerId, call.command.appId ? ctx.waits.app : ctx.waits.builtIn);
    const said = watch.notices(roomId);
    const view = event ? modalOf(event.type, event.view) : undefined;
    if (view) {
        return formOpened(ctx, run, view, said);
    }
    if (said.length > 0) {
        // The server answered with words and opened nothing: usually "that did not work".
        // The draft stays, so the command can be corrected rather than typed again.
        return { ran: true, kept: true, said };
    }
    const surface = event ? { surface: event.type.split(".")[0] } : {};
    if (call.rest) {
        await leaveText(ctx, draft.id, text, call.rest);
        return { ran: true, rest: true, ...surface };
    }
    await ctx.deps.client.deleteContainer(draft.id).catch(() => undefined);
    return { ran: true, ...surface };
}

/**
 * The command opened a form: it is remembered for the agent and takes the draft's place — or, when
 * more was written after the command, goes into a draft of its own beside it.
 */
async function formOpened(ctx: FormContext, run: CommandRun, view: UiView, said: string[]): Promise<FormAnswer> {
    const { call, draft, room, server, text, threadId } = run;
    const form: StoredForm = {
        view,
        command: call.command.command,
        ...(call.args ? { args: call.args } : {}),
        openedAt: new Date().toISOString()
    };
    await remember(ctx, server, call.command.command, view).catch((error: unknown) =>
        ctx.deps.logger.warn("could not remember a command's form", error)
    );
    const told = said.length > 0 ? { said } : {};
    if (!call.rest) {
        // The form takes the draft's place, and the line the agent drafted it as with it.
        const config: Record<string, unknown> = { ...configOf(draft), form };
        delete config.command;
        await ctx.deps.client.updateContainer(draft.id, { config });
        await leaveText(ctx, draft.id, text, "");
        return { form: true, draftId: draft.id, ...told };
    }
    // More was written after the command: that is a message, and the form is a draft
    // of its own. The agent's answers were for the form, so they go with it.
    const left = { ...configOf(draft) };
    const { answers } = left;
    const held = await formDraft(ctx, room, threadId, form, answers ? { answers } : {});
    await leaveText(ctx, draft.id, text, call.rest);
    if (answers || left.command) {
        delete left.answers;
        delete left.command;
        await ctx.deps.client.updateContainer(draft.id, { config: left });
    }
    return { form: true, draftId: held.id, rest: true, ...told };
}

/**
 * The draft a gesture on a form is about ({@link draftIn}) with the form it holds, or the refusal the
 * browser is answered with when the draft is gone or its form has closed.
 */
async function openFormIn(
    ctx: FormContext,
    envelope: PluginRpcEnvelope,
    draftId: unknown
): Promise<{ draft: Container; form: StoredForm } | { refused: string }> {
    const draft = await draftIn(ctx, envelope, draftId);
    if (typeof draft === "string") {
        return { refused: draft };
    }
    const form = readForm(configOf(draft));
    if (!form) {
        return { refused: "That form is not open any more." };
    }
    return { draft, form };
}

async function formAction(ctx: FormContext, envelope: PluginRpcEnvelope): Promise<FormAnswer> {
    const payload = (envelope.payload ?? {}) as {
        draftId?: unknown;
        blockId?: unknown;
        actionId?: unknown;
        value?: unknown;
        values?: unknown;
    };
    const open = await openFormIn(ctx, envelope, payload.draftId);
    if ("refused" in open) {
        return open;
    }
    const { draft, form } = open;
    const press = {
        blockId: typeof payload.blockId === "string" ? payload.blockId : "",
        actionId: typeof payload.actionId === "string" ? payload.actionId : "",
        ...(typeof payload.value === "string" ? { value: payload.value } : {})
    };
    const action = findViewAction(form.view, press);
    if (!action) {
        return { refused: "That is no longer in the form. It may have changed since it was drawn." };
    }
    return pressOn(ctx, envelope, draft, form, action, readFormValues({ formValues: payload.values }));
}

async function submitForm(ctx: FormContext, envelope: PluginRpcEnvelope): Promise<FormAnswer> {
    const payload = (envelope.payload ?? {}) as { draftId?: unknown; values?: unknown };
    const open = await openFormIn(ctx, envelope, payload.draftId);
    if ("refused" in open) {
        return open;
    }
    const { draft, form } = open;
    const values = readFormValues({ formValues: payload.values });
    const { room, roomId, server } = await placeOf(ctx, envelope);
    const answer = await listening(ctx, server, async (source, watch, triggerId): Promise<FormAnswer> => {
        let reply: UiAnswer;
        try {
            reply = await source.submitView({
                appId: form.view.appId,
                viewId: form.view.id,
                state: viewState(form.view, values),
                triggerId
            });
        } catch (error) {
            await storeForm(ctx, draft.id, form, values);
            return { refused: message(error, "The app did not take that.") };
        }
        const settled = await settle(ctx, draft, form, reply, values, watch, triggerId);
        if (typeof settled === "object") {
            return settled;
        }
        if (settled === "stored") {
            return { form: true };
        }
        const said = watch.notices(roomId);
        await ctx.deps.client.deleteContainer(draft.id).catch(() => undefined);
        return { done: true, ...(said.length > 0 ? { said } : {}) };
    });
    if ("done" in answer) {
        await ctx.deps
            .echo(server.id, room)
            .catch((error: unknown) => ctx.deps.logger.warn("could not read a room back after a form", error));
    }
    return answer;
}

async function draftForPress(
    ctx: FormContext,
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
    const draft = await formDraft(ctx, room, threadId, { view, openedAt: new Date().toISOString() });
    return { draftId: draft.id };
}

async function commands(ctx: FormContext, envelope: PluginRpcEnvelope): Promise<Record<string, unknown>> {
    const server = await ctx.deps.serverOf(envelope.containerId);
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
            "To draft a form (a command with opensForm): call rocketchat.checkForm with the command " +
            "line and `answers` and fix what it says does not fit; then rocketchat.draftForm with the " +
            "same and, as `presses`, the stepsNeeded checkForm listed — one call, one approval, and " +
            "the form is complete on the server. Name fields as listed (blockId/actionId) or by " +
            "label; a numbered row (poll/option-0, poll/option-1, …) takes one list under its name. " +
            "rocketchat.formSteps presses more in a draft that exists. The person opens it and " +
            "submits. A command with no form is a message whose content is the command line."
    };
}

async function checkForm(ctx: FormContext, envelope: PluginRpcEnvelope): Promise<Record<string, unknown>> {
    const result = await checked(ctx, envelope);
    return "refused" in result
        ? result
        : {
              ok: true,
              command: result.line,
              answers: result.answers,
              ...(result.steps?.length ? { stepsNeeded: result.steps } : {})
          };
}

async function draftForm(ctx: FormContext, envelope: PluginRpcEnvelope): Promise<Record<string, unknown>> {
    const result = await checked(ctx, envelope);
    if ("refused" in result) {
        return result;
    }
    const payload = (envelope.payload ?? {}) as { title?: unknown; draftId?: unknown; presses?: unknown };
    const title = (typeof payload.title === "string" && payload.title.trim()) || result.title;
    const config = {
        ...(Object.keys(result.answers).length > 0 ? { answers: result.answers } : {}),
        command: result.line
    };
    const written = await writeFormDraft(ctx, envelope, payload.draftId, title, config);
    if (typeof written !== "string") {
        return written;
    }
    const draftId = written;
    // With `presses`, the steps on the server too — one approval, which showed them.
    if (Array.isArray(payload.presses) && payload.presses.length > 0) {
        return { draftId, ...config, ...(await steps(ctx, envelope, draftId, payload.presses)) };
    }
    return { draftId, ...config, ...(result.steps?.length ? { stepsNeeded: result.steps } : {}) };
}

/**
 * Writes `draftForm`'s `command` and `answers`: over the room's draft `draftId` names when one was
 * given, into a new draft otherwise. Answers with the draft's id, or the refusal `draftIn` gave.
 */
async function writeFormDraft(
    ctx: FormContext,
    envelope: PluginRpcEnvelope,
    draftId: unknown,
    title: string,
    config: Record<string, unknown>
): Promise<string | { refused: string }> {
    if (draftId !== undefined) {
        const draft = await draftIn(ctx, envelope, draftId);
        if (typeof draft === "string") {
            return { refused: draft };
        }
        // What it said before is replaced whole: an opened form, and what was typed into it, are
        // for the old answers.
        const kept = { ...configOf(draft) };
        for (const key of ["answers", "command", "form", "formValues"]) {
            delete kept[key];
        }
        await ctx.deps.client.updateContainer(draft.id, {
            title: title.slice(0, 200),
            config: { ...kept, ...config }
        });
        return draft.id;
    }
    const room = await ctx.deps.client.getContainer(envelope.containerId);
    const made = await ctx.deps.client.createContainer({
        type: "rocketchat-draft",
        parentId: room.id,
        title: title.slice(0, 200),
        config: { threadId: "", draft: true, ...config }
    });
    return made.id;
}

async function formSteps(ctx: FormContext, envelope: PluginRpcEnvelope): Promise<Record<string, unknown>> {
    const payload = (envelope.payload ?? {}) as Record<string, unknown>;
    const unknown = Object.keys(payload).filter((key) => key !== "draftId" && key !== "presses");
    if (unknown.length > 0) {
        return {
            refused:
                `Unknown argument${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")}. This takes ` +
                '`draftId` and `presses`: ["Add a choice", { "control": "config/mode", "value": "single" }].'
        };
    }
    return steps(ctx, envelope, payload.draftId, payload.presses);
}

/** How a step that did not work ends `steps`: the reason, what was done, and the form as it stands. */
type StopStep = (why: string) => Promise<Record<string, unknown>>;

/**
 * The steps in a form draft (ADR 0231), for `rocketchat.formSteps` and for `rocketchat.draftForm`
 * given `presses`: opens the form on the server if it is not open yet, then presses each control in
 * order. A press is a control's name, or `{ control, value }` for a menu.
 */
async function steps(
    ctx: FormContext,
    envelope: PluginRpcEnvelope,
    draftId: unknown,
    given: unknown
): Promise<Record<string, unknown>> {
    const presses = (Array.isArray(given) ? given : []).slice(0, 20);
    const first = await draftIn(ctx, envelope, draftId);
    if (typeof first === "string") {
        return { refused: first };
    }
    let draft = first;
    const done: string[] = [];
    const stop: StopStep = async (why: string): Promise<Record<string, unknown>> => ({
        refused: why,
        done,
        ...(await formState(ctx, draft.id))
    });
    if (readForm(configOf(draft)) && presses.length === 0) {
        return {
            refused: "The form is open already and no presses were given, so there is nothing to do.",
            ...(await formState(ctx, draft.id))
        };
    }
    if (!readForm(configOf(draft))) {
        const ended = await openStep(ctx, envelope, draft, done, stop);
        if (ended) {
            return ended;
        }
        draft = await ctx.deps.client.getContainer(draft.id);
    }
    for (const raw of presses) {
        const ended = await pressStep(ctx, envelope, draft, raw, done, stop);
        if (ended) {
            return ended;
        }
        draft = await ctx.deps.client.getContainer(draft.id);
    }
    return { done, ...(await formState(ctx, draft.id)) };
}

/**
 * The first of `steps` for a draft whose form is not open: runs its command line, as the person's
 * Open does. Answers with how `steps` ends when that did not open the form, nothing when it did.
 */
async function openStep(
    ctx: FormContext,
    envelope: PluginRpcEnvelope,
    draft: Container,
    done: string[],
    stop: StopStep
): Promise<Record<string, unknown> | undefined> {
    const line = configText(draft, "command");
    if (!line) {
        return { refused: "That draft is not a form. Draft one with rocketchat.draftForm." };
    }
    const opened = await runCommand(ctx, {
        ...envelope,
        payload: { draftId: draft.id, text: line, threadId: configText(draft, "threadId") }
    });
    if ("refused" in opened) {
        return stop(opened.refused);
    }
    if (!("form" in opened)) {
        return { refused: `${line} opened no form; it ran, and the draft is gone.`, done };
    }
    done.push(`opened ${line}`);
    return undefined;
}

/**
 * One press of `steps`, resolved against the form the draft holds now. Answers with how `steps`
 * ends when the press did not work or closed the form, nothing when the next one may follow.
 */
async function pressStep(
    ctx: FormContext,
    envelope: PluginRpcEnvelope,
    draft: Container,
    raw: unknown,
    done: string[],
    stop: StopStep
): Promise<Record<string, unknown> | undefined> {
    const step = typeof raw === "string" ? { control: raw } : record(raw);
    const control = typeof step?.control === "string" ? step.control : "";
    const value = typeof step?.value === "string" ? step.value : undefined;
    const form = readForm(configOf(draft));
    if (!form) {
        return stop("The form is not open any more.");
    }
    const resolved = resolveControl(form.view, control, value);
    if ("problem" in resolved) {
        return stop(resolved.problem);
    }
    const action = findViewAction(form.view, resolved.press);
    if (!action) {
        return stop(`"${control}" cannot be pressed in this form.`);
    }
    const values = currentValues(form.view, configOf(draft));
    if (resolved.field && resolved.press.value !== undefined) {
        values[resolved.field.key] = resolved.press.value;
    }
    const answer = await pressOn(ctx, envelope, draft, form, action, values);
    if ("refused" in answer) {
        return stop(answer.refused);
    }
    if ("closed" in answer) {
        done.push(`pressed ${control}; the app closed the form and the draft is gone`);
        return { done };
    }
    done.push(value === undefined ? `pressed ${control}` : `set ${control} to ${value}`);
    return undefined;
}

/** What a form draft holds now, for the agent: each field and its value, and what still waits. */
async function formState(ctx: FormContext, draftId: string): Promise<Record<string, unknown>> {
    const draft = await ctx.deps.client.getContainer(draftId).catch(() => undefined);
    const form = draft ? readForm(configOf(draft)) : undefined;
    if (!draft || !form) {
        return {};
    }
    const values = currentValues(form.view, configOf(draft));
    const { unmatched } = matchAnswers(form.view, configOf(draft).answers, readFormValues(configOf(draft)));
    return {
        fields: formFields(form.view).map((field) => ({
            field: field.key,
            label: field.label,
            value: values[field.key]
        })),
        ...(unmatched.length > 0 ? { waiting: unmatched } : {})
    };
}
