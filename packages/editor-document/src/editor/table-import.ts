import type { ContainerCommandOptions } from "./containers.js";
import { amendsStep, loroChanges } from "./crdt.js";
import { syntaxTree } from "@codemirror/language";
import type { EditorState, Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { encodeEmbed, findMarkdownTables, tableCells, type MarkdownTable } from "@note/editor-model";
import type { CapabilityHandle, ContainerContext } from "@note/plugin-api";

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
    const declined = new Set<string>();
    let busy = false;

    return EditorView.updateListener.of((update) => {
        // Pipes an undo or a redo brought back are pipes the person asked for, like a word Ctrl-Z
        // took back from autocorrect. Converting them again was a loop with a server round trip in
        // it: each undo made a new container, and the redo stack was gone before the next keypress.
        // They stay pipes until somebody edits them, which changes their text and so their key.
        if (update.transactions.some((transaction) => transaction.annotation(loroChanges) === "undo")) {
            for (const table of found(update.state)) {
                declined.add(table.source);
            }
            return;
        }
        if (busy || !(update.docChanged || update.focusChanged) || !update.view.hasFocus) {
            return;
        }
        // Both, because they answer different questions. The permission is the context's, which for
        // a draft is the thread's; the editor is read-only when the draft itself may not be edited
        // (a mail somebody else is writing), and the pipes in that are not this client's to replace.
        if (update.state.readOnly || (ctx.permission.value !== "edit" && ctx.permission.value !== "admin")) {
            return;
        }
        const tables = found(update.state);
        // Forgotten once they are gone, so the same table pasted again later is a table again.
        for (const source of declined) {
            if (!tables.some((table) => table.source === source)) {
                declined.delete(source);
            }
        }
        if (!tables.some((table) => !declined.has(table.source))) {
            return;
        }
        // A table that arrived by this person's own edit — a paste, the last `|` typed — is part of
        // that edit, and becoming a container finishes it rather than being a step of its own. One
        // found on focus in an older document, or written by somebody else, has no edit to finish.
        const amend = update.transactions.some(
            (transaction) => transaction.docChanged && transaction.annotation(loroChanges) === undefined
        );
        busy = true;
        void convertAll(ctx, into, update.view, declined, amend).finally(() => {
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
 * How many tables are being made at once: as many as the socket takes, which answers `busy` beyond
 * sixteen in flight. A table is one request since ADR 0223, so this is sixteen tables, and a call
 * refused as busy still goes over `fetch` rather than failing.
 */
const concurrency = 16;

/**
 * Every table in the document, made at once and put in with one transaction, re-found after the await.
 *
 * It was one table per pass, each waiting for the last and each its own transaction — thirteen
 * round trips and thirteen redraws of the page for a document with thirteen tables, which took
 * twelve seconds, and thirteen steps on the undo stack for what was one paste.
 *
 * Creating the containers is asynchronous, and the document is live while it happens — a colleague's
 * keystroke three lines up moves every offset. Rather than mapping positions through changes that
 * may not have arrived yet, the document is scanned again and each table is matched by its text; one
 * that is gone or has changed is left alone rather than replaced at the wrong span.
 */
async function convertAll(
    ctx: ContainerContext,
    into: string,
    view: EditorView,
    declined: ReadonlySet<string>,
    amend: boolean
): Promise<void> {
    // Looping rather than waiting to be called again catches a table that arrived during the await,
    // which the busy flag kept the listener from seeing. Bounded so that a bug which fails to remove a
    // table cannot spin forever.
    for (let round = 0; round < 10; round++) {
        const tables = found(view.state).filter((table) => !declined.has(table.source));
        if (tables.length === 0) {
            return;
        }
        const capability = await ctx.capabilities.get("table.fromCells");
        if (!capability) {
            return;
        }
        const made = await eachLimited(tables, concurrency, (table) => create(ctx, into, capability, table));

        // Matched by text, in order, so two identical tables each get a container of their own.
        const waiting = new Map<string, string[]>();
        for (const [index, table] of tables.entries()) {
            const containerId = made[index];
            if (containerId) {
                waiting.set(table.source, [...(waiting.get(table.source) ?? []), containerId]);
            }
        }
        const changes = found(view.state).flatMap((table) => {
            const containerId = waiting.get(table.source)?.shift();
            return containerId
                ? [{ from: table.from, to: table.to, insert: encodeEmbed({ containerId, mode: "embed" }) }]
                : [];
        });
        const lost = [...waiting.values()].reduce((sum, ids) => sum + ids.length, 0);
        if (lost > 0) {
            ctx.log.warn("a table changed while it was being converted; leaving it alone", { tables: lost });
        }
        if (changes.length === 0) {
            return;
        }
        view.dispatch({
            changes,
            userEvent: "input.table.import",
            annotations: amendsStep.of(amend)
        });
        // Whatever failed is still there, and the next round would only fail at it again.
        if (made.some((containerId) => containerId === undefined)) {
            return;
        }
    }
}

/** One table's container, or `undefined` when it could not be made and the pipes should stay. */
async function create(
    ctx: ContainerContext,
    into: string,
    capability: CapabilityHandle,
    table: MarkdownTable
): Promise<string | undefined> {
    const cells = tableCells(table);
    if (cells.length === 0) {
        return undefined;
    }
    try {
        const result = await capability.invoke({
            cells,
            // The capability runs against the container being written in, which is the ACL check as
            // well as the parent: a draft's table is the draft's, and goes when the draft does.
            containerId: into,
            parentId: into,
            title: cells[0]?.find((cell) => cell.trim() !== "")?.trim() || "Table",
            headerRow: true
        });
        return (result as { containerId?: string } | null)?.containerId ?? undefined;
    } catch (error) {
        ctx.log.warn("a markdown table could not be converted", { error: String(error) });
        return undefined;
    }
}

/** `run` over every item with at most `limit` in flight, answers in the items' order. */
async function eachLimited<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = [];
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < items.length) {
            const index = next++;
            results[index] = await run(items[index]!);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}
