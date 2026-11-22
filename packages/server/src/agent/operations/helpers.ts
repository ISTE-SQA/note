import { shownUpdatedAt, type Container, type SearchHit } from "@note/protocol";
import { and, eq, inArray } from "drizzle-orm";
import { containerReferences, containers } from "../../db/schema.js";
import type { OperationContext, OperationDeps } from "./registry.js";

/** How much of a container's text one call may return. Beyond this the model is reading noise. */
export const maxTextChars = 20_000;

/** How many rows a single tree walk may produce, however deep it was asked to go. */
export const maxTreeNodes = 300;

/** The argument schema of an operation that takes one container and nothing else. Read, never mutated. */
export const containerIdArgs: Record<string, unknown> = {
    type: "object",
    properties: { containerId: { type: "string" } },
    required: ["containerId"]
};

/**
 * When a row last changed, on the row itself.
 *
 * **"The most recent one" was unanswerable from a listing**, and that is what the omission cost. A
 * listing gave a title, a type and an id, so a model asked for the newest mail in a folder had no
 * way to order seven of them except to open each one — and `read_container` does not say when either,
 * so it then asked `container_info` about each as well. Measured on 2026-08-24: fourteen calls to
 * decide which of seven rows was newest, and the turn ended before it wrote anything.
 *
 * `search_containers` has carried `updatedAt` per hit all along, which is why the same question is
 * cheap when it happens to be phrased as a search. This is the same fact, on the other door.
 *
 * To the minute, and with no punctuation to spare: it sorts lexically, it is unambiguous, and at 17
 * characters × 300 rows it is worth what it costs. Seconds would answer a question nobody asks.
 */
function stamp(updatedAt: string): string {
    return `${updatedAt.slice(0, 16)}Z`;
}

/**
 * When a container last changed, **where it is really from** (ADR 0184).
 *
 * A mirrored container's own row was written when a sync pass happened to run, which is the same
 * minute for every message of an import and orders nothing. The source's date is the one a listing
 * has to show, or "the most recent one in this folder" is answered with whichever message the mirror
 * wrote last.
 */
function shown(container: Container): string {
    return shownUpdatedAt(container);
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
export async function walk(
    deps: OperationDeps,
    ctx: OperationContext,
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
        lines.push(
            `${"  ".repeat(indent)}- ${child.title || "(untitled)"} [${child.type}] id=${child.id} ${stamp(shown(child))}`
        );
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

/** The container, read once the `edit` guard has passed for it — the check comes before any read. */
export async function containerToEdit(
    deps: OperationDeps,
    ctx: OperationContext,
    containerId: string
): Promise<Container> {
    await deps.acl.require(ctx.userId, containerId, "edit");
    return deps.containers.get(ctx.userId, containerId);
}

/** How many containers a soft delete would take with it. What the approval dialog counts. */
export async function subtreeSize(deps: OperationDeps, ctx: OperationContext, containerId: string): Promise<number> {
    const budget = { left: maxTreeNodes };
    const lines = await walk(deps, ctx, containerId, 4, 100, budget, 0);
    return lines.length;
}

/** The titles from the root down to a container's parent, as far as the user can see. */
export async function ancestry(deps: OperationDeps, ctx: OperationContext, containerId: string): Promise<string[]> {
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
export async function references(
    deps: OperationDeps,
    ctx: OperationContext,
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

/** One search hit as a line the model reads: title, type, id, where it lives, and the snippet. */
export function describeHit(hit: SearchHit): string {
    const where = hit.path.map((step) => step.title).join(" / ");
    const snippet = hit.snippet
        .replace(/<\/?mark>/g, "")
        .replace(/\s+/g, " ")
        .trim();
    return `- ${hit.title || "(untitled)"} [${hit.type}] id=${hit.containerId}${where ? ` in ${where}` : ""}\n  ${snippet}`;
}

/**
 * A container's title for the approval sentence, read **as the person** who approves it: a container
 * they may not see — or that does not exist — is named by nothing, never by its real title.
 */
export async function approvalTitle(deps: OperationDeps, userId: string, containerId: string): Promise<string> {
    // cosmetic: an unnamed container in the approval sentence; `run` meets and reports the real failure
    const container = await deps.containers.get(userId, containerId).catch(() => undefined);
    return container?.title ?? "";
}

/** A title, for a sentence. Quoted the way the approval dialog and the transcript both want it. */
export function named(title: string): string {
    return `“${title || "(untitled)"}”`;
}

/**
 * The message matters as much as the check. "A container id is required and must be a UUID" tells a
 * model that its guess was wrong and nothing about what a right one would be, which is how a request
 * to create a document at the top level turned into two rejected guesses and a question back to the
 * user. Saying where ids come from makes the next call the correct one.
 */
export function requireId(value: unknown): string {
    const id = asId(value);
    if (!id) {
        throw new Error(
            "A container id is required and must be a UUID. Ids come from search_containers or " +
                "list_children; call list_children with no containerId to list the roots."
        );
    }
    return id;
}

/** A UUID, trimmed, or nothing. */
export function asId(value: unknown): string | undefined {
    if (typeof value !== "string") {
        return undefined;
    }
    const trimmed = value.trim();
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed) ? trimmed : undefined;
}

/** The strings of an array, or a lone string as a list of one. */
export function asStringArray(value: unknown): string[] {
    if (Array.isArray(value)) {
        return value.filter((entry): entry is string => typeof entry === "string");
    }
    return typeof value === "string" ? [value] : [];
}

/** A positive number, floored, or the fallback. */
export function asNumber(value: unknown, fallback: number): number {
    const parsed = typeof value === "number" ? value : Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/** A plain object, or an empty one for anything else. */
export function asRecord(value: unknown): Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
}
