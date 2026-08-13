import { findEmbeds } from "@note/editor-model";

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
 *   record of what was sent and the container is where the work continues.
 *
 * Everything here is pure and everything here is tested. The conversion is exactly the kind of code
 * that looks right and is wrong on the third example.
 */

export interface Outbound {
    /** What to post as the message text. */
    text: string;
    /**
     * Containers to render to a file and attach, in the order they appeared. A **reference** never
     * lands here: it is a link in the text, which is the whole point of a reference (ADR 0012).
     */
    exports: string[];
}

/** How the caller names a container: what to call it, and where it lives. */
export interface ContainerLabel {
    title: string;
    url: string;
}

/**
 * Prepares a draft for RocketChat.
 *
 * `label` is asked for every embed the draft contains — the caller has already resolved the titles,
 * because this cannot: it is pure, and a title is a request.
 */
export function toRocketChat(markdown: string, label: (containerId: string) => ContainerLabel): Outbound {
    const exports: string[] = [];
    let text = markdown;

    // From the end, so each replacement leaves every earlier offset valid.
    for (const embed of [...findEmbeds(markdown)].reverse()) {
        const { title, url } = label(embed.ref.containerId);
        if (embed.ref.mode === "embed") {
            exports.unshift(embed.ref.containerId);
        }
        text = `${text.slice(0, embed.from)}[${title}](${url})${text.slice(embed.to)}`;
    }

    return { text: convert(text).trim(), exports };
}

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

        out.push(convertLine(line));
    }

    return out.join("\n");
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
