import type { Container } from "@note/protocol";
import type { ContainerTypeDescriptor } from "../../containers/registry.js";
import { isNotFound } from "../../http/errors.js";
import { describeFields, describesCreation, filterAgentFields, type AgentFields } from "./fields.js";
import {
    approvalTitle,
    asNumber,
    asRecord,
    containerIdArgs,
    containerToEdit,
    named,
    requireId,
    subtreeSize
} from "./helpers.js";
import type { Operation, OperationContext, OperationDeps } from "./registry.js";

/**
 * The operations that change something (ADR 0035's `write`, `confirm` and the escalations between).
 *
 * Everything here is about the user's **own tree**, inside their own permissions, and recoverable —
 * which is what makes `write` a defensible class for most of it. Two things are not:
 *
 *  - **Delete** is `confirm` and cannot be stickied. It takes a subtree out of view in one call, and
 *    what is under something is not always what you remember being under it. Recoverable is not the
 *    same as noticed.
 *  - **Moving or renaming something the agent did not make in this conversation** escalates. Tidying
 *    its own output is ordinary; rearranging a tree somebody else built is hard to notice and hard to
 *    undo, and the difference is a fact about the call rather than about the operation.
 *
 * There is no `purge`, no `share`, no ACL write and no secret write, in any class. Those are `never`
 * and the way `never` is expressed for a platform operation is that the operation does not exist —
 * which is also why this file has no imports that would let one be written.
 */
/** One line, and a short one: it is read at the start of every conversation this person ever has. */
const memoryLineLimit = 200;

/** Whether the agent made this container in this conversation. The whole of the move/rename rule. */
const isOwn = (ctx: OperationContext, containerId: string): boolean => ctx.own.has(containerId);

/**
 * Whether a parent belongs to something that is mirroring, rather than to the user's own tree.
 *
 * A mail folder, a wiki, a chat room: their contents arrive from somewhere else and are
 * reconciled, so a container the agent puts inside one is either deleted by the next sync or
 * quietly changes what the mirror thinks it has. `offered: false` on a plugin's own type is
 * exactly the manifest saying "only my code creates these", which is the same sentence.
 */
async function intoAMirror(deps: OperationDeps, parentId: string): Promise<boolean> {
    // Fails closed: a parent that does not exist is no mirror (the create then fails on it), but a
    // lookup that failed for any other reason escalates to `confirm` rather than waving the call through.
    const row = await deps.containers.row(parentId).catch((error: unknown) => (isNotFound(error) ? undefined : null));
    if (row === null) {
        return true;
    }
    if (!row) {
        return false;
    }
    const descriptor = (await deps.types.ready()).get(row.type);
    return Boolean(descriptor) && descriptor!.pluginId !== "note.core" && !descriptor!.offered;
}

/**
 * The write operations, in the order the agent is shown them. Each is built by its own function
 * below; the escalation predicates they share are {@link isOwn} and {@link intoAMirror}.
 */
export function writeOperations(deps: OperationDeps): Operation[] {
    return [
        createContainerOperation(deps),
        editContainerOperation(deps),
        rememberOperation(deps),
        renameContainerOperation(deps),
        moveContainerOperation(deps),
        copyContainerOperation(deps),
        linkContainerOperation(deps),
        restoreContainerOperation(deps),
        deleteContainerOperation(deps)
    ];
}

/** What `create_container` tells the model it does. `index.ts` appends the installed types to it. */
const createContainerDescription =
    "Create a container. `fields` carries the type's own content and configuration, and each " +
    "type declares what it accepts — anything it does not declare is dropped. Types and their " +
    "fields are listed below; a `*` marks a required one.";

/** The arguments of `create_container`: where, of what type, called what, and the type's own fields. */
const createContainerArgs: Record<string, unknown> = {
    type: "object",
    properties: {
        parentId: { type: "string", description: "The container to create it inside." },
        type: { type: "string", description: "One of the types listed in this operation's description." },
        title: { type: "string" },
        fields: {
            type: "object",
            description:
                "The type's own fields. `content` is markdown for types whose body is markdown; " +
                "everything else is that type's configuration.",
            additionalProperties: true
        }
    },
    required: ["parentId", "type", "title"]
};

