/**
 * The settings dialog's form generator (Note.md §2.3, §6.4).
 *
 * A plugin's manifest may carry `settings.schema`, a JSON Schema, and the platform renders it as that
 * plugin's section of the settings dialog. This module turns such a schema into a flat list of fields
 * and does nothing else — no rendering, no I/O — so the part that is easy to get subtly wrong is a
 * pure function over plain data.
 *
 * **What it supports, on purpose:** an object schema whose properties are `string`, `number`,
 * `integer`, `boolean`, or any of those constrained by `enum`, with `title`, `description`, `default`
 * and `required`. That is the whole of it.
 *
 * **What it refuses:** everything else — arrays, nested objects, `oneOf`/`anyOf`/`allOf`, `$ref`,
 * untyped properties. Refusing means rendering the field as an explicit "unsupported field type" row,
 * never silently dropping it, because a plugin author who wrote a field and sees nothing has no way
 * to tell a missing feature from a typo. Two consequences follow from the same reasoning:
 *
 * - the values of unsupported fields are **preserved** across a save (see {@link toSettings}), so the
 *   dialog cannot destroy configuration it was merely unable to draw;
 * - the schema is treated as documentation, not as a validator. The platform does not enforce it; the
 *   plugin that declared it is the only thing that knows what its settings mean.
 */

export type SupportedKind = "string" | "number" | "integer" | "boolean" | "enum" | "container";

/**
 * The annotation that turns a string property into a **pointer at another container**.
 *
 * ```json
 * "calendarId": { "type": "string", "title": "Add invitations to", "x-note-container": { "type": "calendar" } }
 * ```
 *
 * A container id is a string on the wire and a uuid on the screen, so without this the generated form
 * asks a person to type one. The annotation says which type is wanted; the dialog renders the shell's
 * own picker filtered to it, and stores the plain id. `x-` is JSON Schema's own escape hatch for
 * vocabulary a validator should ignore, so a schema carrying this is still an ordinary schema.
 */
export const CONTAINER_ANNOTATION = "x-note-container";

export interface EnumOption {
    /** Stable key for the `<Select>`, which speaks strings only. */
    key: string;
    label: string;
    value: string | number | boolean;
}

interface FieldBase {
    /** The property name in the settings object. */
    name: string;
    /** `title` where the schema gives one, the property name otherwise. */
    label: string;
    description?: string;
    required: boolean;
}

export interface SupportedField extends FieldBase {
    kind: SupportedKind;
    default?: unknown;
    /** Present exactly when `kind` is `"enum"`. */
    options?: EnumOption[];
    /** Present exactly when `kind` is `"container"`: the container type the picker is filtered to. */
    containerType?: string;
}

export interface UnsupportedField extends FieldBase {
    kind: "unsupported";
    /** What the schema asked for, phrased for a human: `array`, `nested object`, `oneOf`, … */
    detail: string;
}

export type SchemaField = SupportedField | UnsupportedField;

export interface SchemaForm {
    title?: string;
    description?: string;
    fields: SchemaField[];
    /**
     * Set when the schema is not an object schema at all. There is no honest way to render a settings
     * form for `type: "array"` at the root, and pretending otherwise would invent a shape the plugin
     * never asked for.
     */
    unsupportedRoot?: string;
}

/** A draft is what the inputs are bound to: text stays text until it is saved. */
export type FormDraft = Record<string, string | boolean>;

export function parseSettingsSchema(schema: Record<string, unknown> | undefined): SchemaForm {
    if (!schema) {
        return { fields: [] };
    }

    const title = stringOrUndefined(schema.title);
    const description = stringOrUndefined(schema.description);
    const type = schema.type;

    if (type !== undefined && type !== "object") {
        return { title, description, fields: [], unsupportedRoot: describeType(type) };
    }

    const properties = schema.properties;
    if (!isRecord(properties)) {
        // An object schema with no properties is a plugin saying "I have no settings", which is a
        // perfectly ordinary thing to say; it is only unrenderable if `properties` is the wrong shape.
        return {
            title,
            description,
            fields: [],
            ...(properties === undefined ? {} : { unsupportedRoot: "a non-object `properties`" })
        };
    }

    const required = new Set(Array.isArray(schema.required) ? schema.required.filter(isString) : []);

    return {
        title,
        description,
        fields: Object.entries(properties).map(([name, raw]) => field(name, raw, required.has(name)))
    };
}

