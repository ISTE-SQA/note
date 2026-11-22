import {
    asId,
    asNumber,
    asStringArray,
    containerIdArgs,
    describeHit,
    maxTextChars,
    maxTreeNodes,
    requireId,
    walk,
    ancestry,
    references
} from "./helpers.js";
import { shownCreatedAt, shownUpdatedAt, type Container } from "@note/protocol";
import type { Operation, OperationContext, OperationDeps, OperationResult } from "./registry.js";

/**
 * The operations that only look (ADR 0035's `read` class).
 *
 * Every one of them runs without asking, in both modes, and the justification is the same for all
 * four: they go through `requirePermission` as the user, they change nothing anywhere, and they
 * cannot reach outside this deployment. A person who has decided the assistant may read their tree
 * has decided this; asking again per container would be a dialog for every step of a search.
 *
 * That is a claim about *these four* and not about reading in general. `mail.read` looks like a read
 * and marks messages seen on somebody else's server, which is why it is `never` and lives nowhere
 * near this file.
 */
export function readOperations(deps: OperationDeps): Operation[] {
    return [
        searchContainersOperation(deps),
        listChildrenOperation(deps),
        readContainerOperation(deps),
        containerInfoOperation(deps)
    ];
}

/** The arguments of `search_containers`: a query and the filters that narrow it. */
const searchArgs: Record<string, unknown> = {
    type: "object",
    properties: {
        q: {
            type: "string",
            description:
                "Words to search for. Quoted phrases and -exclusions work. May be empty when " +
                "the filters are the whole question — everything changed this week, everything " +
                "of a type inside a folder."
        },
        type: {
            type: "array",
            items: { type: "string" },
            description: 'Restrict to container types, e.g. ["document"].'
        },
        container: { type: "string", description: "Restrict to this container and everything beneath it." },
        from: {
            type: "string",
            description:
                "Only things that last changed at or after this ISO instant. For anything " +
                "mirrored from elsewhere — a chat message, a mail, a wiki page — this is the " +
                "date it changed THERE (sent, edited), not when this instance copied it."
        },
        to: { type: "string", description: "Only things that last changed at or before this ISO instant." },
        createdFrom: {
            type: "string",
            description:
                "Only things made at or after this ISO instant — sent, uploaded, written. " +
                "Same rule: the source's date where there is one."
        },
        createdTo: { type: "string", description: "Only things made at or before this ISO instant." },
        limit: { type: "integer", minimum: 1, maximum: 20 },
        offset: { type: "integer", minimum: 0, maximum: 1000, description: "For the next page." }
    },
    required: []
};

/** The machine-readable half of a `search_containers` answer. */
const searchResult: Record<string, unknown> = {
    type: "object",
    properties: {
        hits: {
            type: "array",
            items: {
                type: "object",
                properties: {
                    containerId: { type: "string" },
                    type: { type: "string" },
                    title: { type: "string" },
                    snippet: { type: "string" },
                    updatedAt: { type: "string" },
                    createdAt: { type: "string" }
                }
            }
        },
        hasMore: { type: "boolean" }
    }
};

/** `search_containers`: the permission-filtered search index, narrowed by type, place and date. */
function searchContainersOperation(deps: OperationDeps): Operation {
    return {
        name: "search_containers",
        label: "Search everything",
        risk: "read",
        description:
            "Full-text search across everything the user can read. Returns matching containers with " +
            "their id, type, title, a snippet and its dates. This is the only way to find something " +
            "whose id you do not already know; there is no web search. The four date bounds are " +
            "about the thing itself — a mail sent in March is found by March, whenever it was " +
            "mirrored here — so a question about a period is answered with them and not by reading " +
            "containers to check.",
        args: searchArgs,
        result: searchResult,
        async run(ctx, args) {
            const response = await deps.search.search(ctx.userId, {
                q: String(args.q ?? ""),
                type: asStringArray(args.type),
                container: asId(args.container),
                from: asIsoDate(args.from),
                to: asIsoDate(args.to),
                createdFrom: asIsoDate(args.createdFrom),
                createdTo: asIsoDate(args.createdTo),
                limit: asNumber(args.limit, 8),
                offset: asNumber(args.offset, 0)
            });
            const value = {
                hits: response.hits.map((hit) => ({
                    containerId: hit.containerId,
                    type: hit.type,
                    title: hit.title,
                    snippet: hit.snippet.replace(/<\/?mark>/g, ""),
                    updatedAt: hit.updatedAt,
                    createdAt: hit.createdAt
                })),
                hasMore: response.hasMore
            };
            if (response.hits.length === 0) {
                return { summary: "no matches", detail: "No container matched.", value };
            }
            return {
                summary: `${response.hits.length} match${response.hits.length === 1 ? "" : "es"}`,
                detail:
                    response.hits.map(describeHit).join("\n") +
                    (response.hasMore ? "\n[…more matches; ask again with a higher offset]" : ""),
                value
            };
        }
    };
}

