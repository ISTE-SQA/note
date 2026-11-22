/**
 * The drop targets of one sidebar row (Note.md §6.2): what a drag held over the row, or over the line an
 * open level shows instead of children, would do — move, link, pin as a favourite, upload files — and
 * doing it on the drop.
 *
 * A module of its own because it is the one half of `ContainerRow` that is a rule rather than a
 * drawing: which position a pointer means, what may land there, and in what order a selection lands.
 * The row hands in what the rules read of it ({@link DropRow}) and binds the handlers this returns.
 */
import { addFavouriteAt, favourites } from "@/state/favourites";
import { childrenOf, containersById } from "@/state/containers";
import { activeDrag, cancelSpring, dragPayload, dropIndicator, endDrag, leftElement, springLoaded } from "@/state/drag";
import { place, placeInside } from "@/state/placement";
import { asOneGesture } from "@/state/undo";
import type { Container } from "@note/protocol";
import { computed, type ComputedRef, type Ref } from "vue";
import type { DropPosition } from "./state";
import { addDropped, carriesExternalFiles, fileDropTarget, fileTargetFor, readDrop } from "./uploads";
import { clearMarks } from "./selection";

/** What the drop targets read of the row they belong to — all of it the row's own state. */
interface DropRow {
    /** The row's props: the container it stands for, and whether it is held at the top of the sidebar. */
    readonly props: { readonly container: Container; readonly pinned?: boolean | undefined };
    /** The id the tree is about: a link's target, and otherwise the row's own container. */
    readonly treeId: ComputedRef<string>;
    /** What a link row points at; null on any other row. */
    readonly linkTo: ComputedRef<Container["linkTo"]>;
    /** Whether the row is a top-level entry of the favourites list, whose order is a person's own. */
    readonly isFavouriteRoot: ComputedRef<boolean>;
    /** Whether the row has a level to open. */
    readonly expandable: ComputedRef<boolean>;
    /** Whether that level is open. */
    readonly isOpen: ComputedRef<boolean>;
    /** The row's key in the expansion set, which also names its spring-loading timer. */
    readonly openKey: ComputedRef<string>;
    /** Opens or closes the row's level. */
    readonly toggle: () => void;
    /** Where a drop on the row itself would land. The row draws it, and clears it when its own drag ends. */
    readonly dropPosition: Ref<DropPosition | undefined>;
}

/** {@link DropRow}, with the indicator for the line under an open level, which the drop targets own. */
interface DropTarget extends DropRow {
    readonly droppingInChildren: Ref<boolean>;
}

/** The drop targets' indicators and handlers, for the row's template to bind. */
interface RowDrop {
    /** Files dragged in from the desktop would land in this row's container. */
    readonly droppingFiles: ComputedRef<boolean>;
    /** A drop on the line under this open level would go into this row's container. */
    readonly droppingInChildren: Ref<boolean>;
    /** `dragenter` and `dragover` on the row. */
    readonly onDragOver: (event: DragEvent) => void;
    /** `dragleave` on the row. */
    readonly onDragLeave: (event: DragEvent) => void;
    /** `drop` on the row. */
    readonly onDrop: (event: DragEvent) => Promise<void>;
    /** `dragenter` and `dragover` on the placeholder line. */
    readonly onChildrenDragOver: (event: DragEvent) => void;
    /** `dragleave` on the placeholder line. */
    readonly onChildrenDragLeave: (event: DragEvent) => void;
    /** `drop` on the placeholder line. */
    readonly onChildrenDrop: (event: DragEvent) => Promise<void>;
}

/**
 * A drop is only offered where it could actually succeed: the top and bottom quarters of a row
 * reorder within its parent, the middle moves into it, and anything that would make a container its
 * own descendant is not a target at all.
 */
function isValidDrop(row: DropTarget, position: DropPosition, dragged: string, linkOnly: boolean): boolean {
    return favouriteOrdering(row, position, dragged) || dropInto(row, position, dragged, linkOnly) !== undefined;
}

