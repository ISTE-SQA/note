/**
 * The settings dialog's form generator (Note.md §2.3, §6.4).
 *
 * A plugin's manifest may carry `settings.schema`, a JSON Schema, and the platform renders it as that
 * plugin's section of the settings dialog. This module turns such a schema into a flat list of fields
 * and does nothing else — no rendering, no I/O — so the part that is easy to get subtly wrong is a
 * pure function over plain data.
 *
 * **What it supports, on purpose:** an object schema whose properties are `string`, `number`,
 * `integer`, `boolean`, or any of those constrained by `enum`, with `title`, `description`, `default`,
 * `required` and — for the numbers — `minimum`, `maximum` and `multipleOf`, plus the four `x-note-`
 * annotations below. That is the whole of it.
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

export type SupportedKind = "string" | "number" | "integer" | "boolean" | "enum" | "container" | "children";

/**
 * A list of strings drawn as a **checklist of the configured container's own children**.
 *
 * ```json
 * "hiddenFolders": { "type": "array", "items": { "type": "string" },
 *                    "x-note-children": { "type": "mail-folder", "value": "path" } }
 * ```
 *
 * `type` narrows the children to one container type; `value` is the `config` key whose string is
 * what gets stored. The stored array holds the **unticked** ones, so a child that appears later is
 * ticked without anybody having done anything — which is the answer a mailbox wants for a folder the
 * server grows next month (ADR 0155).
 *
 * Only a form drawn for a container that already exists can list its children; a create form says so
 * instead of drawing an empty list.
 */
export const CHILDREN_ANNOTATION = "x-note-children";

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

/**
 * Human labels for an `enum`, keyed by the value.
 *
 * ```json
 * "auth": { "type": "string", "enum": ["none", "botPassword"],
 *           "x-note-enum-labels": { "none": "No sign-in", "botPassword": "Bot password" } }
 * ```
 *
 * Without it the select shows the wire value, which is written for the code that reads it —
 * `botPassword` is a correct thing to store and a poor thing to offer somebody. JSON Schema has no
 * standard for this (the idiomatic `oneOf` of `const`/`title` is a combinator, and combinators are
 * refused here on purpose), so it is an annotation like the other two.
 */
export const ENUM_LABELS_ANNOTATION = "x-note-enum-labels";

/**
 * Shows a field only when another field has one of the listed values.
 *
 * ```json
 * "password": { "type": "string", "x-note-visible-when": { "field": "auth", "equals": ["botPassword"] } }
 * ```
 *
 * This exists for one shape and is deliberately no more general than it: a form that asks **how** to
 * sign in and then asks for the credentials that method needs. Showing all of them at once asks a
 * person to work out which four of the seven boxes apply to them, and marking any of them `required`
 * would then be a lie for everybody who picked a different method.
 *
 * A hidden field is not validated and its stored value is left exactly as it was ({@link toSettings}),
 * which is the same promise unsupported fields get: the dialog never destroys configuration it did
 * not draw. So switching a method back and forth does not lose the credentials of either.
 */
export const VISIBLE_WHEN_ANNOTATION = "x-note-visible-when";

/**
 * Says that an **empty box is an answer** on a `number` or `integer` field: no limit, all of them.
 *
 * ```json
 * "pages": { "type": "integer", "default": 200, "maximum": 5000, "x-note-unlimited": true }
 * ```
 *
 * A count usually has no way to say "everything" — the largest number the field accepts is a guess
 * at it, and 0 is already taken (`categories: 0` means *no* categories, which is the opposite). So
 * the form draws an **All** toggle beside the box: pressing it empties the box, and emptying the box
 * by hand is the same thing. There is one state, not two, which is why nothing can drift.
 *
 * What reaches the settings object for All is **`null`**, not an absent key. Absent already means
 * "no opinion, use the plugin's default" ({@link toSettings}), and a field that means "all" is very
 * much an opinion. A field carrying this is therefore never reported as missing, whatever `required`
 * says — blank is a filled-in answer here.
 */
export const UNLIMITED_ANNOTATION = "x-note-unlimited";

/** What {@link VISIBLE_WHEN_ANNOTATION} parses into: the controlling field and the values that show this one. */
export interface VisibleWhen {
    field: string;
    equals: (string | number | boolean)[];
}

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
    /** Set by {@link VISIBLE_WHEN_ANNOTATION}: this field is drawn only for certain values of another. */
    visibleWhen?: VisibleWhen;
}

export interface SupportedField extends FieldBase {
    kind: SupportedKind;
    default?: unknown;
    /** Present exactly when `kind` is `"enum"`. */
    options?: EnumOption[];
    /**
     * Present when `kind` is `"container"` (the type the picker is filtered to) or `"children"` (the
     * type of child the checklist lists).
     */
    containerType?: string;
    /** Present exactly when `kind` is `"children"`: the `config` key whose value is stored. */
    valueKey?: string;
    /**
     * `minimum`/`maximum`/`multipleOf`, for `number` and `integer`.
     *
     * They were read by nothing before the box could enforce them: the native input took them as
     * attributes, which constrain its arrows and not a typed value, so a schema saying `maximum: 5000`
     * accepted 90000 and stored it. {@link SupportedKind} numbers now go to `NumberInput`, which
     * clamps.
     */
    min?: number;
    max?: number;
    step?: number;
    /** Set by {@link UNLIMITED_ANNOTATION}: an empty box means "no limit", and is stored as `null`. */
    unlimited?: boolean;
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

