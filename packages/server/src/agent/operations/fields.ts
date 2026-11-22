import type { ContainerTypeDescriptor } from "../../containers/registry.js";

/**
 * `agentSchema`, used (Note.md §5.4, PLAN M10.4).
 *
 * Nine manifests have declared one since Milestone 9 and nothing read them, so `create_container`
 * could make a calendar event and could not give it a date — the container appeared, empty, and the
 * agent reported success. This is the module that reads them.
 *
 * **What a schema omits, the agent cannot write.** That is the security property and it is enforced
 * here rather than in the tool description, because a description is a request and this is a filter:
 * a property the schema does not declare is dropped, silently and always, whatever the model asked
 * for. `calendar-event`'s create schema offers title, start, end, allDay, location and notes and
 * deliberately no `invitees` — so an event the agent makes has no guest list, not because it was
 * told not to but because there is no path (ADR 0035).
 *
 * This is deliberately **not** a JSON Schema validator. It reads `properties`, `required` and the
 * scalar `type` of each property, and nothing else: `oneOf`, `$ref`, `pattern` and the rest are a
 * plugin's business to check when it reads its own config. What the platform owes is that nothing
 * undeclared gets through, which is a filter's job, not a validator's.
 */

/** Where a field goes once it is through the filter. */
export interface AgentFields {
    /** The container's title, if the schema offers one and the caller supplied it. */
    title?: string;
    /** Markdown for the content document. Only for types whose CRDT layout is `document@1`. */
    content?: string;
    /** Markdown to add at the end instead of replacing. `edit` schemas offer this; `create` does not. */
    append?: string;
    /** Everything else, for `container.config` — what a plugin reads to know what this container is. */
    config: Record<string, unknown>;
}

/**
 * The three property names the **platform** claims, everywhere, in every type's schema.
 *
 * A convention rather than a rule the manifests state, and it is worth naming because it is the one
 * thing a plugin author has to know: `title` is the container's title, `content` and `append` are its
 * markdown body, and any other property is configuration. The alternative was a second field in every
 * `agentSchema` saying which of its properties mean which — a question every author would have to
 * answer and every one of them would answer the same way.
 */
const reserved = new Set(["title", "content", "append"]);

export interface FilterResult {
    fields: AgentFields;
    /** Names the caller supplied that the schema does not declare. Reported, never written. */
    dropped: string[];
    /** Required names the caller did not supply. */
    missing: string[];
    /**
     * Names the schema *does* declare whose value was not of the declared kind and could not be
     * bent into it — a string where an array was wanted, a word where a number was.
     *
     * Separate from {@link dropped} because it is a different sentence to the caller: that one says
     * "this type has no such field", and this one says "it has that field and I could not use what
     * you gave it". Until 2026-08-24 the two were one silence — {@link coerce} returned undefined and
     * the loop simply moved on — so a draft addressed to `to: "bob@example.com"` against an array
     * came back reporting success with no recipient and nothing said about why.
     */
    malformed: string[];
}

/**
 * What a caller gave, sorted against the type's agent schema for `mode`: the fields to write, and the
 * names that were undeclared, missing or of the wrong kind (see {@link FilterResult}).
 */
export function filterAgentFields(
    descriptor: ContainerTypeDescriptor | undefined,
    mode: "create" | "edit",
    given: Record<string, unknown>
): FilterResult {
    const schema = descriptor?.agentSchema?.[mode];
    const properties = (schema?.properties ?? {}) as Record<string, { type?: unknown } | undefined>;
    const declared = Object.keys(properties);
    const required = Array.isArray(schema?.required) ? (schema.required as unknown[]).filter(isString) : [];

    const fields: AgentFields = { config: {} };
    const dropped: string[] = [];
    const malformed: string[] = [];

    for (const [name, raw] of Object.entries(given)) {
        if (!declared.includes(name)) {
            dropped.push(name);
            continue;
        }
        // Nothing said is not the same as something unusable: a caller that passes `location: null`
        // has left it out, and saying so back would be noise.
        if (raw === null || raw === undefined) {
            continue;
        }
        const value = coerce(raw, properties[name]?.type);
        if (value === undefined) {
            malformed.push(name);
            continue;
        }
        if (name === "title") {
            fields.title = String(value).slice(0, 200);
        } else if (name === "content") {
            fields.content = String(value);
        } else if (name === "append") {
            fields.append = String(value);
        } else {
            fields.config[name] = value;
        }
    }

    const missing = required.filter((name) => {
        if (reserved.has(name)) {
            return fields[name as "title" | "content" | "append"] === undefined;
        }
        return !(name in fields.config);
    });

    return { fields, dropped, missing, malformed };
}

/**
 * Whether a type has told the agent how to fill one of these at all.
 *
 * A type with no `agentSchema.create` is one whose author has not thought about the agent making one,
 * and the honest reading of that is "not yet" rather than "with no fields": creating an empty shell
 * of a type nobody described is how the agent used to report success for a calendar event with no
 * date. Types the platform owns are the exception — a `directory` is a title and a place, and there
 * is nothing else it could be asked.
 */
