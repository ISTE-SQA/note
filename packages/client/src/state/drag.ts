import { applyDragImage } from "@/lib/drag-image";
import { CONTAINER_DRAG_TYPE, decodeContainerDrag, encodeContainerDrag, type ContainerDrag } from "@note/protocol";
import { ref, watch, type Ref } from "vue";

/**
 * The one drag in the shell (ADR 0012).
 *
 * A row in the sidebar, a tab, and a block inside a document are all picked up the same way and land
 * on the same targets. This module is where the two halves meet: {@link beginDrag} for whatever was
 * picked up, {@link dragPayload} for whatever is under the pointer.
 *
 * ## Why there is a module-level ref at all
 *
 * `dataTransfer.getData()` returns the empty string during `dragover` — the browser exposes only the
 * *flavour* until the drop, so that a page cannot read what is being dragged over it. Every target
 * here has to decide what it will do (and draw a line, or a zone, or a ring) long before that. So the
 * payload rides twice: in `dataTransfer` for the drop, and in {@link activeDrag} for the drag.
 *
 * The consequence worth knowing is that `activeDrag` is only set for a drag that started in *this*
 * window. That is correct — a drag from another window carries no shell state and, when it arrives,
 * `dataTransfer` is readable — but it means a target must treat "the flavour is present and the ref is
 * empty" as "something is coming, I cannot see what yet" rather than as "nothing".
 */

/** What is being dragged right now, if the drag started in this window. */
export const activeDrag = ref<ContainerDrag | undefined>(undefined);

/**
 * Starts a drag: fills `dataTransfer` and publishes the payload for the targets to read.
 *
 * `effectAllowed` is deliberately `all`. The effect a *target* chooses is what tells the pointer what
 * will happen — `move` for a move in the tree, `copy` for an embed, `link` for a reference — and a
 * `dropEffect` outside the source's `effectAllowed` is refused **silently**, with no event and no
 * error. Narrowing this here would mean the source deciding what targets are allowed to offer, which
 * is the coupling this whole design removes.
 */
export function beginDrag(event: DragEvent, drag: ContainerDrag, label?: string): void {
    activeDrag.value = drag;
    if (!event.dataTransfer) {
        return;
    }
    event.dataTransfer.effectAllowed = "all";
    event.dataTransfer.setData(CONTAINER_DRAG_TYPE, encodeContainerDrag(drag));
    // Dropping outside the app — into a text field, another program — should still produce something
    // sensible, the way dragging any other selection does.
    if (label) {
        event.dataTransfer.setData("text/plain", label);
    }
}

/** Forgets the drag in progress. A spring-loaded timer still armed then finds no drag and does nothing. */
export function endDrag(): void {
    activeDrag.value = undefined;
}

/**
 * Picks up drags that the shell did not start.
 *
 * A block dragged out of a document begins inside a **plugin** — the document plugin's editor — which
 * cannot import this module and has no business knowing the shell has a ref at all. It fills
 * `dataTransfer` and nothing else. But every target in the shell decides what it will do during
 * `dragover`, where `dataTransfer` reads as empty, so without this a drag from a document was
 * invisible to the sidebar and to the panes: the grip worked, the payload was correct, and nothing
 * outside the editor would accept it.
 *
 * On the **bubble** phase deliberately. Capture would run before the element that starts the drag has
 * written its payload, and read nothing. `dragstart` is also the one moment `getData` is allowed —
 * the data store is in read/write mode there and goes protected immediately afterwards — so this is
 * the only chance to see what a foreign drag is carrying.
 *
 * `dragend` fires on the source, which for a drag out of a shadow root still reaches the window, so
 * one pair of listeners covers both directions.
 */
if (typeof window !== "undefined") {
    window.addEventListener("dragstart", (event) => {
        const data = event.dataTransfer?.getData(CONTAINER_DRAG_TYPE);
        const decoded = data ? decodeContainerDrag(data) : undefined;
        // Only ever *sets*. A payload this cannot read is one somebody else wrote, and clearing the
        // ref on it would undo the `beginDrag` that has just run one handler earlier — which is
        // exactly what happened while a tab's id was being validated as a uuid: the shell's own drag
        // erased itself on the way out of the element that started it.
        if (decoded) {
            activeDrag.value = decoded;
            // Here rather than in `beginDrag`, so that a drag started *inside a plugin* — a chat
            // message, a wiki link — is carried the same way as one started in the shell. This is the
            // one listener that sees both.
            applyDragImage(event, decoded, event.dataTransfer?.getData("text/plain") ?? "");
        }
    });
    window.addEventListener("dragend", () => endDrag());
    // A drop anywhere ends the drag too. Some sources never see `dragend` — a drag that leaves a
    // shadow root and is cancelled outside it, most of the time — and a stale payload here would make
    // the *next* hover over a row offer a drop for something nobody is holding.
    window.addEventListener("drop", () => endDrag());
}

/**
 * What the drag under the pointer is carrying, or undefined if this is not one of ours.
 *
 * During `dragover` this answers from {@link activeDrag}; on `drop` it prefers `dataTransfer`, which
 * is readable by then and is the only source a drag from another window has.
 */
export function dragPayload(event: DragEvent): ContainerDrag | undefined {
    const data = event.dataTransfer?.getData(CONTAINER_DRAG_TYPE);
    if (data) {
        return decodeContainerDrag(data);
    }
    return event.dataTransfer?.types.includes(CONTAINER_DRAG_TYPE) ? activeDrag.value : undefined;
}

