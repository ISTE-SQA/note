/**
 * Turning what somebody wrote in the document editor into what RocketChat can carry (§7.7).
 *
 * The composer is the platform's editor, so a message is written in the platform's markdown — which
 * is a superset of RocketChat's in two ways that matter:
 *
 * - **the syntax differs.** RocketChat's own dialect is `*bold*`, `_italic_`, `~strike~`; markdown's
 *   is `**bold**`, `*italic*`, `~~strike~~`. Posted unconverted, a reply reads as literal asterisks in
 *   every RocketChat client there is, which is what this file exists to prevent.
 * - **some things are not text at all.** A container embedded in a message — a table, a diagram, a
 *   document — has nothing to become in a chat message. §7.7 answers that: it is *rendered* and sent
 *   as an attachment (D13), with a link back to the thing itself, because the copy in the chat is a
 *   record of what was sent and the container is where the work continues. That half is the editor's
 *   now (`exportEmbeds`), because a mail reply needs exactly the same thing; what is left here is the
 *   part that is about RocketChat.
 *
 * Everything here is pure and everything here is tested. The conversion is exactly the kind of code
 * that looks right and is wrong on the third example.
 */

/**
 * Markdown as RocketChat writes it, line by line, leaving code alone.
 *
 * Fenced blocks and inline code spans pass through untouched: `**bold**` inside a code sample is
 * somebody showing markdown to a colleague, and rewriting it is the one transformation that is
 * always wrong.
 */
export function convert(markdown: string): string {
    const lines = markdown.split("\n");
    const out: string[] = [];
    let fenced = false;

    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index]!;
        if (/^\s*(```|~~~)/.test(line)) {
            fenced = !fenced;
            out.push(line);
            continue;
        }
        if (fenced) {
            out.push(line);
            continue;
        }

        // A table is the one block markdown has and RocketChat has not. Fenced, it keeps its columns
        // lined up in a monospace font — which is the whole of what a table in a chat message can be.
        const table = tableAt(lines, index);
        if (table) {
            out.push("```", ...lines.slice(index, table).map((row) => row.trimEnd()), "```");
            index = table - 1;
            continue;
        }

        out.push(convertLine(index < lines.length - 1 ? withoutHardBreak(line) : line));
    }

    return out.join("\n");
}

/**
 * A line's markdown hard-break marker, taken off: RocketChat breaks the line on the newline alone,
 * which is what this dialect does too (`ast.ts`), and shows the marker itself — a backslash, or two
 * spaces that pad nothing. An escaped backslash (`\\`) is a character somebody typed and stays.
 */
function withoutHardBreak(line: string): string {
    const trailing = /\\+$/.exec(line)?.[0].length ?? 0;
    return (trailing % 2 === 1 ? line.slice(0, -1) : line).replace(/ {2,}$/, "");
}

/** Where the table starting at `start` ends, or undefined when there is no table there. */
function tableAt(lines: string[], start: number): number | undefined {
    const isRow = (line: string | undefined): boolean => line !== undefined && /^\s*\|.*\|\s*$/.test(line);
    const isRule = (line: string | undefined): boolean =>
        line !== undefined && /^\s*\|[\s:|-]+\|\s*$/.test(line) && line.includes("-");
    if (!isRow(lines[start]) || !isRule(lines[start + 1])) {
        return undefined;
    }
    let end = start + 2;
    while (isRow(lines[end])) {
        end += 1;
    }
    return end;
}

function convertLine(line: string): string {
    // A heading has no equivalent in a chat message; every client shows one as a line of bold text,
    // which is what a heading in three sentences of chat was doing anyway.
    const heading = /^\s*#{1,6}\s+(.*)$/.exec(line);
    const body = heading ? `**${heading[1]!.trim()}**` : line;

    // Split on inline code so that only the prose between the backticks is rewritten.
    return body
        .split(/(`[^`]*`)/)
        .map((part) => (part.startsWith("`") ? part : marks(part)))
        .join("");
}

/**
 * The same journey back: what RocketChat stores, as the markdown everything here reads.
 *
 * The mirror writes a message's text into a `document@1` container, and that container is read by the
 * platform's own renderer, by search, by the agent and by anything that embeds it — all of which
 * speak markdown. RocketChat's `*bold*` is markdown's *italic*, so a mirrored message that said
 * something in bold was shown in italics, and `~struck~` was shown as literal tildes. Both were
 * visible in the very first channel anybody looked at.
 *
 * Two rules, and deliberately only two. A single `*` becomes `**`, a single `~` becomes `~~`, and
 * underscores are left exactly as they are — `_italic_` means the same thing in both dialects, and a
 * rule for it would only put asterisks through `snake_case_names`.
 */
export function fromRocketChat(text: string): string {
    const lines = text.split("\n");
    let fenced = false;
    return lines
        .map((line) => {
            if (/^\s*(```|~~~)/.test(line)) {
                fenced = !fenced;
                return line;
            }
            if (fenced) {
                return line;
            }
            return line
                .split(/(`[^`]*`)/)
                .map((part) =>
                    part.startsWith("`")
                        ? part
                        : part
                              .replace(/(^|[\s(])\*([^*\s][^*\n]*?)\*(?=[\s).,!?:;]|$)/g, "$1**$2**")
                              .replace(/(^|[\s(])~([^~\s][^~\n]*?)~(?=[\s).,!?:;]|$)/g, "$1~~$2~~")
                )
                .join("");
        })
        .join("\n");
}

/**
 * The three emphasis marks, converted in one pass.
 *
 * Through placeholders rather than by three sequential replacements, because the output of one is the
 * input of the next: `**bold**` becomes `*bold*`, which the italic rule would then turn into
 * `_bold_`. Stashing each converted run and restoring it at the end is what keeps them from seeing
 * each other's work.
 */
function marks(text: string): string {
    const stash: string[] = [];
    const keep = (rendered: string): string => `\u0000${stash.push(rendered) - 1}\u0000`;

    const converted = text
        .replace(/\*\*([^*\n]+)\*\*/g, (_, inner: string) => keep(`*${inner}*`))
        .replace(/__([^_\n]+)__/g, (_, inner: string) => keep(`*${inner}*`))
        .replace(/~~([^~\n]+)~~/g, (_, inner: string) => keep(`~${inner}~`))
        // A lone `*` or `_` around a run of text, and not a bullet: `- item` must survive, and so must
        // `snake_case_names`, which is why the underscore form needs a boundary on both sides.
        .replace(
            /(^|[\s(])\*([^*\s][^*\n]*?)\*(?=[\s).,!?:;]|$)/g,
            (_, before: string, inner: string) => `${before}${keep(`_${inner}_`)}`
        )
        .replace(
            /(^|[\s(])_([^_\s][^_\n]*?)_(?=[\s).,!?:;]|$)/g,
            (_, before: string, inner: string) => `${before}${keep(`_${inner}_`)}`
        );

    // The delimiter is a control character on purpose: NUL is the one byte that cannot appear in
    // what somebody typed, so a stashed run can never be confused with the text around it.
    // eslint-disable-next-line no-control-regex
    return converted.replace(/\u0000(\d+)\u0000/g, (_, index: string) => stash[Number(index)] ?? "");
}
