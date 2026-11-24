import { blockDrag, type DraggableBlock } from "./block-drag.js";
import { blockRuleOnCards } from "./block-rule.js";
import type { ContainerContext } from "@note/plugin-api";
import { BLOCK_DRAG_TYPE, CONTAINER_DRAG_TYPE, encodeContainerDrag, type ContainerDrag } from "@note/protocol";
import type { Extension } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";

/** The core type one heading of a document becomes (ADR 0011). */
const SECTION_TYPE = "document.section";

export interface BlockSourceOptions {
    /**
     * The container the text belongs to, when it is not the one the plugin was mounted for — a draft
     * drawn inside its conversation. See `ContainerCommandOptions` in `containers.ts`.
     */
    containerId?: string;
    /**
     * Whether a heading stands for a `document.section` container that can be dragged out as itself.
     *
     * True for a page, where the projection keeps a row per heading. False for a **composer**: an
     * unsent mail has headings only by accident, nobody wants to drag one into their sidebar, and the
     * outline below costs a listing per change burst to answer a question nobody asks. The grips are
     * still there and still reorder the text — which in a reply is the whole of what they are for.
     */
    sections?: boolean;
}

/** What one {@link blockSource} keeps between its steps. */
interface BlockSourceState {
    ctx: ContainerContext;
    /** The container the text belongs to. */
    documentId: string;
    /** `path.join(".") → container id` of every section row under the document. */
    outline: Map<string, string>;
    /** Counts refreshes, so only the latest one to finish replaces the outline. */
    generation: number;
}

/** Walks this document's section descendants into `path.join(".") → container id`. */
async function refreshOutline(source: BlockSourceState): Promise<void> {
    const { ctx, documentId, outline } = source;
    const mine = ++source.generation;
    const next = new Map<string, string>();
    const walk = async (parentId: string, path: number[], depth: number): Promise<void> => {
        // Six levels is every heading markdown has. The bound is against a tree that disagrees
        // with the parser, not against a document somebody wrote.
        if (depth > 6) {
            return;
        }
        const page = await ctx.containers.children(parentId, { limit: 500 });
        const sections = page.items.filter((item) => item.type === SECTION_TYPE);
        for (const [index, section] of sections.entries()) {
            const here = [...path, index];
            next.set(here.join("."), section.id);
            await walk(section.id, here, depth + 1);
        }
    };
    try {
        await walk(documentId, [], 0);
    } catch {
        // A listing that fails leaves the previous outline in place: a stale grip that drags the
        // wrong section is worse than one that only reorders, and this retries on the next change.
        return;
    }
    if (mine === source.generation) {
        outline.clear();
        for (const [key, id] of next) {
            outline.set(key, id);
        }
    }
}

/** `dragstart` on a block: writes the container it stands for into the drag, when there is one. */
function beginBlockDrag(source: BlockSourceState, event: DragEvent, block: DraggableBlock): void {
    const { documentId, outline } = source;
    const containerId = block.containerId ?? (block.path ? outline.get(block.path.join(".")) : undefined);
    const drag: ContainerDrag = {
        origin: "block",
        containerId: containerId ?? null,
        // The id names *this gesture*, so the editor letting the block go can recognise
        // its own drag long after `dragend` — see `dragId` in the protocol, and
        // `blockMoveSource` in `containers.ts`, which is the half that reads it.
        block: { documentId, from: block.from, to: block.to, dragId: crypto.randomUUID() }
    };
    if (event.dataTransfer) {
        // `all` for the same reason every other source says it: the *target* picks the
        // effect — move, copy for an embed, link for a reference — and one outside
        // `effectAllowed` is refused silently, with no event and no error.
        event.dataTransfer.effectAllowed = "all";
        event.dataTransfer.setData(CONTAINER_DRAG_TYPE, encodeContainerDrag(drag));
        // Readable while the drag is in the air, unlike the payload: a target that references by
        // default needs to know before the drop that this one is moving a block, and embeds it.
        event.dataTransfer.setData(BLOCK_DRAG_TYPE, "block");
    }
}

/**
 * Picking up a block of this text — a heading with its section, a table, an embed (ADR 0012).
 *
 * The editor draws the grips and knows the source ranges; only the host can say *which container* a
 * block is, which is what makes the drag mean anything outside this document. An embed names its
 * container in the source, so that half is free. A heading is a `document.section` row (ADR 0011),
 * which has to be looked up.
 *
 * This is the editor's rather than the document plugin's because a **composer** wants it too: a reply
 * can hold an embedded table now, and a table you cannot move above the paragraph you wrote after it
 * is a table you delete and make again.
 *
 * ## Why the outline is cached rather than fetched at `dragstart`
 *
 * `dragstart` is synchronous and it is the **only** moment `dataTransfer` may be written — the data
 * store goes protected immediately afterwards, so a payload that arrives one await later arrives
 * after every target has already decided the drag is carrying nothing. Resolving the section id
 * during the drag therefore does not work at all; it looked like it did, because the reorder inside
 * the page needs no container and kept working.
 *
 * So the section rows are held here, refreshed when the tree says they changed. The cost is one
 * listing per document per change burst; the benefit is that a grip is draggable the instant it
 * appears rather than one round trip later.
 */
export function blockSource(ctx: ContainerContext, options: BlockSourceOptions = {}): Extension {
    const source: BlockSourceState = {
        ctx,
        documentId: options.containerId ?? ctx.containerId,
        outline: new Map<string, string>(),
        generation: 0
    };
    const refresh = (): Promise<void> => refreshOutline(source);

    let stop: (() => void) | undefined;
    let pending: ReturnType<typeof setTimeout> | undefined;
    if (options.sections !== false) {
        void refresh();
        // The projection creates and deletes these rows as the document is typed, so the outline
        // follows the tree rather than the text — a heading exists here once the row behind it does.
        stop = ctx.containers.onChanged(() => {
            clearTimeout(pending);
            pending = setTimeout(() => void refresh(), 300);
        });
    }

    // Tied to the editor's own lifetime rather than to a shell event: this listener belongs to one
    // mounted view, and a document reopened in another tab sets up its own.
    const cleanup = ViewPlugin.define(() => ({
        destroy() {
            clearTimeout(pending);
            stop?.();
        }
    }));

    return [
        cleanup,
        // Where a reordered block would land, when that is between two cards — see `block-rule.ts`.
        blockRuleOnCards(),
        blockDrag({
            begin(event, block) {
                beginBlockDrag(source, event, block);
            }
        })
    ];
}
