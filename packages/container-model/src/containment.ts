/**
 * Where a container may live (Note.md §2.3) — **one rule, three askers**.
 *
 * The rule itself is two lines and has never been in doubt: the child names the parent types it goes
 * in, the parent names the child types it takes, and a placement needs both. What was in doubt is
 * where it lives. It was written three times — the registry checks it on create and on move, the
 * shell asks it to decide whether a drag may be dropped, and now the workflow planner asks it about a
 * placement that has not happened yet (ADR 0037) — and three copies of a rule that decides what the
 * tree may look like is two copies too many.
 *
 * So it is here, in the package with no I/O and no framework that all three already depend on. Each
 * caller supplies what it holds; none of them re-states the rule.
 */

/** As much of a container type's declaration as the rule reads. */
export interface Containment {
    /** Parent types one of these may live under. `"*"` is anywhere. */
    creatableIn: readonly string[];
    /** Child types this one will hold. `"*"` is anything the child's own half allows. */
    contains: readonly string[];
}

/**
 * One end of a placement: the type's **name**, and its declaration if this instance has one.
 *
 * The two are separate because they go missing separately, and the gap is exactly where the
 * interesting case lives. A container whose plugin has been disabled still has a type — the string is
 * on the row — but nothing describes it any more. The *other* end's rule still has to be applied to
 * that name, which is why `type` is not read off `describes`.
 */
export interface Placement {
    type: string;
    describes?: Containment;
}

/**
 * Whether a container of `child`'s type may live directly inside one of `parent`'s.
 *
 * **An undescribed type permits its half of the rule** rather than refusing it. A type this instance
 * cannot describe constrains nothing: refusing everything under a disabled plugin's folder would
 * strand every container it ever made, and refusing to place a container whose own plugin is gone
 * would mean it could never be moved out of the way either. Being lenient about what we cannot
 * describe is what keeps a tree with a missing plugin in it usable.
 *
 * Note that "I have no listing at all" is a *different* question with a different answer: a caller
 * whose registry has not loaded knows nothing about either end and must not read that as yes. The
 * shell's `canContain` answers no until its listing lands, and the workflow planner skips the check
 * entirely, for exactly that reason.
 */
export function placementAllowed(child: Placement, parent: Placement): boolean {
    const goes =
        !child.describes ||
        child.describes.creatableIn.includes("*") ||
        child.describes.creatableIn.includes(parent.type);
    const takes =
        !parent.describes || parent.describes.contains.includes("*") || parent.describes.contains.includes(child.type);
    return goes && takes;
}