/** The machine-readable half of a `create_container` answer: what was made. */
const createContainerResult: Record<string, unknown> = {
    type: "object",
    properties: {
        containerId: { type: "string" },
        type: { type: "string" },
        title: { type: "string" }
    }
};

/**
 * The descriptor of a type the assistant is about to create, or the refusal for one whose plugin has
 * not said what goes in it (see {@link describesCreation}).
 */
async function creatableDescriptor(deps: OperationDeps, type: string): Promise<ContainerTypeDescriptor | undefined> {
    const descriptor = (await deps.types.ready()).get(type);
    if (!describesCreation(descriptor)) {
        throw new Error(
            `A ${type} cannot be created by the assistant: its plugin publishes no agentSchema, ` +
                "so there is no way to say what should be in it. Its own view can make one."
        );
    }
    return descriptor;
}

/** `create_container`: a new container of an offered type, filled from the type's own create schema. `confirm` when the parent is a mirror. */
function createContainerOperation(deps: OperationDeps): Operation {
    return {
        name: "create_container",
        label: "Create container",
        risk: "write",
        creates: true,
        description: createContainerDescription,
        args: createContainerArgs,
        result: createContainerResult,
        async classify(_ctx, args) {
            const parentId = typeof args.parentId === "string" ? args.parentId : "";
            return parentId && (await intoAMirror(deps, parentId)) ? "confirm" : "write";
        },
        async describe(ctx, args) {
            const where = await approvalTitle(deps, ctx.userId, String(args.parentId ?? ""));
            return `Create a ${String(args.type ?? "container")} called ${named(String(args.title ?? ""))} in ${named(where)}`;
        },
        async run(ctx, args) {
            const type = String(args.type ?? "document");
            const descriptor = await creatableDescriptor(deps, type);
            const given = { ...asRecord(args.fields), title: args.title };
            const { fields, missing, dropped, malformed } = filterAgentFields(descriptor, "create", given);
            if (missing.length > 0) {
                throw new Error(`A ${type} needs ${missing.join(", ")}. Pass them in \`fields\`.`);
            }

            const created = await deps.containers.create(ctx.userId, {
                type,
                parentId: requireId(args.parentId),
                title: (fields.title ?? String(args.title ?? "Untitled")).slice(0, 200),
                icon: null,
                config: Object.keys(fields.config).length > 0 ? fields.config : null,
                linkTo: null
            });
            // Remembered so that moving or renaming it later stays `write`. It is the agent's own
            // output; tidying that up is not the thing the escalation is guarding against.
            ctx.own.add(created.id);

            if (fields.content) {
                await writeMarkdown(deps, ctx.userId, created.id, created.type, fields.content, "replace");
            }
            /*
             * `title` is never actually ignored, so it is never reported as ignored.
             *
             * It is the container's title whether or not the type's create schema declares one —
             * the platform's own types declare no schema at all and are made from a title and a
             * place — but the filter sees an undeclared field and drops it into this list. So
             * every `create_container` for a directory, a document or a workflow came back saying
             * "(ignored: title)" about a container that had just been given exactly that title,
             * and a model reading its own tool output has no way to tell that from a refusal: on
             * 2026-08-21 one answered it by creating the container a second time.
             */
            const ignored = dropped.filter((name) => name !== "title" || typeof args.title !== "string");
            return {
                summary: `created ${named(created.title)}`,
                detail:
                    `Created ${created.type} "${created.title}" with id ${created.id}.` +
                    unwritten(type, descriptor, ignored, malformed),
                value: { containerId: created.id, type: created.type, title: created.title }
            };
        }
    };
}

