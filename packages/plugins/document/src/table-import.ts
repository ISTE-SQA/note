import { syntaxTree } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { encodeEmbed } from "@note/editor-model";
import type { ContainerContext } from "@note/plugin-api";

/**
 * Markdown tables, converted into table containers on arrival (§2.5, §7.1).
 *
 * A table is a container now, so a `| a | b |` in the source is not a table — it is an *import
 * format*, the thing that arrives when someone pastes from a browser, from Word, or from a document
 * written before the container type existed. It is turned into the real thing and then it is gone.
 *
 * ## Why this is not automatic on load
 *
 * It runs only when this client has the document focused and may edit it. Converting on open looks
 * tidier and is wrong twice over: it needs write permission that a reader does not have, and if two
 * people open the same document at the same moment they both create a container and both replace the
 * same span of text, which merges into a document with two tables where there was one. Requiring
 * focus makes exactly one client — the one whose keyboard it is — responsible.
 *
 * ## Why it goes through a capability
 *
 * This plugin owns markdown and can recognise a table; the table plugin owns `table@1` and can fill
 * one. Neither imports the other, so a document still opens with the table plugin uninstalled — the
 * lookup returns undefined and the markdown table simply stays markdown.
 */
export function tableImport(ctx: ContainerContext): Extension {
    let busy = false;

    return EditorView.updateListener.of((update) => {
        if (busy || !(update.docChanged || update.focusChanged) || !update.view.hasFocus) {
            return;
        }
        if (ctx.permission.value !== "edit" && ctx.permission.value !== "admin") {
            return;
        }
        if (!firstTable(update.view)) {
            return;
        }
        busy = true;
        void convertAll(ctx, update.view).finally(() => {
            busy = false;
        });
    });
}

interface FoundTable {
    from: number;
    to: number;
    source: string;
}

function firstTable(view: EditorView): FoundTable | null {
    let found: FoundTable | null = null;
    syntaxTree(view.state).iterate({
        enter: (node) => {
            if (found) {
                return false;
            }
            if (node.name === "Table") {
                found = { from: node.from, to: node.to, source: view.state.doc.sliceString(node.from, node.to) };
                return false;
            }
            return undefined;
        }
    });
    return found;
}

/**
 * One table per pass, re-found after the await.
 *
 * Creating the container is asynchronous, and the document is live while it happens — a colleague's
 * keystroke three lines up moves every offset. Rather than mapping positions through changes that
 * may not have arrived yet, the tree is walked again and the table is matched by its text; if it is
 * gone or has changed, the conversion is abandoned rather than applied to the wrong span.
 */
async function convertAll(ctx: ContainerContext, view: EditorView): Promise<void> {
    // Each conversion is its own transaction, and the `docChanged` it raises arrives while this is
    // still running and is skipped by the busy flag. Looping here rather than waiting to be called
    // again is what converts a document with four tables in one pass instead of one.
    // Bounded so that a bug which fails to remove the table cannot spin forever.
    for (let converted = 0; converted < 100; converted++) {
        if (!(await convertOne(ctx, view))) {
            return;
        }
    }
}

async function convertOne(ctx: ContainerContext, view: EditorView): Promise<boolean> {
    const table = firstTable(view);
    if (!table) {
        return false;
    }

    const capability = await ctx.capabilities.get("table.fromCells");
    if (!capability) {
        return false;
    }

    const cells = markdownTableCells(table.source);
    if (cells.length === 0) {
        return false;
    }

    let result: unknown;
    try {
        result = await capability.invoke({
            cells,
            parentId: ctx.containerId,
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

    const still = firstTable(view);
    if (!still || still.source !== table.source) {
        ctx.log.warn("the table moved while it was being converted; leaving it alone", {});
        return false;
    }

    view.dispatch({
        changes: { from: still.from, to: still.to, insert: encodeEmbed({ containerId, mode: "embed" }) },
        userEvent: "input.table.import"
    });
    return true;
}

/**
 * The cells of a GFM table, unescaped, with the `| --- |` delimiter row dropped.
 *
 * This is the only place a pipe is ever special, and it is the last: after this the text lives in a
 * cell of its own where `|` is a character like any other.
 */
export function markdownTableCells(source: string): string[][] {
    const rows: string[][] = [];
    for (const line of source.split("\n")) {
        if (line.trim() === "") {
            continue;
        }
        // `| :--- | ---: |` carries alignment, not content.
        if (/^[\s|:-]+$/.test(line) && line.includes("-")) {
            continue;
        }
        rows.push(splitRow(line));
    }
    return rows;
}

function splitRow(line: string): string[] {
    const cells: string[] = [];
    let current = "";
    let index = line.startsWith("|") ? 1 : 0;
    for (; index < line.length; index++) {
        const char = line[index];
        if (char === "\\" && line[index + 1] === "|") {
            current += "|";
            index++;
        } else if (char === "|") {
            cells.push(current.trim());
            current = "";
        } else {
            current += char;
        }
    }
    if (current.trim() !== "" || cells.length === 0) {
        cells.push(current.trim());
    }
    return cells;
}