    const base = fieldBase(name, raw, required);

    for (const combinator of ["oneOf", "anyOf", "allOf", "not", "$ref"]) {
        if (raw[combinator] !== undefined) {
            return { ...base, kind: "unsupported", detail: `\`${combinator}\`` };
        }
    }

    if (raw.enum !== undefined) {
        return enumField(base, raw);
    }

    const children = raw[CHILDREN_ANNOTATION];
    if (isRecord(children)) {
        return childrenField(base, raw, children);
    }

    const annotation = raw[CONTAINER_ANNOTATION];
    if (isRecord(annotation)) {
        return containerField(base, raw, annotation);
    }

    return typedField(base, raw);
}

/** What every field has, drawable or not: its name, label, `required`, description and visibility rule. */
function fieldBase(name: string, raw: Record<string, unknown>, required: boolean): FieldBase {
    return {
        name,
        label: stringOrUndefined(raw.title) ?? name,
        required,
        ...(stringOrUndefined(raw.description) !== undefined && { description: String(raw.description) }),
        // Read before the refusals below, so a field the dialog cannot draw is at least drawn in the
        // right place — an unsupported credential belonging to one sign-in method should not be shown
        // to somebody who picked another.
        ...(visibleWhen(raw[VISIBLE_WHEN_ANNOTATION]) !== undefined && {
            visibleWhen: visibleWhen(raw[VISIBLE_WHEN_ANNOTATION])
        })
    };
}

/** A property with an `enum`: a select of its values, or unsupported unless they are all scalars. */
function enumField(base: FieldBase, raw: Record<string, unknown>): SchemaField {
    if (!Array.isArray(raw.enum) || raw.enum.length === 0 || !raw.enum.every(isScalar)) {
        return { ...base, kind: "unsupported", detail: "an `enum` of non-scalar values" };
    }
    const labels = raw[ENUM_LABELS_ANNOTATION];
    const labelled = isRecord(labels) ? labels : {};
    return {
        ...base,
        kind: "enum",
        ...(raw.default !== undefined && { default: raw.default }),
        options: raw.enum.map((value) => ({
            key: String(value),
            label: stringOrUndefined(labelled[String(value)]) ?? String(value),
            value
        }))
    };
}

/** A property carrying {@link CHILDREN_ANNOTATION}: a checklist, or unsupported when the annotation is incomplete. */
function childrenField(base: FieldBase, raw: Record<string, unknown>, children: Record<string, unknown>): SchemaField {
    const items = isRecord(raw.items) ? raw.items : {};
    const childType = stringOrUndefined(children.type);
    const valueKey = stringOrUndefined(children.value);
    if (raw.type !== "array" || items.type !== "string" || childType === undefined || valueKey === undefined) {
        return {
            ...base,
            kind: "unsupported",
            detail: `\`${CHILDREN_ANNOTATION}\` needs an array of strings, a \`type\` and a \`value\``
        };
    }
    return { ...base, kind: "children", containerType: childType, valueKey };
}

/** A property carrying {@link CONTAINER_ANNOTATION}: a picker, or unsupported without a string type to filter by. */
function containerField(
    base: FieldBase,
    raw: Record<string, unknown>,
    annotation: Record<string, unknown>
): SchemaField {
    const wanted = stringOrUndefined(annotation.type);
    if (raw.type !== "string" || wanted === undefined) {
        // A pointer is a string, and a picker with no type to filter by would offer the whole
        // tree — including everything the target could never legally be.
        return { ...base, kind: "unsupported", detail: `\`${CONTAINER_ANNOTATION}\` without a string type` };
    }
    return { ...base, kind: "container", containerType: wanted };
}

/** A property by its plain `type`: number, integer, string or boolean, and unsupported for anything else. */
function typedField(base: FieldBase, raw: Record<string, unknown>): SchemaField {
    const type = raw.type;
    if (type === "number" || type === "integer") {
        return {
            ...base,
            kind: type,
            ...(raw.default !== undefined && { default: raw.default }),
            ...(typeof raw.minimum === "number" && { min: raw.minimum }),
            ...(typeof raw.maximum === "number" && { max: raw.maximum }),
            // A whole number steps by one unless the schema says otherwise; a `number` with no
            // `multipleOf` has no natural step, and the box is then typed into rather than stepped.
            ...(typeof raw.multipleOf === "number" ? { step: raw.multipleOf } : type === "integer" && { step: 1 }),
            ...(raw[UNLIMITED_ANNOTATION] === true && { unlimited: true })
        };
    }
    if (type === "string" || type === "boolean") {
        return { ...base, kind: type, ...(raw.default !== undefined && { default: raw.default }) };
    }

    return { ...base, kind: "unsupported", detail: describeType(type) };
}