/** What `edit_container` tells the model it does, and that `content` is the whole body. */
const editContainerDescription =
    "Change a container's content or configuration. `fields` accepts whatever that type's edit " +
    "schema declares — `content` replaces a markdown body, `append` adds to the end, and " +
    "anything else is configuration. `content` rewrites the WHOLE body and discards what is " +
    "there: to change part of a document (a sentence, a heading, an embed) use edit_document.";

/** The arguments of `edit_container`: which container, and the type's own fields. */
const editContainerArgs: Record<string, unknown> = {
    type: "object",
    properties: {
        containerId: { type: "string" },
        fields: { type: "object", description: "The type's own fields.", additionalProperties: true }
    },
    required: ["containerId", "fields"]
};

/** The machine-readable half of an `edit_container` answer: which fields were written. */
const editContainerResult: Record<string, unknown> = {
    type: "object",
    properties: {
        containerId: { type: "string" },
        changed: { type: "array", items: { type: "string" } }
    }
};

/** `edit_container`: title, configuration (merged) and markdown body, through the type's edit schema. */
function editContainerOperation(deps: OperationDeps): Operation {
    return {
        name: "edit_container",
        label: "Change container",
        risk: "write",
        description: editContainerDescription,
        args: editContainerArgs,
        result: editContainerResult,
        async describe(ctx, args) {
            return `Change ${named(await approvalTitle(deps, ctx.userId, String(args.containerId ?? "")))}`;
        },
        async run(ctx, args) {
            const containerId = requireId(args.containerId);
            // The guard, before anything is read or written. `edit`, not `view`.
            const container = await containerToEdit(deps, ctx, containerId);
            const descriptor = (await deps.types.ready()).get(container.type);
            const { fields, missing, dropped, malformed } = filterAgentFields(
                descriptor,
                "edit",
                asRecord(args.fields)
            );
            if (missing.length > 0) {
                throw new Error(`That edit needs ${missing.join(", ")}.`);
            }

            const changed = await writeFields(deps, ctx.userId, containerId, container, fields);
            if (changed.length === 0) {
                throw nothingChanged(container.type, descriptor, dropped, malformed);
            }
            return {
                summary: `changed ${named(container.title)}`,
                detail:
                    `Changed ${changed.join(", ")} on "${container.title}".` +
                    unwritten(container.type, descriptor, dropped, malformed),
                value: { containerId, changed }
            };
        }
    };
}

/**
 * An `edit_container`'s filtered fields, written one after another — title, configuration (merged),
 * body, appended body — and the names of what was written, in that order.
 */
async function writeFields(
    deps: OperationDeps,
    userId: string,
    containerId: string,
    container: Container,
    fields: AgentFields
): Promise<string[]> {
    const changed: string[] = [];
    if (fields.title !== undefined) {
        await deps.containers.update(userId, containerId, { title: fields.title });
        changed.push("title");
    }
    if (Object.keys(fields.config).length > 0) {
        // Merged, not replaced: an edit schema that offers three of a type's twelve
        // configuration keys must not blank the other nine by saying nothing about them.
        const existing = (container.config ?? {}) as Record<string, unknown>;
        await deps.containers.update(userId, containerId, {
            config: { ...existing, ...fields.config }
        });
        changed.push(...Object.keys(fields.config));
    }
    if (fields.content !== undefined) {
        await writeMarkdown(deps, userId, containerId, container.type, fields.content, "replace");
        changed.push("content");
    }
    if (fields.append !== undefined) {
        await writeMarkdown(deps, userId, containerId, container.type, fields.append, "append");
        changed.push("append");
    }
    return changed;
}

/** The arguments of `remember`: the one line. */
const rememberArgs: Record<string, unknown> = {
    type: "object",
    properties: {
        text: {
            type: "string",
            description: "One line, in the third person: “Prefers British English”, not “I will use…”."
        }
    },
    required: ["text"]
};

