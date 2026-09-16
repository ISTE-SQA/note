import type { ContainerCommandOptions } from "./containers.js";
import { syntaxTree } from "@codemirror/language";
import type { EditorState, Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { encodeEmbed, findMarkdownTables, tableCells, type MarkdownTable } from "@note/editor-model";
import type { ContainerContext } from "@note/plugin-api";

/**
 * Markdown tables, converted into table containers on arrival (§2.5, §7.1).
 *
 * A table is a container now, so a `| a | b |` in the source is not a table — it is an *import
 * format*, the thing that arrives when someone pastes from a browser, from Word, or from a document
 * written before the container type existed. It is turned into the real thing and then it is gone.
 *
 * ## Every editor over a container, not only a page
 *
 * This used to live in the document plugin, so a table pasted into a mail being written or a
 * RocketChat message stayed a block of pipes — the same editor, the same paste, and a different
 * answer depending on which plugin had mounted it. It is the editor's now, next to `/table` and the
 * drop handler, and takes the same {@link ContainerCommandOptions}: a draft is drawn inside the
 * conversation it belongs to, so `ctx` is the thread while the table belongs to the draft.
 *
 * The agent's composer is the one editor without it, because its text is not a container yet — the
 * prompt becomes a page when it is filed, and the chat converts the tables in it then
 * (`message-tables.ts` in the chat plugin).
 *
 * ## Why this is not automatic on load
 *
 * It runs only when this client has the editor focused and may edit it. Converting on open looks
 * tidier and is wrong twice over: it needs write permission that a reader does not have, and if two
 * people open the same document at the same moment they both create a container and both replace the
 * same span of text, which merges into a document with two tables where there was one. Requiring
 * focus makes exactly one client — the one whose keyboard it is — responsible.
 *
 * ## Why it goes through a capability
 *
 * The editor can recognise a table; the table plugin owns `table@1` and can fill one. Neither imports
 * the other, so an editor still works with the table plugin uninstalled — the lookup returns
 * undefined and the pipes simply stay pipes.
 *
 * ## Why it scans text rather than the syntax tree
 *
 * It used to ask the parser for a `Table` node. The dialect has none any more (`dialect.ts`), which
 * is the whole point: nothing in the product *parses* pipe syntax into a document, so the only code
 * that may know about it is the code that gets rid of it.
 *
 * The scan itself lives in `@note/editor-model` (`tables.ts`) rather than here, because there turned
 * out to be a second place with the same question and no way to convert: the agent's answers, which
 * are markdown written by a model and rendered read-only. What this file still owns is everything
 * after the scan — the capability, the container, and the replacement — and the fenced ranges, which
 * it can answer better than a line scan because it is sitting inside a syntax tree.
 */
export function tableImport(ctx: ContainerContext, options: ContainerCommandOptions = {}): Extension {
    const into = options.containerId ?? ctx.containerId;
    let busy = false;

    return EditorView.updateListener.of((update) => {
        if (busy || !(update.docChanged || update.focusChanged) || !update.view.hasFocus) {
            return;
        }
        // Both, because they answer different questions. The permission is the context's, which for
        // a draft is the thread's; the editor is read-only when the draft itself may not be edited
        // (a mail somebody else is writing), and the pipes in that are not this client's to replace.
        if (update.state.readOnly || (ctx.permission.value !== "edit" && ctx.permission.value !== "admin")) {
            return;
        }
        if (!firstTable(update.state)) {
            return;
        }
        busy = true;
        void convertAll(ctx, into, update.view).finally(() => {
            busy = false;
        });
    });
}

export interface FoundTable {
    from: number;
    to: number;
    source: string;
}

/** Fenced code is not markdown. A `| --- |` in a code sample is the sample, not a table. */
function fencedRanges(state: EditorState): { from: number; to: number }[] {
    const ranges: { from: number; to: number }[] = [];
    syntaxTree(state).iterate({
        enter: (node) => {
            if (node.name === "FencedCode") {
                ranges.push({ from: node.from, to: node.to });
                return false;
            }
            return undefined;
        }
    });
    return ranges;
}

/** The first table in the document, if there is one. Positions are document offsets. */
export function firstTable(state: EditorState): FoundTable | null {
    return found(state)[0] ?? null;
}

function found(state: EditorState): MarkdownTable[] {
    return findMarkdownTables(state.doc.toString(), { skip: fencedRanges(state) });
}

/**
 * One table per pass, re-found after the await.
 *
 * Creating the container is asynchronous, and the document is live while it happens — a colleague's
 * keystroke three lines up moves every offset. Rather than mapping positions through changes that
 * may not have arrived yet, the document is scanned again and the table is matched by its text; if
 * it is gone or has changed, the conversion is abandoned rather than applied to the wrong span.
 */
async function convertAll(ctx: ContainerContext, into: string, view: EditorView): Promise<void> {
    // Each conversion is its own transaction, and the `docChanged` it raises arrives while this is
    // still running and is skipped by the busy flag. Looping here rather than waiting to be called
    // again is what converts a document with four tables in one pass instead of one.
    // Bounded so that a bug which fails to remove the table cannot spin forever.
    for (let converted = 0; converted < 100; converted++) {
        if (!(await convertOne(ctx, into, view))) {
            return;
        }
    }
}

async function convertOne(ctx: ContainerContext, into: string, view: EditorView): Promise<boolean> {
    const table = found(view.state)[0];
    if (!table) {
        return false;
    }

    const capability = await ctx.capabilities.get("table.fromCells");
    if (!capability) {
        return false;
    }

    const cells = tableCells(table);
    if (cells.length === 0) {
        return false;
    }

    let result: unknown;
    try {
        result = await capability.invoke({
            cells,
            // The capability runs against the container being written in, which is the ACL check as
            // well as the parent: a draft's table is the draft's, and goes when the draft does.
            containerId: into,
            parentId: into,
            title: cells[0]?.find((cell) => cell.trim() !== "")?.trim() || "Table",
            headerRow: true
        });
    } catch (error) {
        ctx.log.warn("a markdown table could not be converted", { error: String(error) });
        return false;
    }

    const containerId = (result as { containerId?: string } | null)?.containerId;
    if (!containerId) {
        return false;
    }

    const still = found(view.state)[0];
    if (!still || still.source !== table.source) {
        ctx.log.warn("the table moved while it was being converted; leaving it alone", {});
        return false;
    }

    view.dispatch({
        changes: {
            from: still.from,
            to: still.to,
            insert: encodeEmbed({ containerId, mode: "embed" })
        },
        userEvent: "input.table.import"
    });
    return true;
}
