import type { Container } from "@note/protocol";
import type { PluginContext } from "./context.js";

/**
 * The prose of a record, as a **document underneath it** (ADR 0021).
 *
 * A calendar event and a literature source are configuration — a start, an end, a citation key —
 * and ADR 0021 is still right about that. But each of them has exactly one field that is not: the
 * event's notes and the source's comment, which are the place a person writes *about* the thing. As
 * a `<textarea>` they could hold plain characters and nothing else: no headings, no task list, and
 * above all no embed, so "the agenda for this meeting" and "the figure I want from this paper" had
 * to live somewhere else and be found again by hand.
 *
 * So the prose is a `document` container filed under the record. Not a second CRDT bolted onto the
 * record — that is the option ADR 0021 rejected, and rejected correctly — but an ordinary document,
 * of the type the platform already searches, projects, versions and lets two people type into. It
 * gets the whole editor for free through `ui.embed(id, element, { mode: "full" })`, embeds included,
 * and it appears in the tree, which is where a person looks for a page they have written.
 *
 * **It exists only once there is something in it.** A record whose prose has never been written has
 * no child and no row in the tree; the document is created by the first click on "Add notes", and
 * {@link dropEmptyProse} takes it away again if nothing was typed. That is what keeps a calendar
 * from growing an empty document per appointment.
 */

/** `document@1` is one text container, and this is its name (ADR 0001). */
export const DOCUMENT_CONTENT = "content";

/** What a prose document is created as. Named once, because both ends of the rule must agree. */
export const PROSE_TYPE = "document";

export interface ProseOptions {
    /** The record the prose belongs to — the event, the source. */
    containerId: string;
    /** What it is called in the tree: "Notes", "Comment". */
    title: string;
    /**
     * The id the record last recorded, from its own `config`.
     *
     * A pointer rather than a search of the children, because a record may hold documents nobody
     * meant as its prose — a paper with three pages of working notes filed under it — and "the first
     * document under here" would pick one of them at random the day somebody adds a second.
     */
    knownId?: string;
}

/** The prose document of a record, or undefined when nobody has written any. */
export async function findProse(ctx: PluginContext, options: ProseOptions): Promise<Container | undefined> {
    if (!options.knownId) {
        return undefined;
    }
    try {
        const container = await ctx.containers.get(options.knownId);
        // A pointer at something that is no longer a document — deleted and its id reused, or moved
        // out from under this record — is a pointer to drop rather than a thing to mount.
        return container.type === PROSE_TYPE && container.parentId === options.containerId ? container : undefined;
    } catch {
        return undefined;
    }
}

/**
 * The prose document, made if it is not there yet.
 *
 * `seed` is the plain-text field this replaces: an event mirrored from an invitation, or one written
 * before the notes were a document, has its old `config.notes` carried into the new page rather than
 * silently left behind in a field nothing draws any more. The caller clears that field afterwards,
 * once it knows the write went through.
 */
export async function createProse(ctx: PluginContext, options: ProseOptions & { seed?: string }): Promise<Container> {
    const container = await ctx.containers.create({
        type: PROSE_TYPE,
        parentId: options.containerId,
        title: options.title
    });
    const seed = options.seed?.trim();
    if (seed) {
        const handle = await ctx.document(container.id);
        await handle.ready;
        handle.doc.getText(DOCUMENT_CONTENT).insert(0, seed);
        handle.doc.commit();
    }
    return container;
}

/**
 * Adds markdown to the end of a prose document, after a blank line.
 *
 * What carries an old plain-text field into a page that already exists — the agent may still write
 * `notes` on an event whose notes have become a document, and the alternative to appending it is a
 * value stored where nothing on screen draws it.
 */
export async function appendProse(ctx: PluginContext, containerId: string, markdown: string): Promise<void> {
    const addition = markdown.trim();
    if (!addition) {
        return;
    }
    const handle = await ctx.document(containerId);
    await handle.ready;
    const text = handle.doc.getText(DOCUMENT_CONTENT);
    const existing = text.toString();
    text.insert(existing.length, existing.trim() ? `\n\n${addition}` : addition);
    handle.doc.commit();
}

/** The markdown in a prose document. Empty for one that will not open, which reads the same. */
export async function proseText(ctx: PluginContext, containerId: string): Promise<string> {
    try {
        const handle = await ctx.document(containerId);
        await handle.ready;
        return handle.doc.getText(DOCUMENT_CONTENT).toString();
    } catch {
        return "";
    }
}

/**
 * Removes a prose document that was opened and never written in, and answers whether it went.
 *
 * Called when the record's view closes. Without it, clicking "Add notes" on an appointment and
 * changing your mind leaves an untitled empty page in the tree for ever, and a calendar accumulates
 * one per event somebody glanced at.
 *
 * It refuses to remove a document with **children**, whatever its text says: an embed inserted into
 * the notes creates its container underneath them, and a page holding a table nobody has typed into
 * is still a page holding a table.
 */
export async function dropEmptyProse(ctx: PluginContext, container: Container): Promise<boolean> {
    try {
        if ((await proseText(ctx, container.id)).trim()) {
            return false;
        }
        const children = await ctx.containers.children(container.id, { limit: 1 });
        if (children.items.length > 0) {
            return false;
        }
        await ctx.containers.remove(container.id);
        return true;
    } catch {
        // A document that could not be read or could not be removed stays. It is one empty page in a
        // tree, and guessing about it is how a note somebody did write gets deleted.
        return false;
    }
}