/**
 * Whether dropping here would place something in the **favourites list** rather than in a tree.
 *
 * Between two favourites is the one boundary in the sidebar that is not a place in a containment
 * tree: it is an order somebody chose, per person, over shortcuts to containers that live elsewhere
 * (§6.4). So the gesture that everywhere else reorders siblings here adds a favourite — or moves one
 * that is already in the list — and it is offered for anything that can be dragged, because anything
 * can be a favourite.
 *
 * Dropping *into* a favourite is deliberately left alone. That row names a real container, and
 * putting something inside it is the ordinary move the rest of this file describes.
 */
function favouriteOrdering(row: DropTarget, position: DropPosition, dragged: string | undefined): boolean {
    return row.isFavouriteRoot.value && position !== "inside" && dragged !== undefined;
}

/**
 * What a drop here would actually do, or nothing if it would do nothing.
 *
 * Two outcomes, and which one it is comes from the containment rules (§2.3) rather than from the
 * gesture: a container the destination will hold is **moved** into it, and one it will not — a chat
 * outside its folder, a table outside a document — leaves a **link** instead, if its type allows one.
 * Deciding it here rather than at the drop means the row can say which of the two it is offering
 * before the mouse comes up.
 */
function dropInto(
    row: DropTarget,
    position: DropPosition,
    dragged: string,
    linkOnly: boolean
): { parentId: string; link: boolean } | undefined {
    if (dragged === row.props.container.id || dragged === row.treeId.value) {
        return undefined;
    }
    // A link is a leaf wherever it appears: dropping *into* one would mean dropping into whatever it
    // points at, several folders away, which is not what the row under the pointer says.
    const parentId =
        position === "inside" ? (row.linkTo.value ? undefined : row.props.container.id) : row.props.container.parentId;
    if (!parentId) {
        // A shared root: there is no parent to reorder within, and its place among the other roots is
        // somebody else's business. Dropping *into* it is still offered, which is the branch above.
        return undefined;
    }
    // The rule itself is `state/placement.ts`'s — an open directory files a drop by the same one, and
    // the two must agree about what a drag is offering. What is left here is which container a
    // position on *this row* means.
    return placeInside(parentId, dragged, linkOnly);
}

/**
 * Which of the three a drop on this row would be — and, when that one cannot happen, what to offer
 * in its place.
 *
 * The middle of a row means "into it", but a great many rows cannot hold what is being dragged: a
 * document is not a place, and a folder may refuse this type. Offering nothing there left the middle
 * half of every such row dead, so a drag that had to pass over one to get anywhere read as "you
 * cannot put this in the sidebar at all", and landing the drop meant hunting for the quarter-height
 * strip at the row's edge. A refused "inside" now falls back to the edge the pointer is nearer: an
 * insert directly above or below *this* row.
 *
 * The fallback stops there, deliberately. Walking up the ancestors for some level that would take the
 * drop is how a gesture aimed at one row lands three levels away, in a place the pointer never
 * touched — if this row's own level will not have it, the answer is no.
 */
function positionFor(row: DropTarget, event: DragEvent): DropPosition | undefined {
    const drag = activeDrag.value;
    // `null` is a tab with no container behind it; nothing here has anything to do with one.
    const dragged = drag?.containerId ?? undefined;
    if (!drag || !dragged) {
        return undefined;
    }
    const linkOnly = drag.origin !== "tree";
    if (row.props.pinned) {
        return isValidDrop(row, "inside", dragged, linkOnly) ? "inside" : undefined;
    }
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const ratio = rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0.5;
    const candidate: DropPosition = ratio < 0.25 ? "before" : ratio > 0.75 ? "after" : "inside";
    if (isValidDrop(row, candidate, dragged, linkOnly)) {
        return candidate;
    }
    if (candidate !== "inside") {
        // An edge with nothing to order against — a shared root has no siblings of its own — still
        // offers the container itself.
        return isValidDrop(row, "inside", dragged, linkOnly) ? "inside" : undefined;
    }
    // "before" and "after" stand or fall together (both reorder within this row's parent), so the
    // half the pointer is in picks which line to draw, and one check answers for both.
    const beside: DropPosition = ratio < 0.5 ? "before" : "after";
    return isValidDrop(row, beside, dragged, linkOnly) ? beside : undefined;
}