function field(name: string, raw: unknown, required: boolean): SchemaField {
    if (!isRecord(raw)) {
        return { name, label: name, required, kind: "unsupported", detail: "a property that is not a schema" };
    }

    const base: FieldBase = {
        name,
        label: stringOrUndefined(raw.title) ?? name,
        required,
        ...(stringOrUndefined(raw.description) !== undefined && { description: String(raw.description) })
    };

    for (const combinator of ["oneOf", "anyOf", "allOf", "not", "$ref"]) {
        if (raw[combinator] !== undefined) {
            return { ...base, kind: "unsupported", detail: `\`${combinator}\`` };
        }
    }

    if (raw.enum !== undefined) {
        if (!Array.isArray(raw.enum) || raw.enum.length === 0 || !raw.enum.every(isScalar)) {
            return { ...base, kind: "unsupported", detail: "an `enum` of non-scalar values" };
        }
        return {
            ...base,
            kind: "enum",
            ...(raw.default !== undefined && { default: raw.default }),
            options: raw.enum.map((value) => ({ key: String(value), label: String(value), value }))
        };
    }

    const annotation = raw[CONTAINER_ANNOTATION];
    if (isRecord(annotation)) {
        const wanted = stringOrUndefined(annotation.type);
        if (raw.type !== "string" || wanted === undefined) {
            // A pointer is a string, and a picker with no type to filter by would offer the whole
            // tree — including everything the target could never legally be.
            return { ...base, kind: "unsupported", detail: `\`${CONTAINER_ANNOTATION}\` without a string type` };
        }
        return { ...base, kind: "container", containerType: wanted };
    }

    const type = raw.type;
    if (type === "string" || type === "number" || type === "integer" || type === "boolean") {
        return { ...base, kind: type, ...(raw.default !== undefined && { default: raw.default }) };
    }

    return { ...base, kind: "unsupported", detail: describeType(type) };
}

/**
 * The draft the inputs bind to: the stored value where there is one, the schema's `default` where
 * there is not, and an empty string otherwise. Unsupported fields get no entry — they are displayed,
 * not edited.
 */
export function toDraft(form: SchemaForm, settings: Record<string, unknown>): FormDraft {
    const draft: FormDraft = {};
    for (const entry of form.fields) {
        if (entry.kind === "unsupported") {
            continue;
        }
        const value = settings[entry.name] ?? entry.default;
        if (entry.kind === "boolean") {
            draft[entry.name] = value === true;
        } else {
            draft[entry.name] = value === undefined || value === null ? "" : String(value);
        }
    }
    return draft;
}

export interface SaveResult {
    /** The full settings object to PATCH, or undefined when `errors` is non-empty. */
    values?: Record<string, unknown>;
    errors: Record<string, string>;
}

/**
 * Merges the draft back over the settings that are already stored. Starting from `settings` rather
 * than from `{}` is the whole reason unsupported fields are safe: the PATCH replaces the settings
 * object wholesale, so anything this form could not draw has to be carried across by hand.
 */
export function toSettings(form: SchemaForm, draft: FormDraft, settings: Record<string, unknown>): SaveResult {
    const values: Record<string, unknown> = { ...settings };
    const errors: Record<string, string> = {};

    for (const entry of form.fields) {
        if (entry.kind === "unsupported") {
            continue;
        }
        const raw = draft[entry.name];

        if (entry.kind === "boolean") {
            values[entry.name] = raw === true;
            continue;
        }

        const text = typeof raw === "string" ? raw.trim() : "";
        if (text === "") {
            if (entry.required) {
                errors[entry.name] = "This setting is required";
            } else {
                // An emptied optional field is a removal, not an empty string: the plugin's own
                // default should apply again, and only an absent key means that.
                delete values[entry.name];
            }
            continue;
        }

        if (entry.kind === "enum") {
            const option = entry.options?.find((candidate) => candidate.key === text);
            if (!option) {
                errors[entry.name] = "Pick one of the offered values";
                continue;
            }
            values[entry.name] = option.value;
            continue;
        }

        if (entry.kind === "string" || entry.kind === "container") {
            // A container reference is a plain id string; the picker is what makes it choosable.
            values[entry.name] = text;
            continue;
        }

        const parsed = Number(text);
        if (!Number.isFinite(parsed)) {
            errors[entry.name] = "Enter a number";
        } else if (entry.kind === "integer" && !Number.isInteger(parsed)) {
            errors[entry.name] = "Enter a whole number";
        } else {
            values[entry.name] = parsed;
        }
    }

    return Object.keys(errors).length > 0 ? { errors } : { values, errors };
}

function describeType(type: unknown): string {
    if (type === "array") {
        return "an array";
    }
    if (type === "object") {
        return "a nested object";
    }
    if (type === undefined) {
        return "no declared type";
    }
    if (Array.isArray(type)) {
        return "a union of types";
    }
    return `the type \`${String(type)}\``;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
    return typeof value === "string";
}

function isScalar(value: unknown): value is string | number | boolean {
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function stringOrUndefined(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}