export function describesCreation(descriptor: ContainerTypeDescriptor | undefined): boolean {
    return Boolean(descriptor?.agentSchema?.create) || descriptor?.pluginId === "note.core";
}

/**
 * A human sentence naming what a type's create schema takes, for the operation's description.
 *
 * Written into the tool description rather than expressed as a per-type `oneOf` in the argument
 * schema, because the argument schema has to be one shape: `type` is chosen by the model in the same
 * call, so a schema that varied by it would have to be a union of fourteen objects — which several
 * providers will not accept and none of them handle well. The filter above is what makes the loose
 * schema safe; this is what makes it usable.
 */
export function describeFields(descriptor: ContainerTypeDescriptor): string {
    const schema = descriptor.agentSchema?.create;
    const properties = (schema?.properties ?? {}) as Record<string, { type?: unknown; description?: unknown }>;
    const required = new Set(Array.isArray(schema?.required) ? (schema.required as unknown[]).filter(isString) : []);
    const names = Object.keys(properties);
    const parts = names.map((name) => {
        const type = typeof properties[name]?.type === "string" ? (properties[name].type as string) : "string";
        const about = properties[name]?.description;
        // The description is the whole reason a plugin author writes one, and until 2026-08-24 nothing
        // read it: "Who it is addressed to, as e-mail addresses. Nothing is sent." and "Reference
        // another container with !embed[<containerId>] on a line of its own" were both written into
        // manifests, for the model, and never sent to it. Trimmed because this list is in the tool
        // description and is therefore sent on every round of every turn.
        const gloss = typeof about === "string" && about.trim() ? ` (${clip(about.trim())})` : "";
        return `${name}${required.has(name) ? "*" : ""}: ${type}${gloss}`;
    });
    const fields = parts.length > 0 ? parts.join(", ") : "title only";
    return `${descriptor.type}: ${descriptor.label} — in ${placesFor(descriptor)} — ${fields}`;
}

/** A description down to one clause, at a word boundary. */
function clip(text: string): string {
    const flat = text.replace(/\s+/g, " ");
    if (flat.length <= glossLimit) {
        return flat;
    }
    const cut = flat.slice(0, glossLimit);
    return `${cut.slice(0, cut.lastIndexOf(" ")) || cut}…`;
}

/** Long enough for a sentence that says something, short enough to pay for on every round. */
const glossLimit = 110;

/**
 * Where one of these may be created, named the way `create_container` takes `parentId`.
 *
 * The list said what each type *holds* and never where it *goes*, and the constraints are tight:
 * a `mail-draft` only inside a mail folder or thread, a `rocketchat-draft` only inside a channel,
 * a `calendar-event` only inside a calendar. A model that cannot see that has to find out by being
 * refused, and being refused costs a round out of the six a turn gets — which on 2026-08-24 was the
 * whole of why "draft a reply to the last mail in my inbox" ended with a paragraph of prose and no
 * draft: seventeen calls spent walking the tree, and the budget gone before it wrote anything.
 *
 * Type ids rather than labels, because ids are what the caller passes back.
 */
function placesFor(descriptor: ContainerTypeDescriptor): string {
    if (descriptor.creatableIn.includes("*")) {
        return "any container that takes one";
    }
    return descriptor.creatableIn.length > 0 ? descriptor.creatableIn.join(" or ") : "nothing you can reach";
}

function isString(value: unknown): value is string {
    return typeof value === "string";
}

/**
 * The declared scalar type, applied loosely.
 *
 * Loosely on purpose: a model that answers `"true"` for a boolean or `"3"` for a number has said the
 * right thing in the wrong shape, and refusing the whole call over it costs a round trip to learn
 * nothing. What is *not* loose is the property name — an undeclared one is dropped above and never
 * reaches this.
 */
function coerce(value: unknown, declared: unknown): unknown {
    switch (declared) {
        case "boolean":
            return typeof value === "boolean" ? value : String(value).toLowerCase() === "true";
        case "number":
        case "integer": {
            const parsed = typeof value === "number" ? value : Number(value);
            return Number.isFinite(parsed) ? parsed : undefined;
        }
        case "array":
            // One of a thing is a list of one, and answering `to: "bob@example.com"` for a list of
            // addresses is the same kind of near-miss as `"true"` for a boolean — the right thing in
            // the wrong shape. An object is not: `{to: {...}}` is a different answer, not this one
            // badly spelled, and it goes back as malformed.
            if (Array.isArray(value)) {
                return value;
            }
            return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
                ? [value]
                : undefined;
        case "object":
            return typeof value === "object" && !Array.isArray(value) ? value : undefined;
        case "string":
            return typeof value === "string" ? value : String(value);
        default:
            return value;
    }
}