function onDragOver(row: DropTarget, event: DragEvent): void {
    if (carriesExternalFiles(event.dataTransfer)) {
        const target = fileTargetFor(row.props.container);
        fileDropTarget.value = target;
        if (!target) {
            return;
        }
        event.preventDefault();
        if (target === row.props.container.id) {
            springOpen(row);
        }
        if (event.dataTransfer) {
            // `copy`, not `move`: the file stays on the desktop. A file drag arrives with
            // `effectAllowed: "all"`, so `copy` is in it — but a drop target whose `dropEffect` is
            // outside `effectAllowed` is refused silently, with no event and no error, so this pair
            // is worth reading twice before changing either half.
            event.dataTransfer.dropEffect = "copy";
        }
        return;
    }

    const position = positionFor(row, event);
    row.dropPosition.value = position;
    springOpen(row);
    if (!position) {
        return;
    }
    // Without preventDefault the browser treats the row as a non-target and never fires `drop`.
    event.preventDefault();
    if (event.dataTransfer) {
        // A drop that leaves a link behind is a `copy` — the container itself does not go anywhere,
        // and the pointer says so before the mouse comes up. Pinning a favourite is the same answer
        // for the same reason: nothing in any tree moves.
        const over = activeDrag.value;
        const outcome = over?.containerId
            ? dropInto(row, position, over.containerId, over.origin !== "tree")
            : undefined;
        const pinning = favouriteOrdering(row, position, over?.containerId ?? undefined);
        event.dataTransfer.dropEffect = pinning || outcome?.link ? "copy" : "move";
    }
}

/**
 * Resting a drag on a closed row opens it (`springLoaded`).
 *
 * Which is the only way to reach a directory that is three levels down while holding something: the
 * alternative is to drop what you are carrying, open the tree, and pick it up again. The row does not
 * *select* — hovering is not a click — it only reveals what is inside, and moving away before the
 * timer is up cancels it.
 */
function springOpen(row: DropTarget): void {
    if (!row.expandable.value || row.isOpen.value) {
        return;
    }
    springLoaded(`row:${row.openKey.value}`, row.toggle);
}

/**
 * `dragleave` bubbles and fires on the way between this row's own children — the chevron, the icon,
 * the label — so taking the indicator down on every one of them is what made it flicker across a row
 * rather than sit still on it (`leftElement`).
 */
function onDragLeave(row: DropTarget, event: DragEvent): void {
    if (!leftElement(event)) {
        return;
    }
    row.dropPosition.value = undefined;
    // The row being entered has already said where its files go, and says it again on its next
    // `dragover` — both before anything is painted — so this only ever clears a ring for real when
    // the drag leaves the tree.
    fileDropTarget.value = undefined;
    cancelSpring(`row:${row.openKey.value}`);
}

/** Files from the desktop dropped on this row go where its files go, if anywhere; call before any `await`. */
async function dropFiles(row: DropTarget, transfer: DataTransfer | null): Promise<void> {
    // Read before anything is awaited: the transfer is emptied when this handler returns.
    const dropped = readDrop(transfer);
    const target = fileTargetFor(row.props.container);
    fileDropTarget.value = undefined;
    if (target) {
        await addDropped(target, await dropped);
    }
}

/** Pins the `carried` containers' subjects as favourites `position` this row, in the order carried. */
async function pinBeside(row: DropTarget, carried: readonly string[], position: DropPosition): Promise<void> {
    // The favourites are a list of ids in a user setting, so "where" is an index among the rows
    // of *this* section — not a sort key among somebody's children.
    const at = favourites.value.findIndex((favourite) => favourite.id === row.props.container.id);
    const base = at < 0 ? undefined : at + (position === "after" ? 1 : 0);
    for (const [offset, id] of carried.entries()) {
        await addFavouriteAt(subjectOf(id), base === undefined ? undefined : base + offset);
    }
}

