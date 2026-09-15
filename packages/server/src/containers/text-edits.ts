/**
 * Changing part of a markdown body rather than all of it.
 *
 * Pure, so the rules can be tested without a document, and shared by the two writers that need them:
 * `ContentWriter.edit` (the agent's `edit_document`) and `ContentWriter.apply` in replace mode.
 *
 * **Why a whole rewrite is the wrong primitive.** A `LoroText` replaced by deleting every character
 * and inserting the new body is a document in which nothing survived: every collaborator's caret and
 * every undo anchor was attached to a character that no longer exists, the log grows by the size of
 * the page on every save (CLAUDE.md §3 — *bytes ever replaced* is the one unbounded term), and the
 * projection re-derives every section and code block as if the page were new. And the only way the
 * agent had to change a word was to send the whole page back, reconstructed from a projection that
 * had removed its markup — so an embed it never saw was an embed it deleted.
 *
 * Positions are UTF-16 code units, which is what a JS string indexes and what `LoroText.insert` and
 * `delete` take; Loro refuses a position inside a surrogate pair, which is why {@link minimalSplice}
 * never produces one.
 */

/** One change: the exact text to find, and what to put in its place. */
export interface TextEdit {
    find: string;
    replace: string;
    /** Every occurrence rather than exactly one. */
    all?: boolean;
}

/** A splice against the text as it stands when it is applied — the splices of a plan run in order. */
export interface Splice {
    at: number;
    remove: number;
    insert: string;
}

export type EditPlan =
    | {
          ok: true;
          splices: Splice[];
          /** The text after every edit. */
          result: string;
          /** Where the replacements ended up in {@link result}, for showing the model what it did. */
          changed: { from: number; to: number }[];
      }
    | { ok: false; error: string };

/**
 * Works out a list of edits against a text, all or nothing.
 *
 * Each edit is applied to the text the previous ones left, which is what a person reading the list
 * top to bottom expects. `find` must occur **exactly once** unless `all` is set: an edit that matched
 * the first of three identical lines would change something, and very possibly the wrong thing, while
 * reporting success. A failure names which edit and why, in a sentence the model can act on, and
 * nothing is applied.
 */
export function planEdits(source: string, edits: readonly TextEdit[]): EditPlan {
    let working = source;
    const splices: Splice[] = [];
    let changed: { from: number; to: number }[] = [];

    for (const [index, edit] of edits.entries()) {
        const label = edits.length > 1 ? `Edit ${index + 1} of ${edits.length}: ` : "";
        if (edit.find.length === 0) {
            return {
                ok: false,
                error: `${label}\`find\` is empty. To write into an empty document, or to add to the end of one, use edit_container with \`content\` or \`append\`.`
            };
        }
        const positions = occurrences(working, edit.find);
        if (positions.length === 0) {
            return { ok: false, error: `${label}${notFound(working, edit.find)}` };
        }
        if (positions.length > 1 && !edit.all) {
            const lines = positions.slice(0, 8).map((at) => lineAt(working, at));
            return {
                ok: false,
                error:
                    `${label}the text to find occurs ${positions.length} times (lines ${lines.join(", ")}${positions.length > 8 ? ", …" : ""}). ` +
                    "Include more of the surrounding text so that it matches once, or set `all` to change every one."
            };
        }

        let shift = 0;
        for (const found of positions) {
            const at = found + shift;
            splices.push({ at, remove: edit.find.length, insert: edit.replace });
            working = working.slice(0, at) + edit.replace + working.slice(at + edit.find.length);
            const delta = edit.replace.length - edit.find.length;
            // Ranges already recorded move with the text in front of them.
            changed = changed.map((range) =>
                range.from >= at + edit.find.length
                    ? { from: range.from + delta, to: range.to + delta }
                    : range.to <= at
                      ? range
                      : { from: Math.min(range.from, at), to: Math.max(at + edit.replace.length, range.to + delta) }
            );
            changed.push({ from: at, to: at + edit.replace.length });
            shift += delta;
        }
    }
    return { ok: true, splices, result: working, changed };
}

/**
 * The smallest single splice that turns `before` into `after`: the common beginning and end are left
 * where they are, and only what differs between them is deleted and inserted.
 *
 * Not a diff — one splice, not a minimal edit script — and deliberately so. It is what keeps a rewrite
 * that changed one paragraph from destroying every other paragraph's identity, and it costs two linear
 * scans. A rewrite that changed the first and last line is still, correctly, most of the text.
 */
export function minimalSplice(before: string, after: string): Splice {
    const limit = Math.min(before.length, after.length);
    let prefix = 0;
    while (prefix < limit && before.charCodeAt(prefix) === after.charCodeAt(prefix)) {
        prefix += 1;
    }
    // Never between the two halves of a surrogate pair: Loro refuses the position, and a splice there
    // would be half of an emoji.
    if (prefix > 0 && isHighSurrogate(before.charCodeAt(prefix - 1))) {
        prefix -= 1;
    }
    let suffix = 0;
    while (
        suffix < limit - prefix &&
        before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
    ) {
        suffix += 1;
    }
    if (suffix > 0 && isLowSurrogate(before.charCodeAt(before.length - suffix))) {
        suffix -= 1;
    }
    return {
        at: prefix,
        remove: before.length - prefix - suffix,
        insert: after.slice(prefix, after.length - suffix)
    };
}

/** 1-based line number of a position. */
export function lineAt(text: string, position: number): number {
    let line = 1;
    for (let index = text.indexOf("\n"); index !== -1 && index < position; index = text.indexOf("\n", index + 1)) {
        line += 1;
    }
    return line;
}

function occurrences(text: string, find: string): number[] {
    const found: number[] = [];
    for (let at = text.indexOf(find); at !== -1; at = text.indexOf(find, at + find.length)) {
        found.push(at);
    }
    return found;
}

/**
 * Why a `find` matched nothing, as specifically as can be said.
 *
 * The three mistakes a model makes are all recognisable: it copied the line numbers `read_document`
 * shows, it copied the text from `read_container` (which has no markup), or it retyped a line with
 * different whitespace. Naming the one it made is the difference between a corrected second call and
 * a model that gives up and rewrites the whole page.
 */
function notFound(text: string, find: string): string {
    if (/^\s*\d+\s*[|│]/m.test(find)) {
        return "the text to find is not in the document. It looks like it includes the line numbers read_document shows — those are not part of the text; leave them out.";
    }
    const squash = (value: string): string => value.replace(/\s+/g, " ").trim();
    if (squash(find) && squash(text).includes(squash(find))) {
        return "the text to find is not in the document exactly as written, although it is if spaces and line breaks are ignored. Copy it from read_document exactly, including its whitespace.";
    }
    return "the text to find is not in the document. It must match the markdown source exactly, markup and embeds included — read it with read_document (not read_container, which strips the markup) and copy the text from there.";
}

function isHighSurrogate(code: number): boolean {
    return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
    return code >= 0xdc00 && code <= 0xdfff;
}
