import { documentSections, findEmbeds, flattenSections } from "@note/editor-model";
import type { Container } from "@note/protocol";
import { lineAt, type TextEdit } from "../../containers/text-edits.js";
import { asNumber, maxTextChars, named, requireId } from "./helpers.js";
import type { Operation, OperationContext, OperationDeps, OperationResult } from "./registry.js";

/**
 * Reading and changing a markdown document **as markdown** (ADR 0159).
 *
 * `read_container` answers with a container's *text*, and for a document that is the plain-text
 * projection: headings without their `#`, links without their targets, and embeds not at all. That is
 * the right thing to search and to summarise, and it made editing impossible. Asked to change the mode
 * of an embed, a model reported — correctly — that it could not see the embed syntax in what it had
 * read; and `edit_container`'s only way to change a document was `content`, the whole body, which it
 * would have had to reconstruct from the text that had lost the markup. Every embed, table and link it
 * never saw would have been deleted by the edit that was meant to change one of them.
 *
 * So there are two more doors, and they are narrow on purpose:
 *
 *  - **`read_document`** is the source, verbatim, with line numbers beside it, the headings as an
 *    outline and every embed named — what an embed *is* is otherwise a uuid.
 *  - **`edit_document`** replaces exact text with other text, in place, all or nothing. The model
 *    copies what it saw and says what it should become, which is the one form of edit a model does
 *    reliably; line-number edits go stale after the first one and a whole rewrite loses what it did
 *    not look at.
 *
 * Both work on every type whose content is `document@1` — a document, a mail or chat draft, a
 * mirrored message (read-only in practice, because `edit` is refused on those) — because that is what
 * `ContentWriter` can write.
 */

/** How many headings and embeds a read lists before saying there are more. */
const maxListed = 60;

/** The container, checked for the grade asked for and for a body this can read as markdown. */
async function markdownContainer(
    deps: OperationDeps,
    ctx: OperationContext,
    containerId: string,
    grade: "view" | "edit"
): Promise<Container> {
    await deps.acl.require(ctx.userId, containerId, grade);
    const container = await deps.containers.get(ctx.userId, containerId);
    if (!(await deps.content.writable(container.type))) {
        throw new Error(
            `"${container.title}" is a ${container.type}, and its content is not a markdown document. ` +
                (grade === "view"
                    ? "Use read_container for its text."
                    : "Use edit_container with the fields that type accepts.")
        );
    }
    return container;
}

/** The two markdown-source operations: `read_document` and `edit_document`. */
export function documentOperations(deps: OperationDeps): Operation[] {
    return [readDocumentOperation(deps), editDocumentOperation(deps)];
}

/** The machine-readable half of a `read_document` answer: the lines shown, and where they sit. */
const readDocumentResult: Record<string, unknown> = {
    type: "object",
    properties: {
        containerId: { type: "string" },
        type: { type: "string" },
        title: { type: "string" },
        source: { type: "string" },
        fromLine: { type: "integer" },
        toLine: { type: "integer" },
        lines: { type: "integer" }
    }
};

/** The arguments of `read_document`: which container, and optionally which lines. */
const readDocumentArgs: Record<string, unknown> = {
    type: "object",
    properties: {
        containerId: { type: "string" },
        fromLine: { type: "integer", minimum: 1, description: "First line to show. Default 1." },
        toLine: { type: "integer", minimum: 1, description: "Last line to show. Default: the end." }
    },
    required: ["containerId"]
};

/** What `read_document` tells the model it does, and that it is the door to read before editing. */
const readDocumentDescription =
    "Read a markdown document's source exactly as stored — markup, links and embeds included — " +
    "with line numbers, its headings and the containers it embeds. Use this, not read_container, " +
    "before changing part of a document with edit_document. Works for every container whose " +
    "body is markdown: documents, mail and chat drafts. Long documents are paged by line.";