/** The machine-readable half of a `list_children` answer: the direct children, never the walk. */
const listChildrenResult: Record<string, unknown> = {
    type: "object",
    properties: {
        items: {
            type: "array",
            items: {
                type: "object",
                properties: {
                    id: { type: "string" },
                    type: { type: "string" },
                    title: { type: "string" },
                    hasChildren: { type: "boolean" },
                    updatedAt: { type: "string" },
                    createdAt: { type: "string" }
                }
            }
        }
    }
};

/** What `list_children` tells the model it does: one level, the roots without an id, or a walk. */
const listChildrenDescription =
    "List what is directly inside a container. Use it to walk the tree; a directory's whole " +
    "content is its children. Each row carries when it last changed — for mirrored things " +
    "the date it changed where it came from — so the newest or " +
    "oldest thing in a folder can be picked out without opening any of them. Omit " +
    "containerId to list the roots — the top level of the tree, which is where a container " +
    "with no parent lives. Pass depth to walk further down in one call and get the subtree " +
    "as an indented listing.";

/** The arguments of `list_children`: which container (none for the roots), how deep, how many. */
const listChildrenArgs: Record<string, unknown> = {
    type: "object",
    properties: {
        containerId: {
            type: "string",
            description: "The container to look inside. Omit it for the top level."
        },
        depth: {
            type: "integer",
            minimum: 1,
            maximum: 4,
            description: "How many levels to descend. 1 (the default) is the direct children."
        },
        limit: { type: "integer", minimum: 1, maximum: 100 }
    },
    required: []
};

/** `list_children`: one level, or a bounded walk, of the tree under a container. */
function listChildrenOperation(deps: OperationDeps): Operation {
    return {
        name: "list_children",
        label: "List what is inside",
        risk: "read",
        description: listChildrenDescription,
        args: listChildrenArgs,
        result: listChildrenResult,
        /**
         * The roots are reachable *without* an id, and they have to be: they have no parent to be
         * listed from, so an operation that always demands a container id makes the top level of
         * the tree the one place the agent cannot go. Asked to create something "on the root
         * level" it tried `""`, then `"root"`, was told both times that an id must be a uuid, and
         * ended by asking the user to paste one.
         *
         * An *unusable* id is still an error — `"root"` is a wrong answer, not an absent one, and
         * silently listing the top level for it would teach the model that made-up ids work.
         */
        async run(ctx, args) {
            const given = args.containerId;
            const asksForRoots = given === undefined || given === null || String(given).trim() === "";
            const depth = Math.min(4, Math.max(1, asNumber(args.depth, 1)));
            const limit = Math.min(100, asNumber(args.limit, 50));
            const budget = { left: maxTreeNodes };

            if (asksForRoots) {
                return listRoots(deps, ctx, depth, limit, budget);
            }

            const containerId = requireId(given);
            const page = await deps.containers.children(ctx.userId, containerId, { limit, includeDeleted: false });
            const lines = await walk(deps, ctx, containerId, depth, limit, budget, 0);
            if (lines.length === 0) {
                return { summary: "empty", detail: "This container has no children.", value: { items: [] } };
            }
            const truncated = budget.left <= 0 ? "\n[…more, not listed]" : "";
            return {
                summary: `${lines.length} item${lines.length === 1 ? "" : "s"}`,
                detail: lines.join("\n") + truncated,
                value: {
                    items: page.items.map((child) => ({
                        id: child.id,
                        type: child.type,
                        title: child.title,
                        hasChildren: child.hasChildren,
                        // The dates of the things themselves, which for a folder of mirrored
                        // messages is the only ordering that means anything (ADR 0184).
                        updatedAt: shownUpdatedAt(child),
                        createdAt: shownCreatedAt(child)
                    }))
                }
            };
        }
    };
}

