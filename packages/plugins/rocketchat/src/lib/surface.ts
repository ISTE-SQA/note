/**
 * A form an app opened: a UIKit **modal** (ADR 0231), read, described and answered.
 *
 * `/poll` does not post anything. RocketChat runs the app's command, and the app answers by asking the
 * client to open a modal — a view of `input` blocks (a question, two options, a menu or three) with a
 * Create button. Submitting it is a second request, and only that one makes the poll. A button inside
 * the form ("Add a choice") is a third kind, which the app answers with the form redrawn.
 *
 * Here a modal is held by a **draft**: the service writes what the app sent onto the
 * `rocketchat-draft` it was opened for (`form`), the browser draws it and writes what was typed into
 * it (`formValues`), and the draft stays until it is submitted or thrown away. So a form can be left
 * half-filled, reopened tomorrow, or written by the agent — which drafts `answers` it cannot send.
 *
 * Shared by both halves for the reason `uikit.ts` is: the service reads RocketChat's view through
 * {@link readView} before it stores it, and the browser reads the stored copy through the same
 * function. **Nothing an app sent is ever markup** — text is text or RocketChat markdown, and an
 * element this does not know is kept as a marker with its words.
 */

import {
    findAction,
    list,
    readBlock,
    readOptions,
    readText,
    record,
    str,
    wordsIn,
    type UiBlock,
    type UiOption,
    type UiPress,
    type UiText,
    type UiUnsupported
} from "./uikit";

/** A field the person fills in. `actionId` is the name the app reads its value back under. */
export type UiField =
    | {
          type: "plain_text_input";
          actionId: string;
          multiline: boolean;
          placeholder?: UiText;
          initialValue?: string;
      }
    | {
          type: "static_select" | "radio_button";
          actionId: string;
          options: UiOption[];
          placeholder?: UiText;
          initialValue?: string;
      }
    | {
          type: "multi_static_select" | "checkbox";
          actionId: string;
          options: UiOption[];
          placeholder?: UiText;
          initialValue: string[];
      };

/** One labelled field. Several may share a `blockId` — the poll app puts every option in `poll`. */
export interface UiInputBlock {
    type: "input";
    appId: string;
    blockId: string;
    label?: UiText;
    hint?: UiText;
    optional: boolean;
    element: UiField | UiUnsupported;
}

export type UiViewBlock = UiBlock | UiInputBlock;

/** A modal, as this plugin draws it. */
export interface UiView {
    /** The app that opened it, and the one every press and the submit go to. */
    appId: string;
    /** The app's own name for this form; it is how the app finds its state again on submit. */
    id: string;
    title?: UiText;
    /** The label of the submit button. A view with none cannot be submitted, only closed. */
    submit?: UiText;
    /** The label of the close button. */
    close?: UiText;
    blocks: UiViewBlock[];
}

/** What was typed or chosen, by {@link fieldKey}. A multi-choice is a list. */
export type FormValues = Record<string, string | string[]>;

/** How large a stored form may be. A modal is rewritten whole on every redraw; this bounds that. */
export const VIEW_LIMIT = 32_000;

/** The name of one field: the block it sits in and the element's own id. */
export function fieldKey(blockId: string, actionId: string): string {
    return `${blockId}/${actionId}`;
}

function readInitialOne(raw: Record<string, unknown>): string | undefined {
    const value = str(raw.initialValue) || str(record(raw.initialOption)?.value);
    return value || undefined;
}

function readInitialMany(raw: Record<string, unknown>): string[] {
    if (Array.isArray(raw.initialValue)) {
        return raw.initialValue.filter((entry): entry is string => typeof entry === "string");
    }
    return list(raw.initialOptions).flatMap((option) => {
        const value = str(record(option)?.value);
        return value ? [value] : [];
    });
}

