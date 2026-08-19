import type { SearchHit } from "@note/protocol";
import { and, eq, inArray } from "drizzle-orm";
import type { AclService } from "../containers/acl.js";
import type { ContentWriter } from "../containers/content.js";
import type { DocumentProjection } from "../containers/projection.js";
import type { ContainerTypeRegistry } from "../containers/registry.js";
import type { ContainerService } from "../containers/service.js";
import type { CrdtService } from "../crdt/service.js";
import type { Database } from "../db/index.js";
import { containerReferences, containers, searchDocuments } from "../db/schema.js";
import type { SearchService } from "../search/service.js";
import type { LlmToolSpec } from "./provider.js";

/**
 * What the agent can do (Note.md §8.1, PLAN M6.3–4).
 *
 * Two rules govern this file, and neither is negotiable:
 *
 *  1. **The agent acts as the user, never above them.** Every tool takes the requesting user's id and
 *     goes through the same `requirePermission` guard as a REST call — there is no agent principal, no
 *     service account and no "the assistant is trusted" path. A container the user cannot read is a
 *     container the agent cannot read, and asking it to summarise one produces a permission error in
 *     the transcript, which is the correct and visible outcome.
 *  2. **Nothing here sends anything.** §8's hard limit is that the agent may *draft* mail and chat
 *     messages and may never send them, and has no internet access. That is enforced by absence: there
 *     is no send tool, no fetch tool and no HTTP client in this file, and `connect-src` stops the
 *     browser half from inventing one. A future mail plugin adds a *draft* capability, not a send one.
 *
 * The set is fixed rather than plugin-extensible for now. §2.5's capability registry is the door that
 * makes it extensible, and wiring the agent to it is the next step — see PLAN.
 */

export interface ToolContext {
    /** The person the agent is acting as. */
    userId: string;
}

/** What a tool call produces: one line for the collapsed step, and the text the model reads. */
export interface ToolOutcome {
    summary: string;
    detail: string;
}

