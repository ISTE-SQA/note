import { api } from "@/state/auth";
import { logger } from "@/lib/logger";
import { asOneGesture, record, type Reversible } from "@/state/undo";
import { reportFailure } from "@/state/failure-toast";
import { cache, childrenOf, containersById, expanded, forget } from "@/state/containers/cache";
import { place } from "@/state/containers/sync";
import { wouldCreateCycle } from "@note/container-model";
import type { Container, LabelColor } from "@note/protocol";
import { toast } from "vue-sonner";

/**
 * The structural writes — create, copy, link, rename, appearance, move, delete, restore — and the undo
 * entry each of them records (`state/undo.ts`).
 *
 * A module of its own because the two halves are one concern: every entry below the writes reverses a
 * gesture by calling the same write again, with what that write read before it changed anything.
 */

/**
 * Creation is server-confirmed rather than optimistic: the id, the sort key and the resolved icon all
 * come from the server. Returns the new container so the caller can start an inline rename on it.
 */
export async function create(parentId: string, type: string, title: string): Promise<Container | undefined> {
    try {
        const created = await api.createContainer({ parentId, type, title });
        expanded.add(parentId);
        // Not awaited: the row is cached and linked before `place` first waits, which is all opening
        // it needs. What it may wait for is a listing of a level never loaded — the folder a phone's
        // held-row menu created into — and that is a second round trip the new tab has no use for.
        place(created).catch((error: unknown) =>
            logger.warn("could not list the level a container was made in", error)
        );
        record(wasCreated(created, () => create(parentId, type, title)));
        return created;
    } catch (error) {
        reportFailure("Could not create that container", error);
        return undefined;
    }
}

/**
 * Creates a container that had to be **configured** first — a mail account, a chat server (ADR 0010).
 * Credentials among the answers are split out and encrypted by the server.
 */
export async function createConfigured(
    parentId: string,
    type: string,
    title: string,
    config: Record<string, unknown>
): Promise<Container | undefined> {
    try {
        const created = await api.createContainer({ parentId, type, title, config });
        expanded.add(parentId);
        await place(created);
        return created;
    } catch (error) {
        reportFailure("Could not create that container", error);
        return undefined;
    }
}

/** Rewrites a configured container's answers — the same split happens on the way in. */
export async function reconfigure(
    id: string,
    title: string,
    config: Record<string, unknown>
): Promise<Container | undefined> {
    try {
        const updated = await api.updateContainer(id, { title, config });
        cache(updated);
        return updated;
    } catch (error) {
        reportFailure("Could not save that configuration", error);
        return undefined;
    }
}

/**
 * Duplicates a container into another one — what pasting something that was copied does. Shallow: see
 * the server's `ContainerService.copy`.
 */
export async function copy(id: string, parentId: string, index?: number): Promise<Container | undefined> {
    try {
        const created = await api.copyContainer(id, index === undefined ? { parentId } : { parentId, index });
        expanded.add(parentId);
        await place(created);
        record(wasCreated(created, () => copy(id, parentId, index)));
        return created;
    } catch (error) {
        reportFailure("Could not copy that container", error);
        return undefined;
    }
}

/**
 * Puts a **link** to a container somewhere else in the tree (§2.3). Created and then moved, in two
 * calls, because creation appends and a link dropped between two rows belongs where it was dropped.
 */
export async function link(targetId: string, parentId: string, index?: number): Promise<Container | undefined> {
    try {
        let created = await api.createContainer({ parentId, type: "link", title: "", linkTo: targetId });
        if (index !== undefined) {
            created = await api.moveContainer(created.id, { parentId, index });
        }
        expanded.add(parentId);
        await place(created);
        record(wasCreated(created, () => link(targetId, parentId, index)));
        return created;
    } catch (error) {
        reportFailure("Could not link that container", error);
        return undefined;
    }
}

/** Icon and colour, optimistically, for the same reason a rename is. */
export async function setAppearance(
    id: string,
    patch: { icon?: string | null; color?: LabelColor | null }
): Promise<boolean> {
    const existing = containersById.get(id);
    if (!existing || Object.keys(patch).length === 0) {
        return false;
    }
    const before = {
        ...("icon" in patch && { icon: existing.icon }),
        ...("color" in patch && { color: existing.color })
    };
    containersById.set(id, { ...existing, ...patch });
    try {
        cache(await api.updateContainer(id, patch));
        record(wasAppearance(id, existing.title, before, patch));
        return true;
    } catch (error) {
        containersById.set(id, existing);
        reportFailure("Could not change that appearance", error);
        return false;
    }
}