function readField(value: unknown): UiField | UiUnsupported {
    const raw = record(value) ?? {};
    const type = str(raw.type);
    const actionId = str(raw.actionId);
    const placeholder = readText(raw.placeholder);
    const hint = placeholder ? { placeholder } : {};
    if (!actionId) {
        return { type: "unsupported", kind: type || "unknown", text: wordsIn(raw) };
    }
    switch (type) {
        case "plain_text_input": {
            const initial = str(raw.initialValue);
            return {
                type,
                actionId,
                multiline: raw.multiline === true,
                ...hint,
                ...(initial ? { initialValue: initial } : {})
            };
        }
        case "static_select":
        case "radio_button": {
            const initial = readInitialOne(raw);
            return {
                type,
                actionId,
                options: readOptions(raw.options),
                ...hint,
                ...(initial ? { initialValue: initial } : {})
            };
        }
        case "multi_static_select":
        case "checkbox":
            return { type, actionId, options: readOptions(raw.options), ...hint, initialValue: readInitialMany(raw) };
        default:
            return { type: "unsupported", kind: type || "unknown", text: wordsIn(raw) };
    }
}

function readViewBlock(value: unknown, appId: string): UiViewBlock | undefined {
    const raw = record(value);
    if (!raw) {
        return undefined;
    }
    if (str(raw.type) === "input") {
        const label = readText(raw.label);
        const hint = readText(raw.hint);
        return {
            type: "input",
            appId: str(raw.appId) || appId,
            blockId: str(raw.blockId),
            ...(label ? { label } : {}),
            ...(hint ? { hint } : {}),
            optional: raw.optional === true,
            element: readField(raw.element)
        };
    }
    // An element inside a view's `actions` names the app the view does, when the block does not.
    return readBlock(str(raw.appId) ? raw : { ...raw, appId });
}

/**
 * A modal as this plugin draws it, or nothing when it is not one.
 *
 * Total, like `readBlocks`: it reads both what RocketChat sent and what a draft stored, and neither is
 * a thing this code wrote the type of. A view with no `id` or no app is not a view anything can be
 * done with — there is nobody to submit it to — so it is not one.
 */
export function readView(value: unknown): UiView | undefined {
    const raw = record(value);
    if (!raw) {
        return undefined;
    }
    const appId = str(raw.appId);
    const id = str(raw.id);
    if (!appId || !id) {
        return undefined;
    }
    const title = readText(raw.title);
    const submit = readText(record(raw.submit)?.text) ?? readText(raw.submit);
    const close = readText(record(raw.close)?.text) ?? readText(raw.close);
    return {
        appId,
        id,
        ...(title ? { title } : {}),
        ...(submit ? { submit } : {}),
        ...(close ? { close } : {}),
        blocks: list(raw.blocks).flatMap((block) => readViewBlock(block, appId) ?? [])
    };
}

/** Whether a view fits in a draft's configuration ({@link VIEW_LIMIT}). */
export function viewFits(view: UiView): boolean {
    return JSON.stringify(view).length <= VIEW_LIMIT;
}

/** One thing in a form that holds a value: a field, or a menu in a row of actions. */
export interface FormField {
    key: string;
    blockId: string;
    actionId: string;
    /** What the field is called — its label, else its placeholder — for the agent and for a summary. */
    label: string;
    kind: "text" | "multiline" | "choice" | "choices";
    options?: UiOption[];
    initial?: string | string[];
    optional: boolean;
    /**
     * A menu in a row of actions rather than a labelled field: changing it is also a press, and the app
     * may redraw the form in answer (the poll app's "Single choice" takes the options away).
     */
    pressed: boolean;
}

/** The value an input block holds, as a form field; undefined for an element this does not draw. */
function inputField(block: UiInputBlock): FormField | undefined {
    const element = block.element;
    if (element.type === "unsupported") {
        return undefined;
    }
    const label = block.label?.text.trim() || element.placeholder?.text.trim() || "";
    const base = {
        key: fieldKey(block.blockId, element.actionId),
        blockId: block.blockId,
        actionId: element.actionId,
        label,
        optional: block.optional,
        pressed: false
    };
    if (element.type === "plain_text_input") {
        return {
            ...base,
            kind: element.multiline ? "multiline" : "text",
            ...(element.initialValue !== undefined ? { initial: element.initialValue } : {})
        };
    }
    if (element.type === "static_select" || element.type === "radio_button") {
        return {
            ...base,
            kind: "choice",
            options: element.options,
            ...(element.initialValue !== undefined ? { initial: element.initialValue } : {})
        };
    }
    return { ...base, kind: "choices", options: element.options, initial: element.initialValue };
}