async function onDrop(row: DropTarget, event: DragEvent): Promise<void> {
    event.preventDefault();

    if (carriesExternalFiles(event.dataTransfer)) {
        row.dropPosition.value = undefined;
        await dropFiles(row, event.dataTransfer);
        return;
    }

    const drag = dragPayload(event);
    // `null` is a tab with no container behind it; nothing here has anything to do with one.
    const dragged = drag?.containerId ?? undefined;
    const position = row.dropPosition.value;
    row.dropPosition.value = undefined;
    endDrag();
    if (!drag || !dragged || !position) {
        return;
    }
    /**
     * Everything the drag is carrying, in the order it was picked up — one container for an ordinary
     * drag, and the whole marked run for a multiple one (`selection.ts`). The row that was grabbed is
     * first, which is what makes the loops below land the selection in the order the tree showed it.
     */
    const carried = drag.containerIds ?? [dragged];
    // Whatever was marked has landed somewhere; leaving the marks up would highlight rows in a place
    // they are no longer in.
    clearMarks();
    if (favouriteOrdering(row, position, dragged)) {
        await pinBeside(row, carried, position);
        return;
    }
    /**
     * **One drop is one gesture**, however many rows it carried. Without this a selection of three
     * dropped into a folder is three entries on the undo stack and three toasts, and taking it back
     * means pressing Ctrl-Z once per row — which is not what the person did. A single row is left to
     * `place`, which names itself ("Moved “Notes”") better than a count could.
     */
    const asTheDrop = async (run: () => Promise<void>): Promise<void> =>
        carried.length > 1 ? asOneGesture(`Moved ${carried.length} items`, run, { offer: true }) : run();

    if (position === "inside") {
        await asTheDrop(async () => {
            for (const id of carried) {
                // Asked per container rather than once for the row: a folder that will hold a document
                // may still refuse a chat, so a mixed selection is part moved and part linked, and part
                // of it may be refused outright. Each answer is that container's own.
                const outcome = dropInto(row, position, id, drag.origin !== "tree");
                if (outcome) {
                    await place(outcome, id);
                }
            }
        });
        return;
    }
    /*
     * Between two rows: they go in one after another, keeping the order they were marked in.
     *
     * **The index is recounted for each of them**, against the level as it stands at that moment — the
     * server computes a sort key against the siblings *without* the container being moved, so the
     * count has to be taken the same way, and the previous `place` has already refreshed the level it
     * is taken from.
     *
     * `offset` is added only on the `after` side, and that asymmetry is the arithmetic rather than a
     * special case. Dropping *before* this row, the row itself moves down as things pile up in front
     * of it, so the recount alone puts each next container behind the last. Dropping *after* it, the
     * row does not move — every container would land in the one slot immediately behind it, and the
     * selection would arrive reversed.
     */
    await asTheDrop(async () => {
        for (const [offset, id] of carried.entries()) {
            const outcome = dropInto(row, position, id, drag.origin !== "tree");
            if (!outcome) {
                continue;
            }
            const siblings = childrenOf(outcome.parentId).filter((sibling) => sibling.id !== id);
            const targetIndex = siblings.findIndex((sibling) => sibling.id === row.props.container.id);
            await place(
                outcome,
                id,
                targetIndex < 0 ? undefined : targetIndex + (position === "after" ? 1 + offset : 0)
            );
        }
    });
}

/**
 * What a drag is really about: a link's target, and otherwise the container itself.
 *
 * A favourite of a link would be a shortcut to a shortcut, and it would break the first time somebody
 * tidied the tree — the same reasoning the context menu's "Add to favourites" already follows.
 */
function subjectOf(dragged: string): string {
    return containersById.get(dragged)?.linkTo ?? dragged;
}
// --- dropping in the space this row's children occupy -------------------------------------------

/**
 * This line's own space, and not a row's.
 *
 * It used to ask about `container-children`, the indented box a level's children sat in — which no
 * longer exists, so the question was silently always answered "no" and an empty level stopped taking
 * drops entirely. The line drawn in the children's place is the box's successor, and since it holds
 * no rows, being inside it is the whole test.
 */
function overOwnChildSpace(event: DragEvent): boolean {
    if (!(event.target instanceof Element)) {
        return true;
    }
    return event.target.closest("[data-slot=container-placeholder]") === event.currentTarget;
}