/** `remember`: one line appended to the person's Memory document (ADR 0050). */
function rememberOperation(deps: OperationDeps): Operation {
    return {
        /*
         * ADR 0050. A `write` rather than a `confirm`: it appends a line to a document the person
         * can read and edit, in their own tree, and a dialog every time somebody says "call me
         * Nik" would teach them to click through dialogs.
         */
        name: "remember",
        label: "Remember a line",
        risk: "write",
        description:
            "Remember one short line about this person or how they work, for later conversations " +
            "— a preference, a name, where something lives. Not for the answer to the question " +
            "being asked now. It is appended to an ordinary document called Memory in their tree, " +
            "which they can edit, and which you are given at the start of every conversation.",
        args: rememberArgs,
        result: {
            type: "object",
            properties: { containerId: { type: "string" }, created: { type: "boolean" } }
        },
        async describe(_ctx, args) {
            return `Remember: ${named(String(args.text ?? ""))}`;
        },
        async run(ctx, args) {
            const line = String(args.text ?? "")
                .replace(/\s+/g, " ")
                .trim();
            if (!line) {
                return { summary: "nothing to remember", detail: "There was no text to remember." };
            }
            if (line.length > memoryLineLimit) {
                return {
                    summary: "too long to remember",
                    detail:
                        `A memory is one line of at most ${memoryLineLimit} characters. Say the same thing ` +
                        "shorter, or write it into a document instead."
                };
            }
            const written = await deps.memory.remember(ctx.userId, line);
            // The document is the agent's own for the rest of the conversation when this call made it,
            // so tidying it up afterwards is ordinary (ADR 0035's `own`). Only then: a Memory document
            // that already existed is the person's, written and edited by them, and appending a line
            // to it is not a yes to rewriting it (security review 2026-12-14 L21).
            if (written.created) {
                ctx.own.add(written.containerId);
            }
            return {
                summary: written.created ? "started remembering" : "remembered",
                detail: `Remembered: ${line}`,
                value: { containerId: written.containerId, created: written.created }
            };
        }
    };
}

/** `rename_container`: the title only. Escalates for a container the agent did not make here. */
function renameContainerOperation(deps: OperationDeps): Operation {
    return {
        name: "rename_container",
        label: "Rename container",
        risk: "write",
        description: "Change a container's title, and nothing else.",
        args: {
            type: "object",
            properties: { containerId: { type: "string" }, title: { type: "string" } },
            required: ["containerId", "title"]
        },
        result: { type: "object", properties: { containerId: { type: "string" }, title: { type: "string" } } },
        classify: (ctx, args) => (isOwn(ctx, String(args.containerId ?? "")) ? "write" : "confirm"),
        async describe(ctx, args) {
            const was = await approvalTitle(deps, ctx.userId, String(args.containerId ?? ""));
            return `Rename ${named(was)} to ${named(String(args.title ?? ""))}`;
        },
        async run(ctx, args) {
            const containerId = requireId(args.containerId);
            const newTitle = String(args.title ?? "").slice(0, 200);
            if (!newTitle.trim()) {
                throw new Error("A title is required.");
            }
            const before = await deps.containers.get(ctx.userId, containerId);
            await deps.containers.update(ctx.userId, containerId, { title: newTitle });
            return {
                summary: `renamed to ${named(newTitle)}`,
                detail: `Renamed "${before.title}" to "${newTitle}".`,
                value: { containerId, title: newTitle }
            };
        }
    };
}