/** `read_document`: the markdown source verbatim, numbered and paged by line, with its outline and embeds. */
function readDocumentOperation(deps: OperationDeps): Operation {
    return {
        name: "read_document",
        label: "Read document source",
        risk: "read",
        description: readDocumentDescription,
        args: readDocumentArgs,
        result: readDocumentResult,
        async run(ctx, args) {
            const containerId = requireId(args.containerId);
            const container = await markdownContainer(deps, ctx, containerId, "view");
            const source = await deps.content.source(containerId);
            const heading = `# ${container.title || "(untitled)"} (${container.type}, id ${containerId})`;

            if (source.trim() === "") {
                return emptyDocumentAnswer(containerId, container, source, heading);
            }

            const lines = source.split("\n");
            const first = Math.min(Math.max(1, Math.floor(asNumber(args.fromLine, 1))), lines.length);
            const last = Math.min(Math.max(first, Math.floor(asNumber(args.toLine, lines.length))), lines.length);
            const { shown, through } = numberedLines(lines, first, last);
            const outline = outlineOf(source);
            const embedded = await embedsOf(deps, ctx, source);

            const parts = preambleParts(
                `${heading} — ${lines.length} line${lines.length === 1 ? "" : "s"}, showing ${first}–${through}`,
                outline,
                embedded
            );
            parts.push(shown.join("\n"));
            const more = pagingNote(through, last, lines.length);
            if (more) {
                parts.push(more);
            }

            return {
                summary: `${container.title || "(untitled)"} — lines ${first}–${through} of ${lines.length}`,
                detail: parts.join("\n\n"),
                value: {
                    containerId,
                    type: container.type,
                    title: container.title,
                    source: lines.slice(first - 1, through).join("\n"),
                    fromLine: first,
                    toLine: through,
                    lines: lines.length
                }
            };
        }
    };
}

/**
 * `read_document`'s answer for a document with nothing in it: no lines to number, and the door that
 * writes a first body.
 */
function emptyDocumentAnswer(
    containerId: string,
    container: Container,
    source: string,
    heading: string
): OperationResult {
    return {
        summary: `${container.title || "(untitled)"} — empty`,
        detail: `${heading}\n\nThe document is empty. Write its body with edit_container's \`content\`.`,
        value: {
            containerId,
            type: container.type,
            title: container.title,
            source,
            fromLine: 1,
            toLine: 0,
            lines: 0
        }
    };
}

/**
 * What `read_document` says before the numbered lines: the title line, how to read and edit them,
 * and the outline and embeds when there are any. A fresh list, for the caller to go on adding to.
 */
function preambleParts(titleLine: string, outline: string[], embedded: string[]): string[] {
    const parts = [
        titleLine,
        "The markdown source, exactly as stored. The numbers before `│` are not part of the text. To change " +
            "part of it, call edit_document with the exact text to replace, copied from here without the numbers."
    ];
    if (outline.length > 0) {
        parts.push(`Headings:\n${outline.join("\n")}`);
    }
    if (embedded.length > 0) {
        parts.push(
            "Embedded containers (`!embed[id]{options}` on a line of its own draws that container in the page):\n" +
                embedded.join("\n")
        );
    }
    return parts;
}

/** What `edit_document` tells the model it does: exact text for exact text, in order, all or nothing. */
const editDocumentDescription =
    "Change part of a markdown document in place. Each edit replaces the exact text `find` with " +
    "`replace`; `find` must be copied from read_document's source — markup and embed syntax " +
    "included, line numbers left out — and must occur exactly once unless `all` is true. Edits " +
    "apply in order, and if one does not match nothing is changed. An empty `replace` deletes; " +
    "to insert, include a neighbouring line in both. Prefer this to edit_container's `content`, " +
    "which rewrites the whole document and loses whatever you did not copy back.";

/** The arguments of `edit_document`: which document, and one to fifty `{ find, replace, all }` edits. */
const editDocumentArgs: Record<string, unknown> = {
    type: "object",
    properties: {
        containerId: { type: "string" },
        edits: {
            type: "array",
            minItems: 1,
            maxItems: 50,
            items: {
                type: "object",
                properties: {
                    find: { type: "string", description: "Exact text in the source." },
                    replace: { type: "string", description: "What it becomes." },
                    all: { type: "boolean", description: "Replace every occurrence. Default false." }
                },
                required: ["find", "replace"]
            }
        }
    },
    required: ["containerId", "edits"]
};

/** The machine-readable half of an `edit_document` answer: how many passages changed. */
const editDocumentResult: Record<string, unknown> = {
    type: "object",
    properties: { containerId: { type: "string" }, edits: { type: "integer" } }
};

/** `edit_document`: exact find/replace edits applied all or nothing, answered with the lines as they now read. */
function editDocumentOperation(deps: OperationDeps): Operation {
    return {
        name: "edit_document",
        label: "Edit part of a document",
        risk: "write",
        description: editDocumentDescription,
        args: editDocumentArgs,
        result: editDocumentResult,
        async describe(ctx, args) {
            const containerId = String(args.containerId ?? "");
            const count = Array.isArray(args.edits) ? args.edits.length : 0;
            // cosmetic: an unnamed document in the approval sentence; `run` meets and reports the real failure
            const container = await deps.containers.get(ctx.userId, containerId).catch(() => undefined);
            return `Change ${count === 1 ? "a passage" : `${count} passages`} in ${named(container?.title ?? "")}`;
        },
        async run(ctx, args) {
            const containerId = requireId(args.containerId);
            const edits = readEdits(args.edits);
            const container = await markdownContainer(deps, ctx, containerId, "edit");
            const { result, changed } = await deps.content.edit(containerId, edits, { assistantFor: ctx.userId });

            const excerpt = changedExcerpt(result, changed);

            return {
                summary: `changed ${changed.length === 1 ? "a passage" : `${changed.length} passages`} in ${named(container.title)}`,
                detail:
                    `Changed ${changed.length} passage${changed.length === 1 ? "" : "s"} in "${container.title}". ` +
                    `Those lines now read:\n\n${excerpt.join("\n")}`,
                value: { containerId, edits: changed.length }
            };
        }
    };
}