/** The top level of the tree for `list_children` with no id, the user's own root first. */
async function listRoots(
    deps: OperationDeps,
    ctx: OperationContext,
    depth: number,
    limit: number,
    budget: { left: number }
): Promise<OperationResult> {
    const roots = await deps.containers.roots(ctx.userId);
    const lines: string[] = [];
    for (const [index, root] of roots.entries()) {
        const whose = index === 0 ? " — the user's own root" : "";
        lines.push(`- ${root.title || "(untitled)"} [${root.type}] id=${root.id}${whose}`);
        if (depth > 1) {
            lines.push(...(await walk(deps, ctx, root.id, depth - 1, limit, budget, 1)));
        }
    }
    return {
        summary: `${roots.length} root${roots.length === 1 ? "" : "s"}`,
        detail: lines.join("\n"),
        value: {
            items: roots.map((root) => ({
                id: root.id,
                type: root.type,
                title: root.title,
                hasChildren: root.hasChildren,
                updatedAt: shownUpdatedAt(root),
                createdAt: shownCreatedAt(root)
            }))
        }
    };
}

/** What `read_container` tells the model it does: the text, for every type, or a sentence why not. */
const readContainerDescription =
    "Read a container's text. Every container type has one: a document's markdown, a file's " +
    "extracted text, an event's date and place, a mail thread's messages, a table's cells. A " +
    "type whose plugin publishes none says so rather than answering with nothing.";

/** The machine-readable half of a `read_container` answer: the text and which door produced it. */
const readContainerResult: Record<string, unknown> = {
    type: "object",
    properties: {
        containerId: { type: "string" },
        type: { type: "string" },
        title: { type: "string" },
        text: { type: "string" },
        /** Which branch of the projection door answered — `title` means there was none. */
        source: { type: "string" },
        truncated: { type: "boolean" }
    }
};

/** What every `read_container` value starts with: which container answered. */
interface ReadBase {
    containerId: string;
    type: string;
    title: string;
}

/** `read_container`: a container's text projection (ADR 0036), clipped to what a turn can hold. */
function readContainerOperation(deps: OperationDeps): Operation {
    return {
        name: "read_container",
        label: "Read container text",
        risk: "read",
        description: readContainerDescription,
        args: containerIdArgs,
        result: readContainerResult,
        async run(ctx, args) {
            const containerId = requireId(args.containerId);
            const container = await deps.containers.get(ctx.userId, containerId);
            const projection = await deps.text.project(ctx.userId, containerId);
            const base = { containerId, type: container.type, title: container.title };

            if (projection.source === "children") {
                return childrenAnswer(deps, ctx, container, base);
            }

            if (projection.source === "title") {
                // Not a dead end and not an empty container: the type has no text projection, and
                // saying which of the two it is stops a walk being abandoned over a `table`.
                return {
                    summary: `${container.title || "(untitled)"} — no text`,
                    detail:
                        `"${container.title}" is a ${container.type} and no text came back for it. ` +
                        "Its plugin may publish no projection for this type, or it answered with " +
                        "nothing because there is nothing in it, or its service may be down.",
                    value: { ...base, text: "", source: "title", truncated: false }
                };
            }

            if (!projection.text.trim()) {
                /*
                 * **Empty is not the same as unreadable**, and until 2026-08-24 both came back as
                 * the sentence above.
                 *
                 * A projection with a `source` other than `title` is one somebody answered: the
                 * document was read, the plugin's service replied. If what came back is blank,
                 * the container is blank — a draft nobody has written in, a table with no cells,
                 * a page that was just created. Told instead that the *type* publishes no text
                 * and that its service may be down, a model goes looking for the door it has
                 * already opened: in a measured run it read an empty draft, was told this, and
                 * spent three further calls hunting for another way in before giving up and
                 * writing the recipient into the message body.
                 */
                return {
                    summary: `${container.title || "(untitled)"} — empty`,
                    detail: `"${container.title}" is a ${container.type} and there is nothing in it yet.`,
                    value: { ...base, text: "", source: projection.source, truncated: false }
                };
            }

            return textAnswer(deps, container, projection, base);
        }
    };
}

/** `read_container` for a container-of-containers: what is inside it, one level, with the ids on. */
async function childrenAnswer(
    deps: OperationDeps,
    ctx: OperationContext,
    container: Container,
    base: ReadBase
): Promise<OperationResult> {
    // The door answers a container-of-containers with the titles of what is in it,
    // which is right for the index and half of what a *model* needs: it navigates by
    // id, and a listing without them is a set of names it then has to search for. So
    // the walk is repeated here, with the ids on, rather than putting uuids into
    // everybody's search index.
    const lines = await walk(deps, ctx, base.containerId, 1, 50, { left: maxTreeNodes }, 0);
    const detail =
        `"${container.title}" is a ${container.type}; its content is what is inside it:\n` + lines.join("\n");
    return {
        summary: `${container.title || "(untitled)"} — ${lines.length} item${lines.length === 1 ? "" : "s"}`,
        detail,
        value: { ...base, text: detail, source: "children", truncated: false }
    };
}