/**
 * Whether a field is drawn, given what the rest of the form currently says.
 *
 * The draft rather than the stored settings, because the answer has to change **as somebody types**:
 * picking a different sign-in method in the select must swap the credential fields under it in the
 * same breath, not on the next save.
 *
 * A rule pointing at a field that does not exist shows the field. A schema that says "only when
 * `auth` is X" and has no `auth` is a mistake in the manifest, and hiding a credential box forever is
 * the worst way to report one.
 */
export function isVisible(field: SchemaField, draft: FormDraft): boolean {
    const rule = field.visibleWhen;
    if (!rule) {
        return true;
    }
    const current = draft[rule.field];
    if (current === undefined) {
        return true;
    }
    return rule.equals.some((value) => (typeof current === "boolean" ? current === value : String(value) === current));
}

/** The fields to draw, in order. What every consumer of {@link parseSettingsSchema} should iterate. */
export function visibleFields(form: SchemaForm, draft: FormDraft): SchemaField[] {
    return form.fields.filter((field) => isVisible(field, draft));
}

function visibleWhen(raw: unknown): VisibleWhen | undefined {
    if (!isRecord(raw)) {
        return undefined;
    }
    const field = stringOrUndefined(raw.field);
    const equals = Array.isArray(raw.equals) ? raw.equals.filter(isScalar) : [];
    return field !== undefined && equals.length > 0 ? { field, equals } : undefined;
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
        // `??` would read the stored `null` as "nothing stored" and put the default back, which is
        // exactly the answer All was chosen instead of.
        const stored = settings[entry.name];
        const value = entry.unlimited && stored === null ? null : (stored ?? entry.default);
        if (entry.kind === "boolean") {
            draft[entry.name] = value === true;
        } else if (entry.kind === "children") {
            // A draft holds text, so the list travels as JSON and is parsed back in `toSettings`.
            draft[entry.name] = JSON.stringify(
                Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
            );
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
 * object wholesale, so anything this form could not draw has to be carried across by hand — and a
 * field hidden by {@link VISIBLE_WHEN_ANNOTATION} is carried across by exactly the same route.
 */
export function toSettings(form: SchemaForm, draft: FormDraft, settings: Record<string, unknown>): SaveResult {
    const values: Record<string, unknown> = { ...settings };
    const errors: Record<string, string> = {};

    for (const entry of form.fields) {
        if (entry.kind === "unsupported") {
            continue;
        }
        if (!isVisible(entry, draft)) {
            // Not asked, so not answered — and whatever is stored under it stays stored. A person
            // who switches a mail account from a password to a token and back should find their
            // ports where they left them, and must not be told a hidden box is required.
            continue;
        }
        const raw = draft[entry.name];

        if (entry.kind === "boolean") {
            values[entry.name] = raw === true;
            continue;
        }

        if (entry.kind === "children") {
            // Always an array, never absent: an empty list is the answer "hide none of them".
            values[entry.name] = stringList(raw);
            continue;
        }

        const text = typeof raw === "string" ? raw.trim() : "";
        if (text === "") {
            if (entry.unlimited) {
                // Blank is the answer "all of them", and only an explicit null says so: deleting the
                // key would hand the plugin's own default back.
                values[entry.name] = null;
            } else if (entry.required) {
                errors[entry.name] = "This setting is required";
            } else {
                // An emptied optional field is a removal, not an empty string: the plugin's own
                // default should apply again, and only an absent key means that.
                delete values[entry.name];
            }
            continue;
        }

        const read = readText(entry, text);
        if ("error" in read) {
            errors[entry.name] = read.error;
        } else {
            values[entry.name] = read.value;
        }
    }

    return Object.keys(errors).length > 0 ? { errors } : { values, errors };
}

/** A non-blank text box's value for an enum, string, container or number field, or why it is refused. */
function readText(entry: SupportedField, text: string): { value: unknown } | { error: string } {
    if (entry.kind === "enum") {
        const option = entry.options?.find((candidate) => candidate.key === text);
        if (!option) {
            return { error: "Pick one of the offered values" };
        }
        return { value: option.value };
    }

    if (entry.kind === "string" || entry.kind === "container") {
        // A container reference is a plain id string; the picker is what makes it choosable.
        return { value: text };
    }

    const parsed = Number(text);
    if (!Number.isFinite(parsed)) {
        return { error: "Enter a number" };
    } else if (entry.kind === "integer" && !Number.isInteger(parsed)) {
        return { error: "Enter a whole number" };
    } else {
        return { value: parsed };
    }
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

/** An `x-note-children` draft — a JSON list as text — back to its strings. Anything unreadable is empty. */
function stringList(raw: unknown): string[] {
    if (typeof raw !== "string" || raw === "") {
        return [];
    }
    try {
        const parsed: unknown = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter(isString) : [];
    } catch {
        return [];
    }
}

function isScalar(value: unknown): value is string | number | boolean {
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function stringOrUndefined(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}