/**
 * The numbered lines `first`…`last`, stopped at the character budget rather than mid-line: a line cut
 * in half is a `find` that can never match. `through` is the last line that fitted.
 */
function numberedLines(lines: string[], first: number, last: number): { shown: string[]; through: number } {
    const width = String(last).length;
    const shown: string[] = [];
    let spent = 0;
    let through = first - 1;
    for (let number = first; number <= last; number += 1) {
        const line = `${String(number).padStart(width)}│ ${lines[number - 1]}`;
        if (shown.length > 0 && spent + line.length > maxTextChars) {
            break;
        }
        shown.push(line);
        spent += line.length + 1;
        through = number;
    }
    return { shown, through };
}

/** What follows the shown lines, if anything does: the budget's cut, or the rest of the document. */
function pagingNote(through: number, last: number, total: number): string | undefined {
    if (through < last) {
        return `[lines ${through + 1}–${last} not shown: call read_document again with fromLine ${through + 1}]`;
    } else if (last < total) {
        return `[the document continues to line ${total}]`;
    }
    return undefined;
}

/** The document's headings, one line each with the line they start on. */
function outlineOf(source: string): string[] {
    return flattenSections(documentSections(source))
        .slice(0, maxListed)
        .map((section) => `- line ${lineAt(source, section.from)}: ${"#".repeat(section.level)} ${section.title}`);
}

/**
 * Every embed in the source, with the title and type of what it draws — what an embed *is* is
 * otherwise a uuid. Looked up as the reader, one container at a time; one they cannot open is said so.
 */
async function embedsOf(deps: OperationDeps, ctx: OperationContext, source: string): Promise<string[]> {
    const embeds = findEmbeds(source).slice(0, maxListed);
    const titles = new Map<string, string>();
    for (const id of new Set(embeds.map((embed) => embed.ref.containerId))) {
        titles.set(
            id,
            await deps.containers
                .get(ctx.userId, id)
                .then((target) => `"${target.title || "(untitled)"}" (${target.type})`)
                .catch(() => "a container you cannot open, or one that has been deleted")
        );
    }
    return embeds.map(
        (embed) =>
            `- line ${lineAt(source, embed.from)}: ${source.slice(embed.from, embed.to)} — ${titles.get(embed.ref.containerId)}`
    );
}

/**
 * What the changed lines say now, numbered as read_document numbers them, so the model can see the
 * edit landed where it meant — and has the new text if it edits again. A line of context either side,
 * at most 80 lines, and `…` where the excerpt skips.
 */
function changedExcerpt(result: string, changed: { from: number; to: number }[]): string[] {
    const lines = result.split("\n");
    const wanted = new Set<number>();
    for (const range of changed) {
        const start = lineAt(result, range.from);
        const end = lineAt(result, Math.max(range.from, range.to - 1));
        for (let line = Math.max(1, start - 1); line <= Math.min(lines.length, end + 1); line += 1) {
            wanted.add(line);
        }
    }
    const numbers = [...wanted].sort((a, b) => a - b).slice(0, 80);
    const width = String(numbers.at(-1) ?? 1).length;
    const excerpt: string[] = [];
    numbers.forEach((line, index) => {
        if (index > 0 && line !== numbers[index - 1]! + 1) {
            excerpt.push("…");
        }
        excerpt.push(`${String(line).padStart(width)}│ ${lines[line - 1]}`);
    });
    return excerpt;
}

/** The model's edit list, checked: a malformed entry is a sentence, not a crash. */
function readEdits(value: unknown): TextEdit[] {
    if (!Array.isArray(value) || value.length === 0) {
        throw new Error("`edits` must be a list of { find, replace } objects, with at least one.");
    }
    if (value.length > 50) {
        throw new Error("At most 50 edits in one call. Split the rest into another.");
    }
    return value.map((entry, index) => {
        const edit = (entry ?? {}) as Record<string, unknown>;
        if (typeof edit.find !== "string" || typeof edit.replace !== "string") {
            throw new Error(`Edit ${index + 1} needs \`find\` and \`replace\`, both strings.`);
        }
        return { find: edit.find, replace: edit.replace, all: edit.all === true };
    });
}
