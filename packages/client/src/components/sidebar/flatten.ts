import type { Container } from "@note/protocol";
import { isHiddenInTree } from "@/state/container-types";
import { childrenOf, expanded, hasMoreChildren, levelPending, rowKey, type TreeScope } from "@/state/containers";
import { compact } from "@/state/compact";
import { computed, type ComputedRef } from "vue";

/**
 * The tree, as the one flat list a virtualised sidebar can window over.
 *
 * ### Why the tree stopped being a tree in the DOM
 *
 * `ContainerRow` used to render its own children, so the component tree and the containment tree were
 * the same shape. That is the natural way to write it and it does not survive a large workspace: a
 * directory with eight thousand things in it mounted eight thousand of a thousand-line component —
 * each with a context menu, drag handlers, a tooltip and a rename box — and the sidebar took **6.3
 * seconds** to paint its first row and 8.6 to settle, measured on 2026-09-01 against a folder seeded
 * for exactly this question.
 *
 * Nothing about that is fixable while every visible row must exist before any of them can be drawn.
 * So the recursion moves here: this walks what is *open* and yields one entry per visible line, the
 * component renders the forty or so that fit on screen, and the rest cost an object in an array.
 *
 * ### Depth is now data
 *
 * Indentation used to be structural — each level a nested box with a rule down its left edge, which
 * is why a row never had to know how deep it was. A flat list has no boxes to nest, so {@link depth}
 * carries it and the row draws its own guides. The arithmetic below is unchanged, and it has to stay
 * unchanged: the drag "reach" that gives every point beside a row back to that row is computed from
 * the same numbers.
 */

/**
 * The tree's geometry, shared by the row that draws itself and the list that positions it. Measured
 * against the nested version in a browser on 2026-09-01 — 32px rows, 34px apart, 21px per level — so
 * that the flat tree lands where the nested one did rather than merely close to it.
 *
 * `rowHeight` is the **stride**, not the row: the row is `rowBody` tall and the 2px below it is the
 * gap between siblings. Virtualising by index means the stride has to be one number for the whole
 * list — a row whose height depended on its *content* would put every row after it in the wrong
 * place — so a change to either has to be a change here.
 *
 * **On a phone it is 44px rather than 32.** A finger is about nine millimetres across and a 32px row
 * is under six, so the tree was the one part of the phone shell that still had to be aimed at: every
 * other control it draws (`MobileBrowse`'s header, the bottom bar) is already `size-11`. It is a
 * property of the shell and not of the pointer — a narrow desktop window is the phone shell (ADR
 * 0210) and a tablet with a mouse is not — so it follows `compact`, like everything else that
 * distinguishes the two.
 *
 * Reactive, which the virtual list, the reveal arithmetic and the row's own classes all read through.
 * The stride is still a constant *at any one width*, which is all the windowing needs.
 */
export const rowHeight: ComputedRef<number> = computed(() => (compact.value ? 46 : 34));
/** How tall a row's own box is — `h-8` or `h-11` on the row `ContainerRow` draws. The stride less the gap. */
export const rowBody: ComputedRef<number> = computed(() => rowHeight.value - ROW_GAP);
/**
 * The space between one row's box and the next one's. The same 2px at either size: it is a seam, not
 * a margin, and a phone's rows are further apart because they are taller.
 *
 * It is what the drop line has to be centred on: "after this row" and "before the next one" are one
 * insertion point reached from either side of this gap, and a line parked on a row's own edge draws
 * them 2px apart. See `DropLine`.
 */
export const ROW_GAP = 2;
/** What one level of nesting costs across: `ml-3.5` + the guide rule + `pl-1.5` on the old boxes. */
export const INDENT = 21;
/**
 * How far into its level a guide rule falls — the centre of the chevron that opens it.
 *
 * It was 14 until 2026-09-20, which is where the nested tree's `ml-3.5 border-l` sat and is **not**
 * where this tree's chevron is: the row indents by `INDENT` per level and then its own `px-2`, and the
 * chevron the rule is supposed to hang from is the 16px square that starts there — so its centre is
 * 8 + 8. The rule ran down two pixels to the left of every open chevron, which is small enough to read
 * as the chevron being crooked rather than the line.
 */
export const GUIDE_OFFSET = 16;