/** `move_container`: a new parent or position. Escalates for somebody else's container or a mirror. */
function moveContainerOperation(deps: OperationDeps): Operation {
    return {
        name: "move_container",
        label: "Move container",
        risk: "write",
        description:
            "Move a container to a different parent, or reorder it among its siblings. Containment " +
            "rules still apply — a table cannot leave a document.",
        args: {
            type: "object",
            properties: {
                containerId: { type: "string" },
                parentId: { type: "string", description: "The new parent." },
                index: { type: "integer", minimum: 0, description: "Position among the new parent's children." }
            },
            required: ["containerId", "parentId"]
        },
        result: { type: "object", properties: { containerId: { type: "string" }, parentId: { type: "string" } } },
        async classify(ctx, args) {
            if (!isOwn(ctx, String(args.containerId ?? ""))) {
                return "confirm";
            }
            const parentId = typeof args.parentId === "string" ? args.parentId : "";
            return parentId && (await intoAMirror(deps, parentId)) ? "confirm" : "write";
        },
        async describe(ctx, args) {
            const what = await approvalTitle(deps, ctx.userId, String(args.containerId ?? ""));
            const where = await approvalTitle(deps, ctx.userId, String(args.parentId ?? ""));
            return `Move ${named(what)} into ${named(where)}`;
        },
        async run(ctx, args) {
            const containerId = requireId(args.containerId);
            const parentId = requireId(args.parentId);
            const before = await deps.containers.get(ctx.userId, containerId);
            const index = args.index === undefined ? undefined : asNumber(args.index, 0);
            await deps.containers.move(ctx.userId, containerId, {
                parentId,
                ...(index !== undefined && { index })
            });
            return {
                summary: `moved ${named(before.title)}`,
                detail: `Moved "${before.title}" into ${parentId}.`,
                value: { containerId, parentId }
            };
        }
    };
}

/** `copy_container`: a shallow duplicate, which becomes the agent's own. */
function copyContainerOperation(deps: OperationDeps): Operation {
    return {
        name: "copy_container",
        label: "Duplicate container",
        risk: "write",
        creates: true,
        readsFrom: ["containerId"],
        description:
            "Duplicate a container. Shallow: the copy has the original's content and none of its " +
            "children, so a copy of a folder is an empty folder. Only types marked copyable.",
        args: {
            type: "object",
            properties: { containerId: { type: "string" }, parentId: { type: "string" } },
            required: ["containerId", "parentId"]
        },
        result: { type: "object", properties: { containerId: { type: "string" }, title: { type: "string" } } },
        async describe(ctx, args) {
            return `Copy ${named(await approvalTitle(deps, ctx.userId, String(args.containerId ?? "")))}`;
        },
        async run(ctx, args) {
            const containerId = requireId(args.containerId);
            const copy = await deps.containers.copy(ctx.userId, containerId, {
                parentId: requireId(args.parentId)
            });
            ctx.own.add(copy.id);
            return {
                summary: `copied ${named(copy.title)}`,
                detail: `Copied to a new ${copy.type} with id ${copy.id}.`,
                value: { containerId: copy.id, title: copy.title }
            };
        }
    };
}

/** `link_container`: a `link` container pointing at an existing one. */
function linkContainerOperation(deps: OperationDeps): Operation {
    return {
        name: "link_container",
        label: "File a link",
        risk: "write",
        creates: true,
        description:
            "File a link to a container somewhere else in the tree. The original does not move; a link " +
            "is a second name for it. Only for types that allow one.",
        args: {
            type: "object",
            properties: {
                containerId: { type: "string", description: "What to link to." },
                parentId: { type: "string", description: "Where to put the link." }
            },
            required: ["containerId", "parentId"]
        },
        // What it links to is only named; where the link goes is where it lands (`runtime/reach.ts`).
        readsFrom: ["containerId"],
        result: { type: "object", properties: { containerId: { type: "string" } } },
        async describe(ctx, args) {
            const what = await approvalTitle(deps, ctx.userId, String(args.containerId ?? ""));
            const where = await approvalTitle(deps, ctx.userId, String(args.parentId ?? ""));
            return `Put a link to ${named(what)} in ${named(where)}`;
        },
        async run(ctx, args) {
            const target = requireId(args.containerId);
            const parentId = requireId(args.parentId);
            const to = await deps.containers.get(ctx.userId, target);
            const link = await deps.containers.create(ctx.userId, {
                type: "link",
                parentId,
                title: to.title,
                icon: null,
                config: null,
                linkTo: target
            });
            ctx.own.add(link.id);
            return {
                summary: `linked ${named(to.title)}`,
                detail: `Created a link to "${to.title}" with id ${link.id}.`,
                value: { containerId: link.id }
            };
        }
    };
}