/** `read_container` for a non-blank projection: the text, clipped to {@link maxTextChars}. */
async function textAnswer(
    deps: OperationDeps,
    container: Container,
    projection: { text: string; source: string; truncated: boolean },
    base: ReadBase
): Promise<OperationResult> {
    const text = projection.text;
    const clipped = text.length > maxTextChars;
    // A markdown body read as text has lost its markup — headings, links and every embed —
    // so it is not something to edit from, and saying so is what stops a model rewriting a
    // page out of it (see `documents.ts`).
    const markdown = projection.source === "document" && (await deps.content.writable(container.type));
    return {
        summary: `${container.title || "(untitled)"} — ${text.length} chars`,
        detail:
            `# ${container.title} (${container.type})\n\n` +
            (markdown
                ? "(Plain text: markup, links and embeds are not shown. To change this document, read its source with read_document and edit it with edit_document.)\n\n"
                : "") +
            text.slice(0, maxTextChars) +
            (clipped || projection.truncated ? "\n\n[…truncated]" : ""),
        value: {
            ...base,
            text: text.slice(0, maxTextChars),
            source: projection.source,
            truncated: clipped || projection.truncated
        }
    };
}

/** The machine-readable half of a `container_info` answer: its dates, its path and its embeds. */
const containerInfoResult: Record<string, unknown> = {
    type: "object",
    properties: {
        containerId: { type: "string" },
        type: { type: "string" },
        title: { type: "string" },
        parentId: { type: ["string", "null"] },
        updatedAt: { type: "string" },
        createdAt: { type: "string" },
        /** Whether these dates are the source's own — set only for a mirrored container. */
        mirrored: { type: "boolean" },
        path: { type: "array", items: { type: "string" } },
        embeds: { type: "array", items: { type: "string" } },
        embeddedBy: { type: "array", items: { type: "string" } }
    }
};

/** `container_info`: what a container is, where it lives and what points at it, without its content. */
function containerInfoOperation(deps: OperationDeps): Operation {
    return {
        name: "container_info",
        label: "Where it sits",
        risk: "read",
        description:
            "Where a container sits and what it is connected to: its type, its dates, its path from " +
            "the root, the containers it embeds, and the containers that embed it.",
        args: containerIdArgs,
        result: containerInfoResult,
        async run(ctx, args) {
            const containerId = requireId(args.containerId);
            const container = await deps.containers.get(ctx.userId, containerId);
            const path = await ancestry(deps, ctx, containerId);
            const [outgoing, incoming] = await Promise.all([
                references(deps, ctx, containerId, "source"),
                references(deps, ctx, containerId, "target")
            ]);
            // The dates a person would be shown: the source's own where this container stands for
            // something in another system, ours otherwise. When it reached *us* is said out loud
            // only in that case, because it is a fact about a mirror rather than about the thing,
            // and for everything else it would be the same two dates twice (ADR 0184).
            const mirrored = container.sourceCreatedAt !== null || container.sourceUpdatedAt !== null;
            return {
                summary: container.title || container.type,
                detail: infoLines(container, { mirrored, path, embeds: outgoing, embeddedBy: incoming }).join("\n"),
                value: {
                    containerId,
                    type: container.type,
                    title: container.title,
                    parentId: container.parentId,
                    updatedAt: shownUpdatedAt(container),
                    createdAt: shownCreatedAt(container),
                    mirrored,
                    path,
                    embeds: outgoing,
                    embeddedBy: incoming
                }
            };
        }
    };
}

/** `container_info`'s answer as the model reads it: one `key: value` line per fact. */
function infoLines(
    container: Container,
    facts: { mirrored: boolean; path: string[]; embeds: string[]; embeddedBy: string[] }
): string[] {
    return [
        `title: ${container.title || "(untitled)"}`,
        `type: ${container.type}`,
        `id: ${container.id}`,
        `created: ${shownCreatedAt(container)}`,
        `updated: ${shownUpdatedAt(container)}`,
        ...(facts.mirrored
            ? [
                  "those two are the source's own dates — written, sent or edited where this " + "came from",
                  `copied here: ${container.updatedAt}`
              ]
            : []),
        `path: ${facts.path.join(" / ") || "(root)"}`,
        `embeds: ${facts.embeds.join(", ") || "none"}`,
        `embedded by: ${facts.embeddedBy.join(", ") || "none"}`
    ];
}

/** An ISO instant, or nothing. A malformed date is dropped rather than failing the whole search. */
function asIsoDate(value: unknown): string | undefined {
    if (typeof value !== "string" || !value.trim()) {
        return undefined;
    }
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}