/** Every value a form holds, in the order it is drawn. */
export function formFields(view: UiView): FormField[] {
    const fields: FormField[] = [];
    for (const block of view.blocks) {
        if (block.type === "input") {
            const field = inputField(block);
            if (field) {
                fields.push(field);
            }
        } else if (block.type === "actions") {
            for (const element of block.elements) {
                if (element.type !== "static_select") {
                    continue;
                }
                fields.push({
                    key: fieldKey(element.blockId, element.actionId),
                    blockId: element.blockId,
                    actionId: element.actionId,
                    label: element.placeholder?.text.trim() || element.actionId,
                    kind: "choice",
                    options: element.options,
                    ...(element.initialValue !== undefined ? { initial: element.initialValue } : {}),
                    optional: true,
                    pressed: true
                });
            }
        }
    }
    return fields;
}

/** What a field holds now: what was typed, else what the app filled in. */
export function valueOf(field: FormField, values: FormValues): string | string[] | undefined {
    return values[field.key] ?? field.initial;
}

/**
 * The form's `state`, as RocketChat's own client sends it on submit: `state[blockId][actionId]`.
 *
 * Only the fields the stored view has. A value for anything else — a key the agent made up, a field
 * the app has since taken away — is not sent, because it is not something anybody was shown.
 */
export function viewState(view: UiView, values: FormValues): Record<string, Record<string, string | string[]>> {
    const state: Record<string, Record<string, string | string[]>> = {};
    for (const field of formFields(view)) {
        const allowed = field.options?.map((option) => option.value);
        const usable = (value: string | string[] | undefined): string | string[] | undefined => {
            if (value === undefined || !allowed) {
                return value;
            }
            if (Array.isArray(value)) {
                return value.filter((entry) => allowed.includes(entry));
            }
            return allowed.includes(value) ? value : undefined;
        };
        // A choice that is not one of the options is not sent; the form's own choice stands instead.
        const kept = usable(values[field.key]) ?? usable(field.initial);
        if (kept === undefined) {
            continue;
        }
        (state[field.blockId] ??= {})[field.actionId] = kept;
    }
    return state;
}

/** The fields a submit would leave empty although the form requires them. */
export function missingFields(view: UiView, values: FormValues): FormField[] {
    return formFields(view).filter((field) => {
        if (field.optional) {
            return false;
        }
        const value = valueOf(field, values);
        return value === undefined || (Array.isArray(value) ? value.length === 0 : !value.trim());
    });
}

/** A press inside the form: something in it, checked against the stored view (`findAction`). */
export function findViewAction(view: UiView, press: UiPress): ReturnType<typeof findAction> {
    return findAction(
        view.blocks.filter((block): block is UiBlock => block.type !== "input"),
        press
    );
}

/**
 * A control of the form named the way the agent names it (ADR 0231): a button by its words or its
 * `actionId`, a menu in a row of actions by its field key, `actionId` or label, with a value among its
 * options (value or words). Never the submit, which is not in the blocks. What is not there comes back
 * as a sentence listing what is.
 */
export function resolveControl(
    view: UiView,
    control: string,
    value?: string
): { press: UiPress; field?: FormField } | { problem: string } {
    const named = normal(control);
    const buttons = view.blocks.flatMap((block) =>
        block.type === "actions" ? block.elements.filter((element) => element.type === "button") : []
    );
    const button = buttons.find(
        (element) =>
            element.type === "button" &&
            (normal(element.text.text) === named ||
                element.actionId === control ||
                `${element.blockId}/${element.actionId}` === control)
    );
    if (button) {
        return {
            press: {
                blockId: button.blockId,
                actionId: button.actionId,
                ...(button.value ? { value: button.value } : {})
            }
        };
    }
    const menus = formFields(view).filter((field) => field.pressed);
    const menu = menus.find(
        (field) => field.key === control || field.actionId === control || (field.label && normal(field.label) === named)
    );
    if (menu) {
        const chosen = value === undefined ? undefined : optionFor(menu, value);
        if (!chosen) {
            return {
                problem:
                    `"${control}" is a menu; give a value, one of: ` +
                    `${(menu.options ?? []).map((option) => `${option.value} (${option.text.text})`).join(", ")}.`
            };
        }
        return { press: { blockId: menu.blockId, actionId: menu.actionId, value: chosen }, field: menu };
    }
    const offered = [
        ...buttons.flatMap((element) => (element.type === "button" ? [`"${element.text.text}" (a button)`] : [])),
        ...menus.map((field) => `${field.key} (a menu)`)
    ];
    return {
        problem: `The form has no control "${control}". It has: ${offered.join(", ") || "none"}. The submit is the person's.`
    };
}

