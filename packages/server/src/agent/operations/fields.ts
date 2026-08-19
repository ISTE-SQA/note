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
}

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

    for (const [name, raw] of Object.entries(given)) {
        if (!declared.includes(name)) {
            dropped.push(name);
            continue;
        }
        const value = coerce(raw, properties[name]?.type);
        if (value === undefined) {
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

    return { fields, dropped, missing };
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
    if (names.length === 0) {
        return `${descriptor.type}: ${descriptor.label} (title only)`;
    }
    const parts = names.map((name) => {
        const type = typeof properties[name]?.type === "string" ? (properties[name].type as string) : "string";
        return `${name}${required.has(name) ? "*" : ""}: ${type}`;
    });
    return `${descriptor.type}: ${descriptor.label} — ${parts.join(", ")}`;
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
    if (value === null || value === undefined) {
        return undefined;
    }
    switch (declared) {
        case "boolean":
            return typeof value === "boolean" ? value : String(value).toLowerCase() === "true";
        case "number":
        case "integer": {
            const parsed = typeof value === "number" ? value : Number(value);
            return Number.isFinite(parsed) ? parsed : undefined;
        }
        case "array":
            return Array.isArray(value) ? value : undefined;
        case "object":
            return typeof value === "object" && !Array.isArray(value) ? value : undefined;
        case "string":
            return typeof value === "string" ? value : String(value);
        default:
            return value;
    }
}