function onChildrenDragOver(row: DropTarget, event: DragEvent): void {
    if (!overOwnChildSpace(event)) {
        row.droppingInChildren.value = false;
        return;
    }
    if (carriesExternalFiles(event.dataTransfer)) {
        const target = fileTargetFor(row.props.container);
        fileDropTarget.value = target;
        if (!target) {
            return;
        }
        event.preventDefault();
        if (event.dataTransfer) {
            event.dataTransfer.dropEffect = "copy";
        }
        return;
    }
    const over = activeDrag.value;
    const outcome = over?.containerId ? dropInto(row, "inside", over.containerId, over.origin !== "tree") : undefined;
    if (!outcome) {
        row.droppingInChildren.value = false;
        return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = outcome.link ? "copy" : "move";
    }
    row.droppingInChildren.value = true;
}

function onChildrenDragLeave(row: DropTarget, event: DragEvent): void {
    if (leftElement(event)) {
        row.droppingInChildren.value = false;
    }
}

async function onChildrenDrop(row: DropTarget, event: DragEvent): Promise<void> {
    row.droppingInChildren.value = false;
    if (!overOwnChildSpace(event)) {
        return;
    }
    event.preventDefault();
    // The tree's own handler is an ancestor of this line and answers with "the top level". Guarding
    // there is not enough on its own: both handlers would run and the later move would win, which is
    // a race rather than a rule.
    event.stopPropagation();

    if (carriesExternalFiles(event.dataTransfer)) {
        await dropFiles(row, event.dataTransfer);
        return;
    }

    const drag = dragPayload(event);
    // `null` is a tab with no container behind it; nothing here has anything to do with one.
    const dragged = drag?.containerId ?? undefined;
    endDrag();
    const outcome = drag && dragged ? dropInto(row, "inside", dragged, drag.origin !== "tree") : undefined;
    if (!dragged || !outcome) {
        return;
    }
    await place(outcome, dragged);
}

/**
 * A row's drop targets, created in its `setup`: the indicator for files from the desktop, the one for
 * the line under an open level, and the handlers for both, bound to `row`.
 */
export function useRowDrop(row: DropRow): RowDrop {
    /**
     * A drag from outside the browser — files from the desktop (§6.2). It is recognised by the `Files`
     * flavour rather than by the absence of a payload, because a drag that started in another tab
     * of the same app looks like an external drag from here too, and only one of the two carries bytes.
     *
     * Files always go *into* a container, never between two rows: "before" and "after" are about sort
     * order among siblings, and a file that has not been created yet has no place in that order to argue
     * about. Which container is {@link fileTargetFor}'s answer — this row when it holds files, the one it
     * is in when it does not — and the ring goes on that one, wherever it is drawn.
     */
    const droppingFiles = computed(() => fileDropTarget.value === row.props.container.id);
    /**
     * An open row's children sit in an indented box, and that box is wider and taller than they are. That
     * space is the inside of *this* container, the same way the run below the last row is the inside of
     * the top level — but it is not a row, so `ContainerTree` used to read a drag over it as "the empty
     * space of the tree" and offer the top level, however deep the space belonged. Dropping beside a
     * six-levels-down child moved it to the root.
     *
     * So the box takes its own drops, at the level it is actually drawn: into this container, never past
     * it. `ContainerTree` skips anything inside one of these for the same reason.
     *
     * What is left for it to answer is smaller than it sounds. The strips *beside* the rows are the rows'
     * own during a drag (`reach` in ContainerRow.vue), because a point level with a row means that row and not its
     * parent. This is the rest: chiefly the "Empty" line of a level that is open and has nothing in it,
     * which is the one place a deep, empty folder can be dropped into at all.
     */
    const target: DropTarget = { ...row, droppingInChildren: dropIndicator(false) };
    return {
        droppingFiles,
        droppingInChildren: target.droppingInChildren,
        onDragOver: (event) => onDragOver(target, event),
        onDragLeave: (event) => onDragLeave(target, event),
        onDrop: (event) => onDrop(target, event),
        onChildrenDragOver: (event) => onChildrenDragOver(target, event),
        onChildrenDragLeave: (event) => onChildrenDragLeave(target, event),
        onChildrenDrop: (event) => onChildrenDrop(target, event)
    };
}