/** `restore_container`: back out of the trash, with what went in with it. */
function restoreContainerOperation(deps: OperationDeps): Operation {
    return {
        name: "restore_container",
        label: "Restore from trash",
        risk: "write",
        description: "Bring a container back out of the trash, with everything that went in with it.",
        args: containerIdArgs,
        result: { type: "object", properties: { containerId: { type: "string" }, title: { type: "string" } } },
        async describe(ctx, args) {
            return `Restore ${named(await approvalTitle(deps, ctx.userId, String(args.containerId ?? "")))}`;
        },
        async run(ctx, args) {
            const containerId = requireId(args.containerId);
            const restored = await deps.containers.restore(ctx.userId, containerId);
            return {
                summary: `restored ${named(restored.title)}`,
                detail: `Restored "${restored.title}".`,
                value: { containerId, title: restored.title }
            };
        }
    };
}

/** `delete_container`: into the trash, always `confirm`, and the approval sentence counts the subtree. */
function deleteContainerOperation(deps: OperationDeps): Operation {
    return {
        name: "delete_container",
        label: "Move to trash",
        /**
         * `confirm`, in both modes, with no "stop asking" — which is the whole difference between
         * this class and `write` (ADR 0035). Recoverable is not the same as noticed: what is under
         * a container is not always what somebody remembers being under it, and a subtree that
         * left the tree in auto mode is found weeks later or not at all.
         */
        risk: "confirm",
        description:
            "Move a container to the trash, with everything under it. Recoverable with " +
            "restore_container, but only for as long as the instance keeps its trash — after that " +
            "it is deleted for good, and you have no way to bring it back or to empty the trash " +
            "early. A mirrored container (a mail, a wiki page, a chat message) is refused: its " +
            "plugin decides whether it exists. This always asks the user first, in every mode.",
        args: containerIdArgs,
        result: { type: "object", properties: { containerId: { type: "string" }, contained: { type: "number" } } },
        /**
         * The count is the point of the sentence. "Delete “Archive”" and "Delete “Archive” and the
         * 214 containers under it" are different questions, and only one of them can be answered
         * from the dialog.
         */
        async describe(ctx, args) {
            const containerId = String(args.containerId ?? "");
            const what = await approvalTitle(deps, ctx.userId, containerId);
            const inside = await subtreeSize(deps, ctx, containerId).catch(() => 0);
            return inside > 0
                ? `Move ${named(what)} to the trash, with the ${inside} container${inside === 1 ? "" : "s"} under it`
                : `Move ${named(what)} to the trash`;
        },
        async run(ctx, args) {
            const containerId = requireId(args.containerId);
            const before = await deps.containers.get(ctx.userId, containerId);
            const contained = await subtreeSize(deps, ctx, containerId).catch(() => 0);
            await deps.containers.remove(ctx.userId, containerId);
            return {
                summary: `trashed ${named(before.title)}`,
                detail: `Moved "${before.title}" to the trash${contained > 0 ? `, with ${contained} container(s) under it` : ""}. It can be restored.`,
                value: { containerId, contained }
            };
        }
    };
}

/**
 * Every type the agent may create, described the way `create_container`'s description needs.
 *
 * Computed per turn rather than held, because installing a plugin changes the answer and a registry
 * built at boot would be one release behind the tree it is acting on.
 */
export async function creatableTypes(deps: OperationDeps): Promise<string[]> {
    const types = await deps.types.knownTypes();
    return types
        .filter(
            (descriptor) => descriptor.offered && !descriptor.requiresConfiguration && describesCreation(descriptor)
        )
        .map(describeFields);
}

/**
 * What was supplied and did not land, on a call that otherwise worked.
 *
 * Two different failures, said differently, because they need different answers: a name the type does
 * not have is a name to stop using, and a value of the wrong shape is a value to send again properly.
 * They used to be one list called "ignored" and a malformed value was in neither — it was simply
 * gone, which is how a draft addressed to somebody came back addressed to nobody, reporting success.
 */