/** Renaming is optimistic: it cannot fail structurally, and the row must not lag the keystroke. */
export async function rename(id: string, title: string): Promise<boolean> {
    const existing = containersById.get(id);
    if (!existing || existing.title === title) {
        return false;
    }
    containersById.set(id, { ...existing, title });
    try {
        cache(await api.updateContainer(id, { title }));
        record(wasRenamed(id, existing.title, title));
        return true;
    } catch (error) {
        containersById.set(id, existing);
        reportFailure("Could not rename that container", error);
        return false;
    }
}

/**
 * Moving is server-confirmed: the sort key is computed there, and the cycle check is authoritative
 * there. The local {@link wouldCreateCycle} check only exists so an impossible drop is never offered.
 */
export async function move(id: string, parentId: string, index?: number): Promise<boolean> {
    const container = containersById.get(id);
    if (!container) {
        return false;
    }
    if (wouldCreateCycle(id, parentId, containersById)) {
        toast.error("A container cannot be moved into itself");
        return false;
    }
    const previousParentId = container.parentId;
    const previousIndex = previousParentId === null ? undefined : indexIn(previousParentId, id);
    try {
        const moved = await api.moveContainer(id, index === undefined ? { parentId } : { parentId, index });
        expanded.add(parentId);
        await place(moved, previousParentId);
        if (previousParentId !== null && previousParentId !== parentId) {
            record(wasMoved(moved, previousParentId, previousIndex, indexIn(parentId, id)));
        }
        return true;
    } catch (error) {
        reportFailure("Could not move that container", error);
        return false;
    }
}

/**
 * Deletes a container on the server, drops it from the cache and records an undo step. A failure is
 * reported to the user and answered with `false` rather than thrown.
 */
export async function remove(id: string): Promise<boolean> {
    const existing = containersById.get(id);
    try {
        await api.deleteContainer(id);
        forget(id);
        if (existing) {
            record(wasDeleted(existing));
        }
        return true;
    } catch (error) {
        reportFailure("Could not delete that container", error);
        return false;
    }
}

/**
 * Brings a deleted container back, puts it into the tree and records an undo step. Like {@link remove},
 * answers `false` after reporting a failure instead of throwing.
 */
async function restore(id: string): Promise<boolean> {
    try {
        const restored = await api.restoreContainer(id);
        await place(restored);
        record(wasRestored(restored));
        return true;
    } catch (error) {
        reportFailure("Could not restore that container", error);
        return false;
    }
}

/**
 * Containers something other than {@link create} made for one gesture — a drop of files from the
 * desktop, which goes through plugins and capabilities that never touch the undo stack — recorded as
 * one step, and offered back in a toast.
 *
 * Taken back to the **trash**, like any create ({@link wasCreated} says why), and brought back from
 * it rather than made again: a redo of an upload that re-read the desktop would need the files, and
 * the drop is over. Only the top of what was made is named — a dropped folder goes to the trash with
 * everything inside it.
 */
export async function recordAdded(label: string, rows: readonly { id: string; title: string }[]): Promise<void> {
    await asOneGesture(
        label,
        async () => {
            for (const row of rows) {
                record(wasAdded(row));
            }
        },
        { offer: true }
    );
}

// --- taking a gesture back ---------------------------------------------------------------------------

/*
 * **The inverse of a gesture is a call this window may already make, with data it already had.**
 *
 * Every entry below closes over what the helper above it read before it changed anything — the
 * previous parent and position, the previous title, the previous icon — and reverses it by calling
 * the same helper again. Nothing is recorded anywhere but in this tab's memory (`state/undo.ts`), and
 * the server is never told that undo exists.
 *
 * `changed()` is asked of **this window's own replica**, which the sync socket keeps current: if a
 * colleague moved the row in the meantime, the row here already says so, and the entry steps aside
 * with a sentence rather than overwriting their change with an old one.
 */

/** The two answers a structural entry gives about whether its next step still makes sense. */
function present(id: string): string | undefined {
    return containersById.has(id) ? undefined : "It is no longer in the tree";
}

function gone(id: string): string | undefined {
    return containersById.has(id) ? "It is back in the tree already" : undefined;
}

/** A title that can be put in a sentence. */
function named(row: { title: string }): string {
    return row.title.trim() === "" ? "Untitled" : row.title;
}

