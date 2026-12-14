/**
 * A person's three gestures on a form draft (ADR 0231) — run its command, press something inside the
 * form, submit it — and an app's form opened from a press in a message, with the steps they share:
 * finding the draft and its room, listening for what the app sends, and settling the draft by it.
 *
 * A module of its own because it is the half that talks to the app; the agent's operations
 * (`agent.ts`) are built on top of it, and `forms.ts` only routes the RPC actions here.
 */
import { randomUUID } from "node:crypto";
import { configOf, configText, type Container, type PluginRpcEnvelope } from "@note/protocol";
import { commandIn, readCommands, type CommandCall } from "../../src/lib/commands.js";
import {
    describeForm,
    findViewAction,
    readForm,
    readFormValues,
    readView,
    viewFits,
    viewState,
    type FormValues,
    type StoredForm,
    type UiView
} from "../../src/lib/surface.js";
import type { UiAnswer } from "../../src/lib/uikit.js";
import type { FormAnswer, FormContext, FormSource, SurfaceWatch } from "../forms.js";
import { sealedFormOf, sealForm } from "./sealed-form.js";

/** How many commands' forms the server container remembers for the agent. */
const MAX_REMEMBERED = 24;

function message(error: unknown, fallback: string): string {
    return error instanceof Error && error.message ? error.message : fallback;
}

function sameJson(left: unknown, right: unknown): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
}

/** A press found in a stored view, as `findViewAction` answers it. */
type ViewAction = NonNullable<ReturnType<typeof findViewAction>>;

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

/** The draft a gesture is about, which must be in the room the platform checked. */
export async function draftIn(
    ctx: FormContext,
    envelope: PluginRpcEnvelope,
    draftId: unknown
): Promise<Container | string> {
    if (typeof draftId !== "string" || !draftId) {
        return "Which draft?";
    }
    // Only "gone" is said as gone; any other failure reaches the person as the RPC's error.
    const draft = await ctx.deps.client.findContainer(draftId);
    if (!draft || draft.deletedAt) {
        return "That draft is gone.";
    }
    if (draft.type !== "rocketchat-draft" || draft.parentId !== envelope.containerId) {
        throw new Error("That draft does not belong to this room.");
    }
    return draft;
}

/** The room, its upstream id and its server. */
export async function placeOf(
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
 * The form written onto the draft, sealed (`sealed-form.ts`) — over what the draft says *now*, so a
 * window's `formValues` written a moment ago survives. Only ever a form this service received from
 * the app, or one it read back through its seal.
 */
async function storeForm(ctx: FormContext, draftId: string, form: StoredForm, values?: FormValues): Promise<void> {
    const current = await ctx.deps.client.getContainer(draftId);
    await ctx.deps.client.updateContainer(draftId, {
        config: {
            ...configOf(current),
            form: sealForm(ctx.deps.key, draftId, form),
            ...(values ? { formValues: values } : {})
        }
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

/**
 * A draft holding nothing but a form: one an app opened beside a message, or from a press. The seal
 * names the draft, so it is written once the draft has an id; until then the form is drawn and
 * cannot be pressed.
 */
async function formDraft(
    ctx: FormContext,
    room: Container,
    threadId: string,
    form: StoredForm,
    extra: Record<string, unknown> = {}
): Promise<Container> {
    const made = await ctx.deps.client.createContainer({
        type: "rocketchat-draft",
        parentId: room.id,
        title: form.view.title?.text.slice(0, 120) || "Form",
        config: { threadId, draft: true, form, ...extra }
    });
    await storeForm(ctx, made.id, form);
    return made;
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

/** One press in a draft's form, sent to the app, and what it leaves the draft as. */
export async function pressOn(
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
            await ctx.deps.client
                .deleteContainer(draft.id)
                .catch((error: unknown) =>
                    ctx.deps.logger.warn("could not remove a draft after its form closed", error)
                );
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

/** `runCommand`: the command the draft's text starts with, run, and the draft settled by what came back. */
export async function runCommand(ctx: FormContext, envelope: PluginRpcEnvelope): Promise<FormAnswer> {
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
    await ctx.deps.client
        .deleteContainer(draft.id)
        .catch((error: unknown) => ctx.deps.logger.warn("could not remove a draft after its command ran", error));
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
        const config: Record<string, unknown> = { ...configOf(draft), form: sealForm(ctx.deps.key, draft.id, form) };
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
 * browser is answered with when the draft is gone, its form has closed, or its form is not one this
 * service sealed for it (`sealed-form.ts`) — written by somebody, or kept from before forms were sealed.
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
    const config = configOf(draft);
    if (!readForm(config)) {
        return { refused: "That form is not open any more." };
    }
    const form = sealedFormOf(ctx.deps.key, draft.id, config);
    if (!form) {
        return {
            refused:
                "This form is not the one the app opened here, so nothing was sent. Delete the draft and run " +
                "the command again."
        };
    }
    return { draft, form };
}

/** `formAction`: one press inside the draft's form, checked against the stored view first. */
export async function formAction(ctx: FormContext, envelope: PluginRpcEnvelope): Promise<FormAnswer> {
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

/** `submitForm`: the draft's form submitted with what the window showed; the draft goes once it is accepted. */
export async function submitForm(ctx: FormContext, envelope: PluginRpcEnvelope): Promise<FormAnswer> {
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
        await ctx.deps.client
            .deleteContainer(draft.id)
            .catch((error: unknown) => ctx.deps.logger.warn("could not remove a draft after its form was sent", error));
        return { done: true, ...(said.length > 0 ? { said } : {}) };
    });
    if ("done" in answer) {
        await ctx.deps
            .echo(server.id, room)
            .catch((error: unknown) => ctx.deps.logger.warn("could not read a room back after a form", error));
    }
    return answer;
}

/** An app's form opened from a press in a message, as a new draft in the room; nothing for a view it cannot hold. */
export async function draftForPress(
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