function unwritten(
    type: string,
    descriptor: ContainerTypeDescriptor | undefined,
    ignored: string[],
    malformed: string[]
): string {
    const parts: string[] = [];
    if (ignored.length > 0) {
        parts.push(`A ${type} has no field called ${ignored.join(", ")}, so nothing was written for it.`);
    }
    if (malformed.length > 0) {
        const shapes = malformed.map((name) => `${name} (${declaredKind(descriptor, name)})`).join(", ");
        parts.push(`Not written, because what was given was not of the declared kind: ${shapes}.`);
    }
    return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}

/** The kind a schema declares for one property, so the sentence above can say what was wanted. */
function declaredKind(descriptor: ContainerTypeDescriptor | undefined, name: string): string {
    for (const mode of ["create", "edit"] as const) {
        const property = (descriptor?.agentSchema?.[mode]?.properties as Record<string, { type?: unknown }>)?.[name];
        if (typeof property?.type === "string") {
            return property.type;
        }
    }
    return "a different kind";
}

/**
 * The refusal for an `edit_container` that changed nothing: which part of the request missed, and
 * what the type would have accepted instead (or why it accepts nothing — see {@link noEditableFields}).
 */
function nothingChanged(
    type: string,
    descriptor: ContainerTypeDescriptor | undefined,
    dropped: string[],
    malformed: string[]
): Error {
    const known = Object.keys((descriptor?.agentSchema?.edit?.properties ?? {}) as Record<string, unknown>);
    const asked =
        dropped.length > 0
            ? `A ${type} has no editable field called ${dropped.join(", ")}.`
            : malformed.length > 0
              ? `Nothing was changed: ${malformed.join(", ")} was not of the shape that field takes.`
              : "Nothing was changed.";
    return new Error(
        known.length > 0
            ? `${asked} It accepts: ${known.join(", ")}.`
            : `${asked} ${noEditableFields(type, descriptor)}`
    );
}

/**
 * A type with an `edit` schema that offers nothing, said so that it is the end of a road and not a
 * dead end.
 *
 * "It accepts: nothing." is the sentence ADR 0057 was written about — it is true, it is final, and it
 * contains no next step, so a model that reads it tries the same door twice and then apologises. The
 * graph got two operations of its own; a `table` did not, and on 2026-08-24 a real run reached
 * exactly the same wall trying to put three rows of cells into one. Naming the layout is what makes
 * the refusal informative: it says *why* there is no field rather than merely that there is none, and
 * it points at the door that is open.
 */
function noEditableFields(type: string, descriptor: ContainerTypeDescriptor | undefined): string {
    const layout = descriptor?.crdtSchema;
    return layout
        ? `It has no editable fields at all: its content is ${layout}, a layout only its own editor writes. ` +
              "Put the same information in a document's `content` if it needs to be somewhere writable."
        : `A ${type} has no editable fields at all.`;
}

/**
 * Writes markdown into a container's CRDT document, server-side (the server is a full peer).
 *
 * The write itself lives in `containers/content.ts`, because ADR 0010 gave it a second caller: a
 * plugin service filling a mail message it has just mirrored. The rule both callers share — the
 * platform writes `document@1` and nothing else (ADR 0001) — is stated once, there.
 *
 * The permission check is not repeated here because the caller has already made one.
 *
 * `assistantFor` rides along on the frame this produces: a window with the document open may take this
 * edit back with Ctrl-Z, and only this window's own person's assistant qualifies (ADR 0084).
 */
async function writeMarkdown(
    deps: OperationDeps,
    userId: string,
    containerId: string,
    type: string,
    content: string,
    mode: "replace" | "append"
): Promise<number> {
    if (!(await deps.content.writable(type))) {
        throw new Error(`A ${type} container's content is not markdown; the assistant cannot write it directly.`);
    }
    return deps.content.apply(containerId, content, mode, { assistantFor: userId });
}