/**
 * Every field's value as the form would show it now: what was typed or stored, the agent's answers,
 * and the app's initial values — what goes with a press, so the app keeps the form's state.
 */
export function currentValues(view: UiView, config: Record<string, unknown>): FormValues {
    const { values } = matchAnswers(view, config.answers, readFormValues(config));
    const all: FormValues = {};
    for (const field of formFields(view)) {
        const value = valueOf(field, values);
        if (value !== undefined) {
            all[field.key] = value;
        }
    }
    return all;
}

/** An answer the agent drafted that no field of the form took. Shown, never sent. */
export interface Unmatched {
    field: string;
    value: string;
    /**
     * Why it is not in the form: the form has no such field (yet — a button may add it), or the field
     * has no such choice. `label` is the field's own name in the second case, for saying so in words.
     */
    reason: "no-field" | "no-option";
    label?: string;
}

function normal(text: string): string {
    return text
        .toLowerCase()
        .replace(/[\s*:?.]+$/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

function asStrings(value: unknown): string[] {
    if (Array.isArray(value)) {
        return value.flatMap((entry) =>
            typeof entry === "string" || typeof entry === "number" ? [String(entry)] : []
        );
    }
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? [String(value)] : [];
}

/** Fields numbered in a row — `poll/option-0`, `poll/option-1` — that a button adds more of. */
interface Series {
    blockId: string;
    /** The actionId before the number, with its separator: `option-`. */
    stem: string;
    first: number;
    /** The words the series answers to: its stem, its block, and what its fields are called. */
    names: string[];
}

function seriesOf(fields: FormField[]): Series[] {
    const found = new Map<string, Series>();
    for (const field of fields) {
        const numbered = /^(.*?[^\d])(\d+)$/.exec(field.actionId);
        if (!numbered || field.kind !== "text") {
            continue;
        }
        const stem = numbered[1]!;
        const at = Number(numbered[2]);
        const id = `${field.blockId}/${stem}`;
        const known = found.get(id);
        if (known) {
            known.first = Math.min(known.first, at);
            continue;
        }
        const word = stem.replace(/[-_.]+$/, "");
        found.set(id, {
            blockId: field.blockId,
            stem,
            first: at,
            names: [word, `${field.blockId}/${word}`, field.label].filter(Boolean).map(normal)
        });
    }
    return [...found.values()];
}

/**
 * A list given for a numbered row of fields goes into them in order — `options: [A, B, C, D]` is
 * `poll/option-0: A` … `poll/option-3: D` — including the ones the form does not draw yet, which wait
 * for the button that adds them like any other answer. Found by the name of the row, singular or
 * plural (`option`, `options`, `poll/options`), or what its fields are called ("Insert an option").
 * Anything else is passed through untouched.
 */
function spreadOverSeries(fields: FormField[], pairs: [string, unknown][]): [string, unknown][] {
    const series = seriesOf(fields);
    if (series.length === 0) {
        return pairs;
    }
    return pairs.flatMap(([name, value]): [string, unknown][] => {
        const items = asStrings(value);
        if (!Array.isArray(value) || items.length === 0 || fields.some((field) => field.key === name)) {
            return [[name, value]];
        }
        const wanted = normal(name);
        const singular = wanted.replace(/s$/, "");
        const row = series.find((candidate) =>
            candidate.names.some((known) => known === wanted || known === singular || known.endsWith(` ${singular}`))
        );
        return row
            ? items.map((item, index): [string, unknown] => [`${row.blockId}/${row.stem}${row.first + index}`, item])
            : [[name, value]];
    });
}

/** An option by its value or its words — the agent may say "single" or "Single choice". */
function optionFor(field: FormField, said: string): string | undefined {
    const find = (text: string): string | undefined => {
        const wanted = normal(text);
        return field.options?.find((option) => option.value === text || normal(option.text.text) === wanted)?.value;
    };
    // The value, the words, or both as `value (words)` — how the agent was once told the choices, and
    // what it copies back.
    const both = /^(.+?)\s*\((.+)\)$/.exec(said.trim());
    return find(said) ?? (both ? (find(both[1]!) ?? find(both[2]!)) : undefined);
}

/**
 * What the agent drafted for a form (`answers` on the draft), put into the fields it names.
 *
 * `answers` is `{ field: value }` or a list of `{ field, value }`. A field is named the way the
 * `rocketchat.commands` capability lists it — `blockId/actionId`, as `poll/option-0` — or by its
 * label, or by its `actionId` alone when only one field has it. A choice takes an option's value or
 * its words. What matches no field, or no option, comes back in `unmatched`: the form says so, and it
 * is never sent. The poll app draws two options until "Add a choice" is pressed, so `poll/option-3`
 * waits there until the form has a fourth.
 *
 * Nothing here overrides what a person typed: `typed` wins over every answer.
 */
export function matchAnswers(
    view: UiView,
    answers: unknown,
    typed: FormValues = {}
): { values: FormValues; unmatched: Unmatched[] } {
    const fields = formFields(view);
    const values: FormValues = { ...typed };
    const unmatched: Unmatched[] = [];
    const pairs: [string, unknown][] = Array.isArray(answers)
        ? answers.flatMap((entry) => {
              const raw = record(entry);
              const name = str(raw?.field) || str(raw?.key) || str(raw?.name);
              return name ? [[name, raw?.value] as [string, unknown]] : [];
          })
        : Object.entries(record(answers) ?? {});
    for (const [name, value] of spreadOverSeries(fields, pairs)) {
        const said = asStrings(value);
        const wanted = normal(name);
        const byId = fields.filter((field) => field.actionId === name);
        const field =
            fields.find((candidate) => candidate.key === name) ??
            (byId.length === 1 ? byId[0] : undefined) ??
            fields.find((candidate) => candidate.label && normal(candidate.label) === wanted);
        if (!field || said.length === 0) {
            if (said.length > 0) {
                unmatched.push({ field: name, value: said.join(", "), reason: "no-field" });
            }
            continue;
        }
        if (field.key in typed) {
            continue;
        }
        if (field.kind === "text" || field.kind === "multiline") {
            values[field.key] = said.join(field.kind === "multiline" ? "\n" : ", ");
            continue;
        }
        const chosen = said.map((entry) => optionFor(field, entry));
        const known = chosen.filter((entry): entry is string => entry !== undefined);
        said.forEach((entry, index) => {
            if (chosen[index] === undefined) {
                unmatched.push({ field: name, value: entry, reason: "no-option", label: field.label });
            }
        });
        if (known.length > 0) {
            values[field.key] = field.kind === "choices" ? known : known[0]!;
        }
    }
    return { values, unmatched };
}

/** A form's fields as the agent is told about them: enough to name each and to fill it. */
export function describeForm(view: UiView): {
    title: string;
    fields: {
        field: string;
        label: string;
        kind: FormField["kind"];
        required: boolean;
        options?: { value: string; label: string }[];
    }[];
    buttons?: string[];
} {
    const buttons = view.blocks.flatMap((block) =>
        block.type === "actions"
            ? block.elements.flatMap((element) => (element.type === "button" ? [element.text.text] : []))
            : []
    );
    return {
        title: view.title?.text ?? "",
        ...(buttons.length > 0 ? { buttons } : {}),
        fields: formFields(view).map((field) => ({
            field: field.key,
            label: field.label,
            kind: field.kind,
            required: !field.optional,
            ...(field.options
                ? { options: field.options.map((option) => ({ value: option.value, label: option.text.text })) }
                : {})
        }))
    };
}

/** One field of a form as it is remembered on the server (`forms`, from {@link describeForm}). */
export interface KnownField {
    field: string;
    label: string;
    kind: FormField["kind"];
    options: { value: string; label: string }[];
}

/** A form as it is remembered on the server, read leniently — older entries wrote options as text. */
export interface KnownForm {
    title: string;
    buttons: string[];
    fields: KnownField[];
}

/**
 * A form as the server container remembers it (`forms`), read defensively; undefined when it has no
 * fields this can fill.
 */
export function readKnownForm(raw: unknown): KnownForm | undefined {
    const form = record(raw);
    const fields = list(form?.fields).flatMap((entry): KnownField[] => {
        const field = record(entry);
        const key = str(field?.field);
        const kind = str(field?.kind);
        if (!key || !["text", "multiline", "choice", "choices"].includes(kind)) {
            return [];
        }
        const options = list(field?.options).flatMap((option) => {
            if (typeof option === "string") {
                const both = /^(.+?)\s*\((.+)\)$/.exec(option);
                return [both ? { value: both[1]!, label: both[2]! } : { value: option, label: option }];
            }
            const value = str(record(option)?.value);
            return value ? [{ value, label: str(record(option)?.label) || value }] : [];
        });
        return [{ field: key, label: str(field?.label), kind: kind as FormField["kind"], options }];
    });
    if (!form || fields.length === 0) {
        return undefined;
    }
    return {
        title: str(form.title),
        buttons: list(form.buttons).flatMap((button) => (typeof button === "string" ? [button] : [])),
        fields
    };
}

/** The longest numbered row an answer may fill, past what the form draws: a guard, not a rule of any app. */
const MAX_ROW = 30;

/** The agent's answers as name/value pairs: a list of `{ field | key | name, value }`, or an object. */
function answerPairs(answers: unknown): [string, unknown][] {
    return Array.isArray(answers)
        ? answers.flatMap((entry) => {
              const raw = record(entry);
              const name = str(raw?.field) || str(raw?.key) || str(raw?.name);
              return name ? [[name, raw?.value] as [string, unknown]] : [];
          })
        : Object.entries(record(answers) ?? {});
}

/** The known field a name means: its key, its `actionId` when only one field has it, or its label. */
function knownFieldFor(form: KnownForm, name: string): KnownField | undefined {
    const byId = form.fields.filter((field) => field.field.split("/").slice(1).join("/") === name);
    return (
        form.fields.find((field) => field.field === name) ??
        (byId.length === 1 ? byId[0] : undefined) ??
        form.fields.find((field) => field.label && normal(field.label) === normal(name))
    );
}

/**
 * One answer, cleaned into `clean` under `key` — one text for a text field or a field the form has not
 * drawn, the options' values for a choice — or what is wrong with it, into `problems`.
 */
function putAnswer(
    clean: Record<string, string | string[]>,
    problems: string[],
    key: string,
    field: KnownField | undefined,
    value: unknown,
    name: string
): void {
    const said = asStrings(value);
    if (said.length === 0) {
        return;
    }
    if (!field || field.kind === "text" || field.kind === "multiline") {
        if (said.length > 1 || Array.isArray(value)) {
            problems.push(`"${name}" takes one text, not a list.`);
            return;
        }
        clean[key] = said[0]!;
        return;
    }
    const chosen = said.map((entry) => optionOf(field.options, entry));
    const bad = said.filter((_entry, index) => chosen[index] === undefined);
    if (bad.length > 0) {
        problems.push(
            `${bad.map((entry) => `"${entry}"`).join(", ")} is not a choice for "${field.field}". ` +
                `Its choices: ${field.options.map((option) => `${option.value} (${option.label})`).join(", ")}.`
        );
        return;
    }
    if (field.kind === "choice" && chosen.length > 1) {
        problems.push(`"${field.field}" takes one choice, not ${chosen.length}.`);
        return;
    }
    clean[key] = field.kind === "choices" ? (chosen as string[]) : chosen[0]!;
}

/** Where a cleaned answer sorts: at its field, or just after the last drawn field of its row. */
function answerOrder(form: KnownForm, rows: ReturnType<typeof knownRows>, key: string): number {
    const at = form.fields.findIndex((field) => field.field === key);
    if (at >= 0) {
        return at;
    }
    const row = rows.find((candidate) => key.startsWith(candidate.prefix));
    const last = row ? form.fields.map((field) => field.field.startsWith(row.prefix)).lastIndexOf(true) : -1;
    return (last >= 0 ? last : form.fields.length) + 0.5;
}

/** The numbered row a name means: one of the row's names, the name's singular, or a name ending in it. */
function rowNamed(rows: KnownRow[], name: string): KnownRow | undefined {
    const wanted = normal(name);
    const singular = wanted.replace(/s$/, "");
    return rows.find((candidate) =>
        candidate.names.some((known) => known === wanted || known === singular || known.endsWith(` ${singular}`))
    );
}

/**
 * Checks the agent's `answers` for a form against the form as it is known (ADR 0231), and answers with
 * them **cleaned** — every key the field's own `blockId/actionId`, every choice the option's value — or
 * with what is wrong, in sentences the agent can act on. Nothing that does not fit gets onto a draft.
 *
 * The same names the form accepts when it opens (`matchAnswers`): a field's key, its `actionId` when
 * only one field has it, or its label; a list for a numbered row (`poll/option-0`, `-1`, …) under the
 * row's name; and a numbered field past the last one drawn, which a button of the form adds — only
 * when the form has a button at all.
 */
export function checkAnswers(
    form: KnownForm,
    answers: unknown
): { answers: Record<string, string | string[]> } | { problems: string[] } {
    const clean: Record<string, string | string[]> = {};
    const problems: string[] = [];
    const pairs = answerPairs(answers);
    const rows = knownRows(form);
    const grows = form.buttons.length > 0;
    for (const [name, value] of pairs) {
        const field = knownFieldFor(form, name);
        if (field) {
            putAnswer(clean, problems, field.field, field, value, name);
            continue;
        }
        const row = rowNamed(rows, name);
        if (row && Array.isArray(value)) {
            const items = asStrings(value);
            if (items.length > (grows ? MAX_ROW : row.count)) {
                problems.push(
                    `"${name}" has ${items.length} entries; the form takes at most ${grows ? MAX_ROW : row.count}.`
                );
                continue;
            }
            items.forEach((item, index) =>
                putAnswer(clean, problems, `${row.prefix}${row.first + index}`, undefined, item, name)
            );
            continue;
        }
        const numbered = rows.find(
            (candidate) => name.startsWith(candidate.prefix) && /^\d+$/.test(name.slice(candidate.prefix.length))
        );
        if (numbered && grows && Number(name.slice(numbered.prefix.length)) < numbered.first + MAX_ROW) {
            putAnswer(clean, problems, name, undefined, value, name);
            continue;
        }
        problems.push(`"${name}" is not a field of this form.`);
    }
    if (problems.length > 0) {
        return { problems: [...problems, `The form's fields: ${describeKnownFields(form, rows)}.`] };
    }
    // In the form's own order, so what reads first is what the form asks first — the question.
    const sorted = Object.keys(clean).sort(
        (a, b) =>
            answerOrder(form, rows, a) - answerOrder(form, rows, b) || a.localeCompare(b, undefined, { numeric: true })
    );
    return { answers: Object.fromEntries(sorted.map((key) => [key, clean[key]!])) };
}

/**
 * The steps cleaned answers still need before the form can hold them (ADR 0231): one press per entry
 * of a numbered row past what the form draws — with the button, when the form has only one — for the
 * agent to ask for with `rocketchat.formSteps`. Empty when the form takes the answers as they are.
 */
export function stepsNeeded(
    form: KnownForm,
    answers: Record<string, string | string[]>
): { why: string; presses?: { control: string }[] }[] {
    const needed: { why: string; presses?: { control: string }[] }[] = [];
    for (const row of knownRows(form)) {
        const used = Object.keys(answers)
            .filter((key) => key.startsWith(row.prefix) && /^\d+$/.test(key.slice(row.prefix.length)))
            .map((key) => Number(key.slice(row.prefix.length)));
        const past = used.length > 0 ? Math.max(...used) + 1 - (row.first + row.count) : 0;
        if (past <= 0) {
            continue;
        }
        const button = form.buttons.length === 1 ? form.buttons[0] : undefined;
        needed.push({
            why:
                `The form draws ${row.count} ${row.names[0]} field${row.count === 1 ? "" : "s"} and the answers ` +
                `fill ${row.count + past}: ${past} more must be added on the server, ` +
                (button
                    ? `by pressing "${button}" ${past} time${past === 1 ? "" : "s"}`
                    : `with one of its buttons (${form.buttons.join(", ")})`) +
                " — rocketchat.formSteps, after the draft is made.",
            ...(button ? { presses: Array.from({ length: past }, () => ({ control: button })) } : {})
        });
    }
    return needed;
}

interface KnownRow {
    /** `poll/option-`: the key before the number. */
    prefix: string;
    first: number;
    count: number;
    names: string[];
}

function knownRows(form: KnownForm): KnownRow[] {
    const rows = new Map<string, KnownRow>();
    for (const field of form.fields) {
        const numbered = /^(.*?[^\d])(\d+)$/.exec(field.field);
        if (!numbered || field.kind !== "text") {
            continue;
        }
        const prefix = numbered[1]!;
        const at = Number(numbered[2]);
        const known = rows.get(prefix);
        if (known) {
            known.first = Math.min(known.first, at);
            known.count += 1;
            continue;
        }
        const word = prefix
            .split("/")
            .pop()!
            .replace(/[-_.]+$/, "");
        const block = prefix.split("/")[0]!;
        rows.set(prefix, {
            prefix,
            first: at,
            count: 1,
            names: [word, `${block}/${word}`, field.label].filter(Boolean).map(normal)
        });
    }
    return [...rows.values()];
}

/** The fields, as the problems list them: what each is called and what it takes. */
function describeKnownFields(form: KnownForm, rows: KnownRow[]): string {
    const inRow = (key: string): KnownRow | undefined => rows.find((row) => key.startsWith(row.prefix));
    const said = new Set<string>();
    return form.fields
        .flatMap((field) => {
            const row = inRow(field.field);
            if (row) {
                if (said.has(row.prefix)) {
                    return [];
                }
                said.add(row.prefix);
                const word = row.names[0];
                return [
                    `${row.prefix}${row.first}, ${row.prefix}${row.first + 1}, … (a numbered row; one list under "${word}" fills it` +
                        (form.buttons.length > 0
                            ? `, and ${form.buttons.map((b) => `"${b}"`).join("/")} adds more`
                            : "") +
                        ")"
                ];
            }
            const choices =
                field.options.length > 0
                    ? ` — ${field.kind === "choices" ? "any of" : "one of"}: ${field.options.map((option) => option.value).join(", ")}`
                    : "";
            return [`${field.field} (${field.label || field.kind})${choices}`];
        })
        .join("; ");
}

function optionOf(options: KnownField["options"], said: string): string | undefined {
    const find = (text: string): string | undefined =>
        options.find((option) => option.value === text || normal(option.label) === normal(text))?.value;
    const both = /^(.+?)\s*\((.+)\)$/.exec(said.trim());
    return find(said) ?? (both ? (find(both[1]!) ?? find(both[2]!)) : undefined);
}

/**
 * What a draft holds of a form, written by the service: the view the app sent, which app and command
 * opened it, and when. `formValues` beside it is what has been typed into it.
 */
export interface StoredForm {
    view: UiView;
    /** The slash command that opened it, without the slash — absent when a button in a message did. */
    command?: string;
    args?: string;
    openedAt: string;
}

/** A draft's form, read from its configuration, or nothing. */
export function readForm(config: Record<string, unknown> | null | undefined): StoredForm | undefined {
    const raw = record(config?.form);
    const view = readView(raw?.view);
    if (!raw || !view) {
        return undefined;
    }
    const command = str(raw.command);
    const args = str(raw.args);
    return {
        view,
        ...(command ? { command } : {}),
        ...(args ? { args } : {}),
        openedAt: str(raw.openedAt)
    };
}

/** What has been typed into a draft's form, read leniently. */
export function readFormValues(config: Record<string, unknown> | null | undefined): FormValues {
    const values: FormValues = {};
    for (const [key, value] of Object.entries(record(config?.formValues) ?? {})) {
        if (typeof value === "string") {
            values[key] = value;
        } else if (Array.isArray(value)) {
            values[key] = value.filter((entry): entry is string => typeof entry === "string");
        }
    }
    return values;
}

/** The words of a filled form, for the row that stands for it: the title, then each value given. */
export function formText(view: UiView, values: FormValues): string {
    const lines = [view.title?.text ?? ""];
    for (const field of formFields(view)) {
        const value = valueOf(field, values);
        const shown = Array.isArray(value)
            ? value
                  .map((entry) => field.options?.find((option) => option.value === entry)?.text.text ?? entry)
                  .join(", ")
            : field.options
              ? (field.options.find((option) => option.value === value)?.text.text ?? "")
              : (value ?? "");
        if (shown.trim() && !field.pressed) {
            lines.push(field.label ? `${field.label}: ${shown}` : shown);
        }
    }
    return lines.filter((line) => line.trim()).join("\n");
}
