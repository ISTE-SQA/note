import { appendAfter, between } from "@note/container-model";
import {
    emptyLayout,
    validateLayout,
    type Layout,
    type ViewGroup,
    type ViewGroupCreateRequest,
    type ViewGroupUpdateRequest
} from "@note/protocol";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { Database } from "../db/index.js";
import { viewGroups, type ViewGroupRow } from "../db/schema.js";
import { badRequest, internal, notFound } from "../http/errors.js";

/**
 * View groups (Note.md §6.1) and the pane layout inside each (§6.3), stored per user.
 *
 * There is no ACL here and that is not an omission: a view group belongs to exactly one account and
 * is never shared, so "whose is it" is the whole of the access question and `user_id` answers it in
 * the `where` clause of every statement below. What a *layout* names — containers — is checked when
 * the container is opened, by the one guard that checks everything else; a tab is a bookmark, and a
 * bookmark to something you may not read renders as the same placeholder an embed does.
 *
 * The one thing worth being careful about is that a layout arrives from a browser as `jsonb`. It is
 * validated as a tree ({@link validateLayout}) before it is stored, so a client bug cannot persist a
 * cycle that the next load would then have to survive.
 */
export class ViewGroupService {
    constructor(private readonly db: Database) {}

    async list(userId: string): Promise<ViewGroup[]> {
        const rows = await this.db
            .select()
            .from(viewGroups)
            .where(eq(viewGroups.userId, userId))
            .orderBy(asc(viewGroups.sortKey), asc(viewGroups.id));
        return rows.map(toDto);
    }

    async get(userId: string, id: string): Promise<ViewGroup> {
        return toDto(await this.row(userId, id));
    }

    async create(userId: string, request: ViewGroupCreateRequest): Promise<ViewGroup> {
        const layout = request.layout ?? emptyLayout();
        this.check(layout);

        const [row] = await this.db
            .insert(viewGroups)
            .values({
                id: uuidv7(),
                userId,
                name: request.name?.trim() || "Workspace",
                icon: request.icon ?? null,
                pinned: request.pinned ?? false,
                folder: request.folder ?? null,
                open: true,
                sortKey: await this.keyAfter(userId, request.afterId),
                layout,
                lastActiveAt: new Date()
            })
            .returning();
        if (!row) {
            throw internal("Could not create the workspace");
        }
        return toDto(row);
    }

    async update(userId: string, id: string, patch: ViewGroupUpdateRequest): Promise<ViewGroup> {
        // Read first so a patch for somebody else's group is a 404 before anything is written.
        await this.row(userId, id);
        if (patch.layout) {
            this.check(patch.layout);
        }

        const values: Partial<ViewGroupRow> = { updatedAt: new Date() };
        if (patch.name !== undefined) {
            values.name = patch.name.trim();
        }
        if (patch.color !== undefined) {
            values.color = patch.color;
        }
        if (patch.icon !== undefined) {
            values.icon = patch.icon;
        }
        if (patch.pinned !== undefined) {
            values.pinned = patch.pinned;
        }
        if (patch.open !== undefined) {
            values.open = patch.open;
        }
        if (patch.folder !== undefined) {
            // Empty is not a folder name: a rename that clears the box files the group under nothing
            // rather than under "".
            values.folder = patch.folder?.trim() || null;
        }
        if (patch.layout !== undefined) {
            values.layout = patch.layout;
        }
        if (patch.active) {
            values.lastActiveAt = new Date();
        }

        return this.writeOwn(userId, id, values);
    }

    /**
     * Deletes it outright. Closing a group is `open: false` through {@link update} — the rail's
     * "close" — and the difference matters for a pinned group, which is a saved layout the user
     * expects to find again.
     */
    async remove(userId: string, id: string): Promise<void> {
        const deleted = await this.db
            .delete(viewGroups)
            .where(and(eq(viewGroups.id, id), eq(viewGroups.userId, userId)))
            .returning({ id: viewGroups.id });
        if (deleted.length === 0) {
            throw notFound("No such workspace");
        }
    }

