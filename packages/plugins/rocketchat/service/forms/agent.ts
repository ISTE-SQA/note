/**
 * The agent's form operations (ADR 0231): the commands a server has and the fields of their forms,
 * answers checked against a form, a form draft written, and steps pressed in one.
 *
 * A module of its own because none of it is a person's gesture: it reads what `gestures.ts` has
 * remembered about a server's forms, and presses through the same steps a person's press takes.
 */
import { configOf, configText, type Container, type PluginRpcEnvelope } from "@note/protocol";
import { commandIn, readCommands } from "../../src/lib/commands.js";
import {
    currentValues,
    formFields,
    matchAnswers,
    resolveControl,
    findViewAction,
    readForm,
    readFormValues
} from "../../src/lib/surface.js";
import { checkAnswers, readKnownForm, stepsNeeded } from "../../src/lib/surface/known-form.js";
import { record } from "../../src/lib/uikit.js";
import type { FormContext } from "../forms.js";
import { draftIn, placeOf, pressOn, runCommand } from "./gestures.js";
import { formLine, sealedFormOf } from "./sealed-form.js";

/** What `checked` answers when the agent's form can be drafted. */
interface CheckedForm {
    line: string;
    title: string;
    answers: Record<string, string | string[]>;
    steps?: ReturnType<typeof stepsNeeded>;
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

/** `rocketchat.commands`: this server's commands, and the fields of the forms somebody has opened, for the agent. */
export async function commands(ctx: FormContext, envelope: PluginRpcEnvelope): Promise<Record<string, unknown>> {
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
            "rocketchat.formSteps presses more in a draft that exists, given its command line. The person opens it and " +
            "submits. A command with no form is a message whose content is the command line."
    };
}

/** `rocketchat.checkForm`: the agent's answers checked and cleaned against the form; nothing is written. */
export async function checkForm(ctx: FormContext, envelope: PluginRpcEnvelope): Promise<Record<string, unknown>> {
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

/** `rocketchat.draftForm`: a form draft written from checked answers, and the steps `presses` names. */
export async function draftForm(ctx: FormContext, envelope: PluginRpcEnvelope): Promise<Record<string, unknown>> {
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

/** The arguments `rocketchat.formSteps` takes; anything else is refused rather than ignored. */
const STEPS_ARGUMENTS = ["draftId", "command", "presses"];

/**
 * `rocketchat.formSteps`: the steps in a form draft, its arguments checked first — among them
 * `command`, which must name what the draft's form is (`notTheDraftsCommand`), so the approval
 * question, which shows the arguments, says what will run (security review 2026-12-14, M15).
 */
export async function formSteps(ctx: FormContext, envelope: PluginRpcEnvelope): Promise<Record<string, unknown>> {
    const payload = (envelope.payload ?? {}) as Record<string, unknown>;
    const unknown = Object.keys(payload).filter((key) => !STEPS_ARGUMENTS.includes(key));
    if (unknown.length > 0) {
        return {
            refused:
                `Unknown argument${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")}. This takes ` +
                "`draftId`, `command` (the draft's command line) and `presses`: " +
                '["Add a choice", { "control": "config/mode", "value": "single" }].'
        };
    }
    const draft = await draftIn(ctx, envelope, payload.draftId);
    if (typeof draft === "string") {
        return { refused: draft };
    }
    const why = notTheDraftsCommand(ctx, draft, payload.command);
    if (why) {
        return { refused: why };
    }
    return steps(ctx, envelope, draft.id, payload.presses);
}

/**
 * What a form draft is, in the words `rocketchat.formSteps` is asked to repeat: the command line its
 * open form was opened with — the title, for a form a button in a message opened — or, before it is
 * open, the line {@link openStep} will run. Empty for a draft that is no form.
 */
function draftsCommand(ctx: FormContext, draft: Container): string {
    const form = sealedFormOf(ctx.deps.key, draft.id, configOf(draft));
    if (form) {
        return formLine(form) ?? form.view.title?.text ?? "";
    }
    return lineToOpen(draft) ?? "";
}

/**
 * Why `given` may not stand for the draft's command in the approval question, or undefined when it
 * names it: the same line, with or without its slash. A draft that is no form passes, for `steps` to
 * say so.
 */
function notTheDraftsCommand(ctx: FormContext, draft: Container, given: unknown): string | undefined {
    const expected = draftsCommand(ctx, draft).trim();
    const typed = typeof given === "string" ? given.trim() : "";
    if (!expected || typed === expected || `/${typed}` === expected) {
        return undefined;
    }
    return (
        `That draft's form is ${JSON.stringify(expected)}, not ${JSON.stringify(typed)}. Pass it as \`command\`, ` +
        "so the person approving sees what will run."
    );
}

/**
 * The command line that opens a draft's form: the one `rocketchat.draftForm` wrote, or — for a form
 * that is not sealed (`sealed-form.ts`) — the one its stored form says, run again so the app's own
 * form, sealed, takes its place. Checked by {@link notAnAppsForm} before it runs.
 */
function lineToOpen(draft: Container): string | undefined {
    const stored = readForm(configOf(draft));
    return configText(draft, "command") || (stored ? formLine(stored) : undefined);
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
    const isOpen = (): boolean => sealedFormOf(ctx.deps.key, draft.id, configOf(draft)) !== undefined;
    if (isOpen() && presses.length === 0) {
        return {
            refused: "The form is open already and no presses were given, so there is nothing to do.",
            ...(await formState(ctx, draft.id))
        };
    }
    if (!isOpen()) {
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
    const line = lineToOpen(draft);
    if (!line) {
        return {
            refused:
                "That draft is not a form, or not one that can be opened again. Draft one with rocketchat.draftForm."
        };
    }
    const why = await notAnAppsForm(ctx, envelope, line);
    if (why) {
        return { refused: why };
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
 * Why a form draft's command line may not be run for the agent, or undefined when it may: one line,
 * naming a command of this room's server that an app provides (ADR 0231). `draftForm` checked that
 * when it wrote the draft; it is asked again here because a draft's `config` is anybody's with `edit`
 * on the room, and a line changed since may be a built-in (`/kick`, `/leave`) rather than a form
 * (security review 2026-12-14 M15).
 */
async function notAnAppsForm(ctx: FormContext, envelope: PluginRpcEnvelope, line: string): Promise<string | undefined> {
    const { server } = await placeOf(ctx, envelope);
    const call = commandIn(line, readCommands(configOf(server)));
    if (call?.command.appId && !call.rest) {
        return undefined;
    }
    return `"${line}" is not one line naming an app's command on this server, so it is not run. Draft the form again with rocketchat.draftForm.`;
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
    const form = sealedFormOf(ctx.deps.key, draft.id, configOf(draft));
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
    // Gone is routine here (the app closed the form); anything else is logged, and what was done still answers.
    const draft = await ctx.deps.client.findContainer(draftId).catch((error: unknown) => {
        ctx.deps.logger.warn("could not read a form draft back for the agent", error);
        return undefined;
    });
    const form = draft ? sealedFormOf(ctx.deps.key, draft.id, configOf(draft)) : undefined;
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
