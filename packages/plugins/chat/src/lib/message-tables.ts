import { logger, platform } from "./context.js";
import { setMessageBody } from "./message-documents.js";
import { documentText } from "@note/editor-document";
import { encodeEmbed, findMarkdownTables, tableCells } from "@note/editor-model";

/**
 * Turns the markdown tables a model wrote into real tables, in the document a message was written
 * into (ADR 0009, ADR 0001).
 *
 * A table is a container in this product, and `| a | b |` is an import format — the thing that arrives
 * when somebody pastes from a browser, or when a language model answers "compare these three". The
 * document plugin already converts one the moment a person opens the page it is on
 * (`table-import.ts`), and a message is a page now, so that path covers it eventually. This is the
 * same conversion done *when the answer lands*, so the conversation shows a table rather than a wall
 * of pipes that becomes a table the first time somebody opens it.
 *
 * The conversion is the platform's rather than the plugin's for the same reason the drop of a file on
 * the sidebar is: it goes through `table.fromCells` (§2.5), so the shell never imports the table
 * plugin, and an instance without that plugin installed simply keeps the pipes.
 *
 * ## One client does this
 *
 * Called by the session that **owns the turn** — the window that asked the question. Every window of
 * that user sees the answer, and two of them replacing the same range of one `LoroText` would produce
 * two table containers and a merge nobody can read. The window that sent the prompt is exactly one,
 * and if it is gone before the turn lands, the document plugin's own importer picks the table up the
 * next time anybody opens the message.
 */

/** A bound on one pass, so a bug that fails to replace a table cannot spin. */
const maxTables = 20;

/**
 * Turns the markdown tables in a settled message's document into table containers, a bounded number
 * per message. Failures are logged and swallowed.
 */
export async function importMessageTables(documentId: string): Promise<void> {
    try {
        // The lease is the platform's: `ctx.document` ties it to this plugin's activation and gives
        // it back when the bundle is unloaded, which is why nothing here has to remember to.
        const handle = await platform().document(documentId);
        await handle.ready;
        const text = documentText(handle.doc);
        let converted = 0;
        for (; converted < maxTables; converted += 1) {
            if (!(await convertFirst(documentId, text))) {
                break;
            }
            // Committed per table rather than at the end: a commit is what the document layer sends
            // on, and it is what reaches the server and the other windows.
            handle.doc.commit();
        }
        // The transcript renders the page, and this window has just rewritten it. Telling the cache
        // directly is what makes the table appear now rather than after the flush and a re-read.
        //
        // **Only when it did rewrite it.** `ready` is the subscription being answered, not the page's
        // text having arrived, so a document with no table in it can read as empty here — and writing
        // that `""` into the cache is what emptied the prompt's bubble the moment every turn settled:
        // `messageBody(...) ?? content` does not fall back from an empty string, and nothing re-reads
        // a body the cache already holds until the page is reloaded.
        if (converted > 0) {
            setMessageBody(documentId, text.toString());
        }
    } catch (error) {
        // Not surfaced to the person — the answer is on screen either way, and the editor's importer
        // gets it when the page is opened — but a warning and not a debug line: pipes left in a reply
        // were reported as "tables are not supported", and nothing in the console said why.
        logger.warn(`could not import a table from the message ${documentId}`, error);
    }
}

async function convertFirst(documentId: string, text: ReturnType<typeof documentText>): Promise<boolean> {
    const [table] = findMarkdownTables(text.toString());
    if (!table) {
        return false;
    }
    const capability = await platform().capabilities.get("table.fromCells");
    if (!capability) {
        // No table plugin on this instance. The pipes stay pipes, which is what they were.
        return false;
    }
    const cells = tableCells(table);
    const result = (await capability
        .invoke({
            cells,
            // Which container the provider runs against. The shell is not a rendered instance, so it has
            // no container of its own and has to name one in the arguments (`lib/capabilities.ts`); the
            // page the table is being written into is the honest answer, and it is also the ACL check.
            containerId: documentId,
            // Inside the message, so the table is part of the page it was written in rather than loose in
            // the tree — the same rule the slash command follows.
            parentId: documentId,
            title: cells[0]?.find((cell) => cell.trim() !== "")?.trim() || "Table",
            headerRow: true
        })
        .catch((error: unknown) => {
            // A capability that refuses — no permission, a plugin mid-reload — leaves the pipes as
            // they are, which is exactly what an instance without the table plugin gets.
            logger.warn(`table.fromCells refused a table in ${documentId}`, error);
            return null;
        })) as { containerId?: string } | null;
    const containerId = result?.containerId;
    if (!containerId) {
        return false;
    }

    // Re-found after the await, and matched by its text: creating the container is asynchronous, and
    // anything may have edited the document in the meantime. A conversion applied to the wrong range
    // would eat somebody's sentence, so a table that has moved is abandoned rather than guessed at.
    const [still] = findMarkdownTables(text.toString());
    if (!still || still.source !== table.source) {
        logger.debug("a table moved while it was being imported; leaving it alone", documentId);
        return false;
    }
    text.delete(still.from, still.to - still.from);
    text.insert(still.from, encodeEmbed({ containerId, mode: "embed" }));
    return true;
}