/** Whether this drag is one of ours at all — answerable during `dragover`, unlike the payload. */
export function isContainerDrag(event: DragEvent): boolean {
    return event.dataTransfer?.types.includes(CONTAINER_DRAG_TYPE) === true;
}

/**
 * Whether a `dragleave` really left the element the handler is on.
 *
 * `dragleave` is `mouseout`, not `mouseleave`: it fires — and **bubbles** — every time the pointer
 * crosses from one descendant to another, so a row with an icon and a label in it announces that it
 * has been left twice on the way across itself. Handlers that take the drop indicator down on leave
 * therefore took it down constantly, which is the flicker in the tab strip and the sidebar: a line
 * that appears and disappears as the pointer moves is read as the target refusing the drop.
 *
 * The pointer has only really gone when what it moved *to* is outside. A `relatedTarget` of `null` is
 * outside by definition — it is another window, or the far side of a shadow boundary.
 */
export function leftElement(event: DragEvent): boolean {
    const arriving = event.relatedTarget;
    const leaving = event.currentTarget;
    if (!(arriving instanceof Node) || !(leaving instanceof Node)) {
        return true;
    }
    return !leaving.contains(arriving);
}

// --- hovering with something in your hand ---------------------------------------------------------

/** How long a hover rests before {@link springLoaded} acts, unless its caller passes a `delay`. */
const SPRING_DELAY_MS = 550;

let springKey: string | undefined;
let springTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * **Spring-loaded targets.** Resting a drag over something closed opens it.
 *
 * This is what makes dragging across the whole product possible at all. Everything in Note nests — a
 * container into a directory three levels down, a tab into a view group that is not on screen, a
 * message into a room in a folder — and without this the only way to reach a target is to drop
 * whatever you are holding, open the place, and pick it up again. Every file manager worth using has
 * had this since the 1990s, and the rule is always the same: hovering is not a click, so it takes a
 * beat, and leaving cancels it.
 *
 * One timer for the whole window rather than one per row: only one thing can be hovered at a time, and
 * a shared timer means moving from a row to its neighbour restarts the wait instead of leaving a
 * fuse burning behind you. `dragend`/`drop` clear it through {@link cancelSpring}, in the window
 * listeners at the end of this module — not through {@link endDrag}, which only clears `activeDrag`.
 * One of those events that never reaches the window leaves the timer to fire, and its callback acts
 * only while {@link dragging} is still true.
 *
 * @param key    identifies what is being hovered — a row id, a tab id. Re-arming with the same key
 *               keeps the existing timer running, which is what makes a steady hover count.
 * @param action what to do once the pointer has stayed there long enough.
 * @param delay  how long "long enough" is. The default is chosen to sit above an accidental pass and
 *               below a wait anybody notices.
 */
export function springLoaded(key: string, action: () => void, delay = SPRING_DELAY_MS): void {
    if (springKey === key) {
        return;
    }
    cancelSpring();
    springKey = key;
    springTimer = setTimeout(() => {
        springKey = undefined;
        springTimer = undefined;
        // Only if the drag is still going. A timer that outlives its drag would open a directory
        // seconds after the drop that was headed somewhere else entirely.
        if (dragging.value) {
            action();
        }
    }, delay);
}

/** Leaving the target, or the drag ending. Safe to call for a key that was never armed. */
export function cancelSpring(key?: string): void {
    if (key !== undefined && springKey !== key) {
        return;
    }
    clearTimeout(springTimer);
    springTimer = undefined;
    springKey = undefined;
}

/**
 * Whether a drag is in flight, including one that started outside this window.
 *
 * `activeDrag` is not enough on its own — it is empty for a foreign drag — and the targets that spring
 * open need to know only that something is being carried.
 */
export const dragging = ref(false);

/**
 * **A drop indicator that takes itself down when the drag ends** — wherever it ended, and whether or
 * not it had anything to do with the target holding this.
 *
 * Every target in the shell keeps its own "the drop would land here" state: a `DropPosition` on a
 * sidebar row, a `boolean` on a section, a tab and a side in a strip. Each of them was cleared by
 * three things and only three — a `dragleave`, a `drop` on that target, and a `dragend`, which fires
 * on the element the drag **started** from and on no other.
 *
 * That leaves out every way a drag can finish while the pointer is still over a target: Escape
 * mid-drag, a drop outside the window, a drop into another application. The target went on painting.
 * In the sidebar that is a blue ring around a folder and a blue line under a row, sitting there until
 * something unrelated sends a `dragleave` — and from the outside it reads as the tree having drawn a
 * border for no reason.
 *
 * {@link dragging} is already the shell's one answer to "is anything being carried", and the window
 * listeners below set it false for all of those endings, so watching it covers the cases a target
 * never sees an event for.
 *
 * Call it in a component's setup: the watcher is bound to that scope and stops with the component.
 *
 * @param idle what "nothing is being offered here" looks like — `undefined`, or `false`.
 */
export function dropIndicator<T>(idle: T): Ref<T> {
    const indicator = ref(idle) as Ref<T>;
    watch(dragging, (carrying) => {
        if (!carrying) {
            indicator.value = idle;
        }
    });
    return indicator;
}

if (typeof window !== "undefined") {
    window.addEventListener("dragstart", () => (dragging.value = true), true);
    // A drag from the desktop — a file — never fires `dragstart` in this window, and files are exactly
    // the case where reaching a directory three levels down matters most.
    window.addEventListener(
        "dragover",
        () => {
            dragging.value = true;
        },
        { capture: true, passive: true }
    );
    window.addEventListener("dragend", () => {
        dragging.value = false;
        cancelSpring();
    });
    window.addEventListener("drop", () => {
        dragging.value = false;
        cancelSpring();
    });
}