    /** Drag in the rail: places `id` directly after `afterId`, or first when that is null. */
    async reorder(userId: string, id: string, afterId: string | null): Promise<ViewGroup> {
        if (afterId === id) {
            throw badRequest("A workspace cannot be placed after itself");
        }
        await this.row(userId, id);

        let sortKey: string;
        if (afterId === null) {
            const [first] = await this.db
                .select({ sortKey: viewGroups.sortKey })
                .from(viewGroups)
                .where(and(eq(viewGroups.userId, userId), sql`${viewGroups.id} <> ${id}`))
                .orderBy(asc(viewGroups.sortKey))
                .limit(1);
            sortKey = between(null, first?.sortKey ?? null);
        } else {
            const previous = await this.row(userId, afterId);
            const [next] = await this.db
                .select({ sortKey: viewGroups.sortKey })
                .from(viewGroups)
                .where(
                    and(
                        eq(viewGroups.userId, userId),
                        gt(viewGroups.sortKey, previous.sortKey),
                        sql`${viewGroups.id} <> ${id}`
                    )
                )
                .orderBy(asc(viewGroups.sortKey))
                .limit(1);
            sortKey = between(previous.sortKey, next?.sortKey ?? null);
        }

        return this.writeOwn(userId, id, { sortKey, updatedAt: new Date() });
    }

    /** Writes `values` to the caller's own group `id` and answers it; `notFound` when there is none. */
    private async writeOwn(userId: string, id: string, values: Partial<ViewGroupRow>): Promise<ViewGroup> {
        const [row] = await this.db
            .update(viewGroups)
            .set(values)
            .where(and(eq(viewGroups.id, id), eq(viewGroups.userId, userId)))
            .returning();
        if (!row) {
            throw notFound("No such workspace");
        }
        return toDto(row);
    }

    private check(layout: Layout): void {
        const problem = validateLayout(layout);
        if (problem) {
            // The client validates with the same function before it sends, so reaching this is a bug
            // in the layout engine rather than a user error — which is why the reason is passed on
            // verbatim instead of being flattened into "invalid layout".
            throw badRequest(`That layout is not a tree: ${problem}`);
        }
    }

    private async keyAfter(userId: string, afterId: string | undefined): Promise<string> {
        if (!afterId) {
            const [last] = await this.db
                .select({ sortKey: viewGroups.sortKey })
                .from(viewGroups)
                .where(eq(viewGroups.userId, userId))
                .orderBy(sql`${viewGroups.sortKey} desc`)
                .limit(1);
            return appendAfter(last?.sortKey ?? null);
        }
        const previous = await this.row(userId, afterId);
        const [next] = await this.db
            .select({ sortKey: viewGroups.sortKey })
            .from(viewGroups)
            .where(and(eq(viewGroups.userId, userId), gt(viewGroups.sortKey, previous.sortKey)))
            .orderBy(asc(viewGroups.sortKey))
            .limit(1);
        return between(previous.sortKey, next?.sortKey ?? null);
    }

    private async row(userId: string, id: string): Promise<ViewGroupRow> {
        const [row] = await this.db
            .select()
            .from(viewGroups)
            .where(and(eq(viewGroups.id, id), eq(viewGroups.userId, userId)))
            .limit(1);
        if (!row) {
            // Somebody else's group is "no such group", never "not yours": the second answer tells a
            // stranger that an id they guessed exists.
            throw notFound("No such workspace");
        }
        return row;
    }
}

function toDto(row: ViewGroupRow): ViewGroup {
    return {
        id: row.id,
        name: row.name,
        icon: row.icon,
        color: (row.color as ViewGroup["color"]) ?? null,
        pinned: row.pinned,
        open: row.open,
        sortKey: row.sortKey,
        folder: row.folder,
        layout: row.layout as Layout,
        lastActiveAt: row.lastActiveAt.toISOString(),
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString()
    };
}
