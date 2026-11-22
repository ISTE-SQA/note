/**
 * A form as the server container remembers it (ADR 0231), and the agent's `answers` checked against it.
 *
 * A module of its own because it works on a different thing from the rest of `surface.ts`: not a view
 * an app sent, but the summary `describeForm` made of one and the server stored under `forms`, read
 * back when the agent drafts answers for a form nobody has opened yet. Everything here is about telling
 * the agent, in sentences it can act on, what fits and what does not.
 */

import type { FormField } from "../surface";
import { list, record, str } from "../uikit";
import { answerPairs, asStrings, normal } from "./answers";

/** One field of a form as it is remembered on the server (`forms`, from `describeForm` in surface.ts). */
interface KnownField {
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