export interface AgentTool {
    spec: LlmToolSpec;
    run(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolOutcome>;
}

export interface ToolDeps {
    db: Database;
    acl: AclService;
    containers: ContainerService;
    types: ContainerTypeRegistry;
    projection: DocumentProjection;
    crdt: CrdtService;
    search: SearchService;
    content: ContentWriter;
}

/** How much of a container's text one tool call may return. Beyond this the model is reading noise. */
const maxTextChars = 20_000;

/** How many rows a single `list_children` walk may produce, however deep it was asked to go. */
const maxTreeNodes = 300;

export async function buildTools(deps: ToolDeps): Promise<AgentTool[]> {
    const creatable = (await deps.types.knownTypes()).filter(
        (descriptor) => descriptor.offered && !descriptor.requiresConfiguration
    );

    return [
        {
            spec: {
                name: "search_containers",
                description:
                    "Full-text search across everything the user can read. Returns matching containers with " +
                    "their id, type, title and a snippet. This is the only way to find something whose id you " +
                    "do not already know; there is no web search.",
                parameters: {
                    type: "object",
                    properties: {
                        q: { type: "string", description: "Words to search for. Quoted phrases and -exclusions work." },
                        type: {
                            type: "array",
                            items: { type: "string" },
                            description: 'Restrict to container types, e.g. ["document"].'
                        },
                        container: {
                            type: "string",
                            description: "Restrict to this container and everything beneath it."
                        },
                        limit: { type: "integer", minimum: 1, maximum: 20 }
                    },
                    required: ["q"]
                }
            },
            async run(ctx, args) {
                const response = await deps.search.search(ctx.userId, {
                    q: String(args.q ?? ""),
                    type: asStringArray(args.type),
                    container: asId(args.container),
                    limit: asNumber(args.limit, 8)
                });
                if (response.hits.length === 0) {
                    return { summary: "no matches", detail: "No container matched." };
                }
                return {
                    summary: `${response.hits.length} match${response.hits.length === 1 ? "" : "es"}`,
                    detail: response.hits.map(describeHit).join("\n")
                };
            }
        },
        {
            spec: {
                name: "list_children",
                description:
                    "List what is directly inside a container. Use it to walk the tree; a directory's whole " +
                    "content is its children. Omit containerId to list the roots — the top level of the " +
                    "tree, which is where a container with no parent lives. Pass depth to walk further " +
                    "down in one call and get the subtree as an indented listing.",
                parameters: {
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
                }
            },
            /**
             * The roots are reachable *without* an id, and they have to be: they have no parent to be
             * listed from, so a tool that always demands a container id makes the top level of the
             * tree the one place the agent cannot go. Asked to create something "on the root level" it
             * tried `""`, then `"root"`, was told both times that an id must be a uuid, and ended by
             * asking the user to paste one.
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
                        detail: lines.join("\n")
                    };
                }

                const lines = await walk(deps, ctx, requireId(given), depth, limit, budget, 0);
                if (lines.length === 0) {
                    return { summary: "empty", detail: "This container has no children." };
                }
                const truncated = budget.left <= 0 ? "\n[…more, not listed]" : "";
                return {
                    summary: `${lines.length} item${lines.length === 1 ? "" : "s"}`,
                    detail: lines.join("\n") + truncated
                };
            }
        },
        {
            spec: {
                name: "read_container",
                description:
                    "Read a container's text. Documents are returned as their markdown source; for other " +
                    "types this is the text projection the platform indexes (extracted PDF text, and so on).",
                parameters: {
                    type: "object",
                    properties: { containerId: { type: "string" } },
                    required: ["containerId"]
                }
            },
            async run(ctx, args) {
                const containerId = requireId(args.containerId);
                const container = await deps.containers.get(ctx.userId, containerId);
                const text = await readText(deps, ctx, containerId, container.type);
                if (!text.trim()) {
                    // A directory has no text of its own and never will: what is *in* it is its
                    // children, so reading one hands back the listing rather than the true but
                    // useless "no text projection" — which read as a dead end and stopped a walk that
                    // had every right to continue.
                    if (container.hasChildren) {
                        const lines = await walk(deps, ctx, containerId, 1, 50, { left: maxTreeNodes }, 0);
                        return {
                            summary: `${container.title || "(untitled)"} — ${lines.length} item${lines.length === 1 ? "" : "s"}`,
                            detail:
                                `"${container.title}" is a ${container.type}; its content is what is inside it:\n` +
                                lines.join("\n")
                        };
                    }
                    return {
                        summary: `${container.title || "(untitled)"} — no text`,
                        detail:
                            `"${container.title}" is a ${container.type} and has no text projection. ` +
                            "Its plugin may not provide one, or it may not have been indexed yet."
                    };
                }
                const clipped = text.length > maxTextChars;
                return {
                    summary: `${container.title || "(untitled)"} — ${text.length} chars`,
                    detail:
                        `# ${container.title} (${container.type})\n\n` +
                        text.slice(0, maxTextChars) +
                        (clipped ? "\n\n[…truncated]" : "")
                };
            }
        },
        {
            spec: {
                name: "container_info",
                description:
                    "Where a container sits and what it is connected to: its type, its path from the root, " +
                    "the containers it embeds, and the containers that embed it.",
                parameters: {
                    type: "object",
                    properties: { containerId: { type: "string" } },
                    required: ["containerId"]
                }
            },
            async run(ctx, args) {
                const containerId = requireId(args.containerId);
                const container = await deps.containers.get(ctx.userId, containerId);
                const path = await ancestry(deps, ctx, containerId);
                const [outgoing, incoming] = await Promise.all([
                    references(deps, ctx, containerId, "source"),
                    references(deps, ctx, containerId, "target")
                ]);
                const lines = [
                    `title: ${container.title || "(untitled)"}`,
                    `type: ${container.type}`,
                    `id: ${container.id}`,
                    `updated: ${container.updatedAt}`,
                    `path: ${path.join(" / ") || "(root)"}`,
                    `embeds: ${outgoing.join(", ") || "none"}`,
                    `embedded by: ${incoming.join(", ") || "none"}`
                ];
                return { summary: container.title || container.type, detail: lines.join("\n") };
            }
        },
        {
            spec: {
                name: "create_container",
                description:
                    "Create a new container for the user. `content` is markdown and is only written for " +
                    "types whose content is markdown (document); for anything else the container is created " +
                    "empty and its own plugin fills it.",
                parameters: {
                    type: "object",
                    properties: {
                        parentId: { type: "string", description: "The container to create it inside." },
                        type: {
                            type: "string",
                            enum: creatable.map((descriptor) => descriptor.type),
                            description: creatable
                                .map((descriptor) => `${descriptor.type}: ${descriptor.label}`)
                                .join("; ")
                        },
                        title: { type: "string" },
                        content: { type: "string", description: "Markdown body, for document containers." }
                    },
                    required: ["parentId", "type", "title"]
                }
            },
            async run(ctx, args) {
                const created = await deps.containers.create(ctx.userId, {
                    type: String(args.type ?? "document"),
                    parentId: requireId(args.parentId),
                    title: String(args.title ?? "Untitled").slice(0, 200),
                    icon: null,
                    config: null,
                    linkTo: null
                });
                const content = typeof args.content === "string" ? args.content : "";
                if (content) {
                    await writeMarkdown(deps, created.id, created.type, content, "replace");
                }
                return {
                    summary: `created “${created.title}”`,
                    detail: `Created ${created.type} "${created.title}" with id ${created.id}.`
                };
            }
        },
        {
            spec: {
                name: "edit_container",
                description:
                    "Rewrite or append to a document's markdown. Read it first — `replace` discards what is " +
                    "there. Only containers whose content is markdown can be edited this way.",
                parameters: {
                    type: "object",
                    properties: {
                        containerId: { type: "string" },
                        content: { type: "string" },
                        mode: { type: "string", enum: ["replace", "append"] }
                    },
                    required: ["containerId", "content"]
                }
            },
            async run(ctx, args) {
                const containerId = requireId(args.containerId);
                // The guard, before anything is read or written. `edit`, not `view`.
                await deps.acl.require(ctx.userId, containerId, "edit");
                const container = await deps.containers.get(ctx.userId, containerId);
                const mode = args.mode === "append" ? "append" : "replace";
                const written = await writeMarkdown(
                    deps,
                    containerId,
                    container.type,
                    String(args.content ?? ""),
                    mode
                );
                return {
                    summary: `${mode === "append" ? "appended to" : "rewrote"} “${container.title}”`,
                    detail: `${mode === "append" ? "Appended to" : "Rewrote"} "${container.title}" (${written} characters).`
                };
            }
        }
    ];
}

/**
 * Writes markdown into a container's CRDT document, server-side (D2: the server is a full peer).
 *
 * The write itself lives in `containers/content.ts`, because ADR 0010 gave it a second caller: a
 * plugin service filling a mail message it has just mirrored. The rule both callers share — the
 * platform writes `document@1` and nothing else (ADR 0001) — is stated once, there.
 *
 * The permission check is not repeated here because the caller has already made one: the agent acts
 * as the user, and `create_container` / `edit_container` went through the guard before reaching this.
 */
async function writeMarkdown(
    deps: ToolDeps,
    containerId: string,
    type: string,
    content: string,
    mode: "replace" | "append"
): Promise<number> {
    if (!(await deps.content.writable(type))) {
        throw new Error(`A ${type} container's content is not markdown; the agent cannot write it directly.`);
    }
    return deps.content.apply(containerId, content, mode);
}

/**
 * A container's subtree as an indented listing.
 *
 * Depth-first and bounded twice — `limit` per level, `budget` across the whole walk — because a tree
 * is the one shape where "list what is in there" can quietly mean forty thousand rows. What it does
 * *not* do is guess: a child whose listing the guard refuses is skipped silently, since the parent
 * listing has already told the model that the child exists and refusing again adds nothing.
 *
 * The permission check is `children`'s, per call, as everywhere else — the walk is exactly a sequence
 * of the listings the user could have asked for one at a time.
 */
async function walk(
    deps: ToolDeps,
    ctx: ToolContext,
    parentId: string,
    depth: number,
    limit: number,
    budget: { left: number },
    indent: number
): Promise<string[]> {
    if (depth <= 0 || budget.left <= 0) {
        return [];
    }
    const page = await deps.containers.children(ctx.userId, parentId, { limit, includeDeleted: false });
    const lines: string[] = [];
    for (const child of page.items) {
        if (budget.left <= 0) {
            break;
        }
        budget.left -= 1;
        lines.push(`${"  ".repeat(indent)}- ${child.title || "(untitled)"} [${child.type}] id=${child.id}`);
        if (depth > 1 && child.hasChildren) {
            try {
                lines.push(...(await walk(deps, ctx, child.id, depth - 1, limit, budget, indent + 1)));
            } catch {
                // Not readable one level down. The row above still names it, which is the honest state.
            }
        }
    }
    return lines;
}

/**
 * A container's text, for the model to read.
 *
 * **The first branch tests the CRDT layout, not the type** (2026-08-19). It tested `type ===
 * "document"` until now, and six container types declare `document@1`: a mirrored mail message, a
 * wiki page, a RocketChat message and both kinds of draft are markdown the platform can read, and
 * every one of them fell through to the index — where `SearchService` had made exactly the same
 * mistake, so the fallback held a title and nothing else.
 *
 * The visible effect was that "summarise this thread" answered from subject lines, that §7.8's
 * "mirrored locally for agent access" produced a list of page names, and that the agent could not
 * read back a draft it had just written. One predicate in each place, and none of it knows that mail
 * exists.
 *
 * The index stays as the second branch, because it is where the text of a `file` lives — extracted
 * PDF text and OCR output belong to the platform's extraction pipeline rather than to any CRDT.
 * Anything whose layout is a plugin's own is still a title until ADR 0036's projection door lands,
 * and `read_container` says so rather than answering with an empty string.
 */
async function readText(deps: ToolDeps, ctx: ToolContext, containerId: string, type: string): Promise<string> {
    if (await deps.projection.isMarkdown(type)) {
        return deps.projection.text(ctx.userId, containerId);
    }
    // Everything else: the platform's own index is the text projection it has (§3.6) — extracted PDF
    // text, OCR output, a title. Read after the ACL guard has already passed in `get`.
    const [row] = await deps.db
        .select({ body: searchDocuments.body })
        .from(searchDocuments)
        .where(eq(searchDocuments.containerId, containerId))
        .limit(1);
    return row?.body ?? "";
}

async function ancestry(deps: ToolDeps, ctx: ToolContext, containerId: string): Promise<string[]> {
    const path: string[] = [];
    let current = await deps.containers.get(ctx.userId, containerId);
    for (let depth = 0; depth < 20 && current.parentId; depth += 1) {
        try {
            current = await deps.containers.get(ctx.userId, current.parentId);
        } catch {
            // The walk stops where the user's access does, which is the honest answer for a path.
            break;
        }
        path.unshift(current.title || "(untitled)");
    }
    return path;
}

/** Embeds in one direction, filtered to what the user may actually see. */
async function references(
    deps: ToolDeps,
    ctx: ToolContext,
    containerId: string,
    side: "source" | "target"
): Promise<string[]> {
    const rows = await deps.db
        .select({
            id: side === "source" ? containerReferences.targetContainerId : containerReferences.sourceContainerId
        })
        .from(containerReferences)
        .where(
            and(
                eq(
                    side === "source" ? containerReferences.sourceContainerId : containerReferences.targetContainerId,
                    containerId
                )
            )
        )
        .limit(50);
    if (rows.length === 0) {
        return [];
    }
    const ids = rows.map((row) => row.id);
    const titles = await deps.db
        .select({ id: containers.id, title: containers.title })
        .from(containers)
        .where(inArray(containers.id, ids));
    const visible = await Promise.all(
        titles.map(async (row) => ((await deps.acl.resolve(ctx.userId, row.id)) ? row : undefined))
    );
    return visible.filter((row) => row !== undefined).map((row) => `${row.title || "(untitled)"} (${row.id})`);
}

function describeHit(hit: SearchHit): string {
    const where = hit.path.map((step) => step.title).join(" / ");
    const snippet = hit.snippet
        .replace(/<\/?mark>/g, "")
        .replace(/\s+/g, " ")
        .trim();
    return `- ${hit.title || "(untitled)"} [${hit.type}] id=${hit.containerId}${where ? ` in ${where}` : ""}\n  ${snippet}`;
}

/**
 * The message matters as much as the check. "A container id is required and must be a UUID" tells a
 * model that its guess was wrong and nothing about what a right one would be, which is how a request
 * to create a document at the top level turned into two rejected guesses and a question back to the
 * user. Saying where ids come from makes the next call the correct one.
 */
function requireId(value: unknown): string {
    const id = asId(value);
    if (!id) {
        throw new Error(
            "A container id is required and must be a UUID. Ids come from search_containers or " +
                "list_children; call list_children with no containerId to list the roots."
        );
    }
    return id;
}

function asId(value: unknown): string | undefined {
    if (typeof value !== "string") {
        return undefined;
    }
    const trimmed = value.trim();
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed) ? trimmed : undefined;
}

function asStringArray(value: unknown): string[] {
    if (Array.isArray(value)) {
        return value.filter((entry): entry is string => typeof entry === "string");
    }
    return typeof value === "string" ? [value] : [];
}

function asNumber(value: unknown, fallback: number): number {
    const parsed = typeof value === "number" ? value : Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}
