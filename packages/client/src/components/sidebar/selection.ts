import { computed, reactive, ref, watch } from "vue";
import { containersById, remove as removeContainer, selectedContainerId, type TreeScope } from "@/state/containers";
import { deletesImmediately, holdsSecrets } from "@/state/container-types";
import { asOneGesture } from "@/state/undo";
import { focusRow, neighbourOf } from "./state";
import { requestConfirmation } from "@/state/confirm";

/**
 * **The rows a person has marked** — Ctrl/Cmd-click to add one, Shift-click for a run of them.
 *
 * This is not the same thing as `selectedContainerId`, and the two must not be merged. That one
 * *follows the panes*: it names whatever the active tab is showing, and it moves when a tab is
 * clicked, when a search hit is opened, when a plugin calls `ui.open`. Nobody chose it. What is here
 * is the opposite — a set the person built by hand, which nothing but their next click may change —
 * and it is what the gestures that act on *several* containers read: a drag, and a delete.
 *
 * Marks are keyed by **container id** rather than by row key, which is the same choice
 * `selectedContainerId` makes and has the same consequence: a container reachable through a link, or
 * pinned to Favourites as well as filed in the tree, lights up in both places at once. That is
 * honest — it is one container — and it keeps "what is marked" answerable without the caller knowing
 * which of the sidebar's three lists it is asking about.
 *
 * ## Why the rows have to be published here
 *
 * Shift-click needs an *order*, and the sidebar's order is not the containment tree's: it is whatever
 * `flattenTree` produced for the section the click landed in, with the closed levels missing. Only the
 * component drawing that list knows it, so {@link publishRows} is how it says so — one call per
 * section, kept up to date by the same computed the virtual list windows over.
 *
 * A range therefore never crosses a section. Files, Favourites and Shared are three lists with three
 * orders and no boundary between them anybody could point at; "everything from here to there" across
 * two of them would have to invent one.
 */

/** Container ids, in no particular order. Read through {@link markedIds} for the order and the sieve. */
const marks = reactive(new Set<string>());

/**
 * Where the last plain or Ctrl click landed — the fixed end of a Shift range.
 *
 * Scoped, because the range is: an anchor left in Favourites says nothing about a Shift-click in the
 * Files tree, and using it anyway would be a range over an order the two rows do not share.
 */
const anchor = ref<{ scope: TreeScope; id: string } | undefined>(undefined);

/** Each section's rows, in the order it draws them. Published by `SidebarRows`. */
const listed = reactive(new Map<TreeScope, readonly string[]>());

/**
 * The marks, in the order the sidebar draws them, and only the ones that still exist.
 *
 * The sieve is not tidiness. A marked container can go away underneath the set — deleted here,
 * deleted in another window, moved out of a share — and a stale id would be counted in the question a
 * multiple delete asks and then passed to a route that answers 404.
 */
export const markedIds = computed<string[]>(() => {
    const seen = new Set<string>();
    const ordered: string[] = [];
    for (const ids of listed.values()) {
        for (const id of ids) {
            if (marks.has(id) && !seen.has(id) && containersById.has(id)) {
                seen.add(id);
                ordered.push(id);
            }
        }
    }
    return ordered;
});

/**
 * How many rows are marked *for the purposes of acting on them*.
 *
 * One is not a multiple selection: a single Ctrl-click marks a row and every gesture then means what
 * it has always meant for that row alone. So the callers ask this and compare against 1, rather than
 * asking whether the set is empty.
 */
export const markedCount = computed(() => markedIds.value.length);

/** Whether this container is marked, in any section. See {@link isOneOfSeveral} for the question gestures ask. */
export function isMarked(id: string): boolean {
    return marks.has(id);
}

/** Whether this row is one of several — the question a drag and a delete actually ask. */
export function isOneOfSeveral(id: string): boolean {
    return marks.has(id) && markedCount.value > 1;
}

/** Unmarks everything and forgets the Shift-click anchor. */
export function clearMarks(): void {
    marks.clear();
    anchor.value = undefined;
}

/**
 * A plain click: the selection becomes this row alone, and this row is where the next Shift-click
 * measures from.
 *
 * **It really does mark the row**, invisibly — the row is drawn as selected anyway, because the click
 * also put what it names in front of the user. The alternative was to leave the marks empty and it is
 * wrong for the gesture that follows: click a row, then Ctrl-click the next one, and a set that
 * started empty holds *one* container rather than the two the person is looking at. Every file manager
 * makes a plain click a selection of one for exactly that reason.
 *
 * Nothing else changes, because one mark is not a multiple: {@link isOneOfSeveral} is what the drag
 * and the delete ask, and it is false until a second row joins.
 */
export function anchorAt(scope: TreeScope, id: string): void {
    marks.clear();
    marks.add(id);
    anchor.value = { scope, id };
}

/**
 * **The panes moving on their own drops the selection.**
 *
 * `selectedContainerId` follows whatever the active tab shows, and it moves for reasons that have
 * nothing to do with the sidebar: another tab is clicked, a search hit is opened, a plugin calls
 * `ui.open`. The marks are a set somebody built by hand in the tree, and after any of those they are
 * about a place the person has left — so the tree would draw two highlights, the row the panes are on
 * and the row they were on when they last clicked in the sidebar, with nothing to say why.
 *
 * A click *in* the tree is not this: it marks the row first and then opens it, so by the time the
 * selection lands the container is already in the set and the guard below is false.
 */