/** Where a container sits among the siblings this window has listed, or `undefined` if it has not. */
function indexIn(parentId: string, id: string): number | undefined {
    const index = childrenOf(parentId).findIndex((child) => child.id === id);
    return index < 0 ? undefined : index;
}

/**
 * A helper answering `false` reported its own failure and changed nothing, so the step did not
 * happen — and a step that did not happen must not be offered back the other way round.
 */
async function must(attempt: Promise<boolean>): Promise<void> {
    if (!(await attempt)) {
        throw new Error("the platform refused");
    }
}

function wasDeleted(row: Container): Reversible {
    return {
        label: `Deleted “${named(row)}”`,
        subject: row.id,
        changed: (action) => (action === "undo" ? gone(row.id) : present(row.id)),
        undo: () => must(restore(row.id)),
        redo: () => must(remove(row.id))
    };
}

/** The undo entry for a row that came into the tree: undoing sends it to the trash, redoing brings it back. */
function trashedOnUndo(label: string, row: { id: string }): Reversible {
    return {
        label,
        subject: row.id,
        changed: (action) => (action === "undo" ? present(row.id) : gone(row.id)),
        undo: () => must(remove(row.id)),
        redo: () => must(restore(row.id))
    };
}

function wasAdded(row: { id: string; title: string }): Reversible {
    return trashedOnUndo(`Added “${named(row)}”`, row);
}

function wasRestored(row: Container): Reversible {
    return trashedOnUndo(`Restored “${named(row)}”`, row);
}

/**
 * **Undoing a create sends it to the trash; it does not purge it.**
 *
 * The tidier answer would be to leave nothing behind — nobody meant to keep a folder they took back
 * a second later, and a trash entry for it is the small version of the complaint ADR 0011 exists to
 * answer. It is still the wrong answer here, because this window cannot know that the container is
 * empty: content lives in a CRDT it may never have opened, and "I typed a paragraph into it and then
 * pressed Ctrl-Z in the sidebar" must not be how somebody loses it. A week in the trash is
 * recoverable and a purge is not, and ADR 0011 is about what the *platform* made, where it knows.
 */
function wasCreated(row: Container, again: () => Promise<Container | undefined>): Reversible {
    // The id changes on a redo, because nothing can make a container under an id it used to have.
    // That is safe here and nowhere else: this container was made a moment ago and taken back, so
    // nothing had the chance to point at it.
    let current = row.id;
    return {
        label: `Created “${named(row)}”`,
        get subject() {
            return current;
        },
        changed: (action) => (action === "undo" ? present(current) : gone(current)),
        undo: () => must(remove(current)),
        async redo() {
            const made = await again();
            if (!made) {
                throw new Error("the platform refused");
            }
            current = made.id;
        }
    };
}

function wasRenamed(id: string, before: string, after: string): Reversible {
    return {
        label: `Renamed “${after}”`,
        subject: id,
        changed: (action) =>
            containersById.get(id)?.title === (action === "undo" ? after : before)
                ? undefined
                : "It has been renamed since",
        undo: () => must(rename(id, before)),
        redo: () => must(rename(id, after))
    };
}

type Appearance = { icon?: string | null; color?: LabelColor | null };

function wasAppearance(id: string, title: string, before: Appearance, after: Appearance): Reversible {
    const looksLike = (wanted: Appearance): boolean => {
        const row = containersById.get(id);
        return (
            row !== undefined &&
            (!("icon" in wanted) || row.icon === wanted.icon) &&
            (!("color" in wanted) || row.color === wanted.color)
        );
    };
    return {
        label: `Changed the appearance of “${named({ title })}”`,
        subject: id,
        changed: (action) =>
            looksLike(action === "undo" ? after : before) ? undefined : "Its appearance has been changed since",
        undo: () => must(setAppearance(id, before)),
        redo: () => must(setAppearance(id, after))
    };
}

function wasMoved(row: Container, from: string, fromIndex: number | undefined, toIndex?: number): Reversible {
    const to = row.parentId;
    return {
        label: `Moved “${named(row)}”`,
        subject: row.id,
        changed: (action) =>
            containersById.get(row.id)?.parentId === (action === "undo" ? to : from)
                ? undefined
                : "It has been moved since",
        undo: () => must(move(row.id, from, fromIndex)),
        redo: () => must(to === null ? Promise.resolve(false) : move(row.id, to, toIndex))
    };
}