export type FlatRow =
    /**
     * A container: the ordinary line.
     *
     * `position` and `siblings` are the accessibility half of flattening. A nested tree told a screen
     * reader where a row sat by *being* nested — the rows were inside their parent's `group`, and
     * "3 of 12" fell out of the DOM. Siblings in one flat list say nothing at all, so the row has to
     * state it: `aria-level`, `aria-posinset`, `aria-setsize`, which is exactly the arrangement ARIA
     * defines for a tree whose rows are not physically nested.
     */
    | { kind: "row"; key: string; depth: number; container: Container; position: number; siblings: number }
    /**
     * The placeholder lines that belong to an open level rather than to any container. They are rows
     * here because in a flat list there is nowhere else for them to be — and because the empty one
     * carries a job: it is the drop target for "inside this container", which used to be the indented
     * box itself. A deep, empty folder is otherwise a thing nothing can be dropped into.
     */
    | { kind: "empty" | "pending"; key: string; depth: number; parentId: string }
    /**
     * A heading over the things one person shared (§6.2). It is **not a folder** and the distinction is
     * the whole design of the Shared section: there is no container behind it, nothing can be dropped
     * into it, and it cannot be renamed or shared on — it is the one grouping of that list anybody
     * would ask for, drawn where a folder would be so that the section reads like the rest of the
     * sidebar.
     *
     * It is a `FlatRow` because it has to be windowed with everything under it: a group and its rows
     * are one list, and two lists would be two scroll positions that have to agree.
     */
    | { kind: "group"; key: string; depth: number; ownerId: string };

/**
 * One entry per line the sidebar would draw, in the order it would draw them.
 *
 * Being open is a property of the **row**, not of the container it names: two rows pointing at one
 * directory are two rows, and opening a link to Projects must not open Projects itself somewhere else
 * on screen. So the walk asks `expanded` about the row's own id and asks for children by the id the
 * row is *about*, which for a link is its target.
 */
export function flattenTree(roots: readonly Container[], scope: TreeScope = "tree", depth = 0): FlatRow[] {
    const rows: FlatRow[] = [];
    walk(roots, depth, scope === "tree" ? "" : scope, rows, new Set(), scope);
    return rows;
}

function walk(
    containers: readonly Container[],
    depth: number,
    parentKey: string,
    rows: FlatRow[],
    /**
     * The row ids on the way down. A link whose target is one of its own ancestors would otherwise
     * walk forever — the containment tree cannot hold a cycle, but a link across it can name one.
     */
    ancestors: Set<string>,
    /** Which of the sidebar's trees this is. Decides what "open" is keyed by — see {@link rowKey}. */
    scope: TreeScope
): void {
    for (const [index, container] of containers.entries()) {
        // Unique per *line*, not per container: the same container reached through two links is two
        // rows, and Vue needs to tell them apart to keep their state where it belongs.
        const key = `${parentKey}/${container.id}`;
        rows.push({
            kind: "row",
            key,
            depth,
            container,
            position: index + 1,
            siblings: containers.length
        });

        if (!expanded.has(rowKey(scope, container.id))) {
            continue;
        }
        const treeId = container.linkTo ?? container.id;
        if (ancestors.has(treeId)) {
            continue;
        }
        // Without the rows their type hides (ADR 0155). Filtered before the length check, so a level
        // whose every child is hidden still draws as empty rather than as nothing at all.
        const children = childrenOf(treeId).filter((child) => !isHiddenInTree(child));
        if (children.length > 0) {
            ancestors.add(treeId);
            walk(children, depth + 1, key, rows, ancestors, scope);
            ancestors.delete(treeId);
            if (hasMoreChildren(treeId)) {
                // The end of what has been fetched, drawn as a line of its own. It is both the sign that
                // there is more and the trigger for asking: `SidebarRows` loads the next page when this
                // row comes near its window, so a large level arrives as it is read.
                rows.push({ kind: "pending", key: `${key}/more`, depth: depth + 1, parentId: treeId });
            }
        } else if (levelPending(treeId)) {
            rows.push({ kind: "pending", key: `${key}/…`, depth: depth + 1, parentId: treeId });
        } else {
            rows.push({ kind: "empty", key: `${key}/∅`, depth: depth + 1, parentId: treeId });
        }
    }
}
