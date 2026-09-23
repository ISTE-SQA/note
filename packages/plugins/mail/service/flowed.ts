import { createRequire } from "node:module";

/**
 * `format=flowed` plain text (RFC 3676), unwrapped the way the RFC says — **per quote depth**.
 *
 * A flowed line ends in a space when the sender's client wrapped it and the next line continues it.
 * `libmime`'s decoder, which `mailparser` runs on every flowed part, joins such a line with the next one
 * without looking at either line's quote markers: a reply quoted from Thunderbird came out as
 * `> noch einmal > sortiert und …`, one line with the next line's `>` stuck in the middle of it, and the
 * `-- ` that starts the signature was glued onto the last quoted line. The quote was then not a quote
 * at its end, so the reader could not fold it.
 *
 * What the RFC asks, and what this does:
 *
 * - a line's quote depth is its leading `>`s, and they are taken off before anything else (§4.5);
 * - after them one space is **stuffing** and goes too (§4.4);
 * - a line is flowed when what is left ends in a space, **except** the signature separator `-- ` (§4.3);
 * - a flowed line continues on the next line **only at the same depth** — a change of depth ends the
 *   paragraph whatever the space says (§4.5);
 * - with `DelSp=yes` the space that marked the break is not part of the text (§4.1).
 *
 * The quote markers are written back as `> ` per level, which is markdown's own blockquote — the body
 * is stored as markdown, so a quoted paragraph is one quoted line, as it would be had it never been
 * wrapped. Works on the `binary` string `libmime` hands over: every character this looks at is ASCII.
 */
export function decodeFlowed(text: string, delSp = false): string {
    const out: string[] = [];
    /** The paragraph being assembled, still open to a continuation at this depth. */
    let open: { depth: number; text: string } | undefined;
    for (const raw of text.split(/\r?\n/)) {
        const markers = /^>+/.exec(raw)?.[0] ?? "";
        const depth = markers.length;
        let content = raw.slice(depth);
        if (content.startsWith(" ")) {
            content = content.slice(1);
        }
        const signature = content === "-- ";
        if (open && open.depth === depth && !signature) {
            open.text += content;
        } else {
            if (open) {
                out.push(written(open));
            }
            open = { depth, text: content };
        }
        const flowed = !signature && content.endsWith(" ");
        if (!flowed) {
            out.push(written(open));
            open = undefined;
        } else if (delSp) {
            open.text = open.text.slice(0, -1);
        }
    }
    if (open) {
        out.push(written(open));
    }
    return out.join("\n");
}

function written(line: { depth: number; text: string }): string {
    if (line.depth === 0) {
        return line.text;
    }
    const markers = "> ".repeat(line.depth);
    return line.text ? `${markers}${line.text}` : markers.trimEnd();
}

/**
 * Puts {@link decodeFlowed} where `mailparser` will call it.
 *
 * `mailparser` decodes flowed parts itself, before any of its output reaches this plugin, and the
 * unwrapping loses what is needed to undo it — so the fix has to be at the call. The call is
 * `new Libmime().decodeFlowed(...)` inside `@zone-eu/mailsplit`'s `FlowedDecoder`, and this replaces the
 * method on that `Libmime`'s prototype. **Resolved through `mailparser`**, not imported by name: the
 * workspace holds two copies of `libmime`, and patching the one `mailparser` does not load would change
 * nothing and say nothing. `test/flowed.test.ts` parses a real message through `simpleParser`, so an
 * upgrade that moves the call breaks a test rather than quietly bringing the fault back.
 */
export function useQuoteAwareFlowedDecoding(): void {
    const fromMailparser = createRequire(createRequire(import.meta.url).resolve("mailparser"));
    const fromDecoder = createRequire(fromMailparser.resolve("@zone-eu/mailsplit/lib/flowed-decoder"));
    const { Libmime } = fromDecoder("libmime") as {
        Libmime: { prototype: { decodeFlowed(text: string, delSp?: boolean): string } };
    };
    Libmime.prototype.decodeFlowed = function (text: string, delSp?: boolean): string {
        return decodeFlowed(String(text ?? ""), Boolean(delSp));
    };
}