watch(selectedContainerId, (id) => {
    if (id !== undefined && !marks.has(id)) {
        clearMarks();
    }
});

/** Ctrl/Cmd-click: this row joins the marks, or leaves them. */
export function toggleMark(scope: TreeScope, id: string): void {
    if (marks.has(id)) {
        marks.delete(id);
    } else {
        marks.add(id);
    }
    // The anchor follows the last row touched either way, including the one just unmarked — which is
    // what every file manager does, and what makes "Ctrl-click here, Shift-click there" mean the run
    // between the two things you actually pointed at.
    anchor.value = { scope, id };
}

/**
 * Shift-click: everything from the anchor to this row, replacing whatever was marked.
 *
 * Replacing rather than adding is what makes a range *adjustable*: Shift-clicking again a few rows
 * further down grows the same run instead of leaving the first one behind, because the anchor has not
 * moved. That is the whole reason {@link toggleMark} sets the anchor and this does not.
 *
 * With no usable anchor — nothing clicked yet, or the anchor is in another section, or the row it
 * named has since gone — a Shift-click marks this row alone and becomes the anchor, so the *next*
 * Shift-click has a range to draw.
 */
export function markRange(scope: TreeScope, id: string): void {
    const order = listed.get(scope) ?? [];
    const from = anchor.value?.scope === scope ? order.indexOf(anchor.value.id) : -1;
    const to = order.indexOf(id);
    if (from < 0 || to < 0) {
        marks.clear();
        marks.add(id);
        anchor.value = { scope, id };
        return;
    }
    marks.clear();
    for (let index = Math.min(from, to); index <= Math.max(from, to); index += 1) {
        const at = order[index];
        if (at !== undefined) {
            marks.add(at);
        }
    }
}

/**
 * A section saying what it is drawing, and in what order.
 *
 * Called with the ids of the container rows only — the placeholder and group lines are not things
 * anybody can mark, and leaving them in the order would make a Shift range that spans a "loading…"
 * line silently include it.
 */
export function publishRows(scope: TreeScope, ids: readonly string[]): void {
    listed.set(scope, ids);
}

/* --- acting on several at once --------------------------------------------------------------- */

/**
 * The one question a multiple delete asks, when it asks at all.
 *
 * `ContainerRow.deleteQuestion` is the single-row version and states the rule this follows: *ask when
 * the delete cannot be undone from here.* The list is the same three cases, taken over the whole
 * selection — if any of them holds a credential, or deletes outright, or has something inside it, the
 * question is asked once and names the count rather than a title, because "Delete “Notes”?" is the
 * wrong question for eleven rows.
 *
 * A multiple delete asks even when none of the three applies. That is the deliberate difference: one
 * row going to the trash is a gesture with an obvious subject, and eleven rows going at once is not —
 * the person can see one row under the pointer and the other ten are wherever the tree has scrolled.
 */
function deleteManyQuestion(ids: readonly string[]): { question: string; description: string; confirmLabel: string } {
    const types = ids.map((id) => containersById.get(id)?.type);
    const parts = ["They go to the trash together and can be restored from Settings."];
    if (types.some((type) => deletesImmediately(type))) {
        parts.push("Links among them are removed outright and do not go to the trash.");
    }
    if (types.some((type) => holdsSecrets(type))) {
        parts.push("Stored passwords are deleted now and cannot be restored.");
    }
    if (ids.some((id) => containersById.get(id)?.hasChildren)) {
        parts.push("Everything inside them goes too.");
    }
    return {
        question: `Delete ${ids.length} items?`,
        description: parts.join(" "),
        confirmLabel: "Delete"
    };
}

/**
 * Deletes every marked row, having asked once.
 *
 * Sequential rather than concurrent: the marks routinely include a container and something inside it
 * — a Shift range down an open folder is exactly that — and deleting the parent first makes the
 * child's own delete a 404 against a row that is already gone. Doing them in draw order means a
 * parent is reached before its children, and `remove` reports its own failures, so one refusal does
 * not take the rest of the selection with it.
 */
export async function removeMarked(): Promise<void> {
    const ids = markedIds.value;
    if (ids.length === 0) {
        return;
    }
    const ask = deleteManyQuestion(ids);
    if (!(await requestConfirmation(ask.question, ask))) {
        return;
    }
    // Read before anything goes: the row the keyboard lands on afterwards is a sibling of the first
    // one deleted that is not itself being deleted.
    const landing = neighbourOf(ids[0]!, ids);
    clearMarks();
    // One gesture, one Ctrl-Z: eleven rows went at once and the person who takes it back means all
    // eleven. `asOneGesture` collects what the loop records and pushes it as a single entry.
    await asOneGesture(
        `Deleted ${ids.length} items`,
        async () => {
            for (const id of ids) {
                // A container the previous delete took with it — a child of a folder further up the
                // list. It is already gone; asking the server again would only produce a toast.
                if (!containersById.has(id)) {
                    continue;
                }
                await removeContainer(id);
            }
        },
        { offer: true }
    );
    await focusRow(landing);
}
