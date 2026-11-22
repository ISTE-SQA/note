/**
 * Finding words in text that has been **drawn** — and painting them where they are (ADR 0059).
 *
 * The half of `Ctrl+F` that neither the index nor `findInSource` can answer. The index holds one
 * `search_document` row per container, so the most it can say about a wiki page or a mail is that it
 * matched, once. The document plugin's `findInSource` answers *where* because it owns CodeMirror over
 * the markdown and an offset into the source is something the editor can be told to scroll to. A
 * mirrored mail and a wiki page have no source on screen at all: they are `renderBlocks` output, and
 * there is no map from an offset in the markdown back into the tree that was rendered from it.
 *
 * So the text that is searched is the text that is **on the screen**, walked out of the DOM, and an
 * offset into it is turned back into a `Range` by the same walk. Two consequences worth stating,
 * because they are the boundary between this and the index rather than defects:
 *
 * - **Only what is drawn is found.** A chat transcript draws a window of the newest messages and a
 *   mail thread keeps older messages collapsed; those are containers with index rows of their own, and
 *   the index is what finds them — in the next section of the panel down.
 * - **What is found is exactly what the reader can see**, including text a renderer invented and
 *   excluding markup a source-mode find would have matched. `##` finds nothing here.
 *
 * A **library, not a mechanism**: the seam is `ContainerTypeImpl.markHits`, and a type whose matches
 * are not text — a page of a PDF, a cell in a grid — will not want this. It is here rather than in a
 * plugin because three of them would otherwise write the same walker, and a plugin may never import
 * another (§2.5).
 */

/**
 * The text of a subtree, and where each character of it came from.
 *
 * Whitespace is **collapsed** — every run of it becomes one space — because the rendered tree keeps
 * the source's own line breaks inside a paragraph, and a reader searching for `deployment pipeline`
 * means the phrase they can see rather than the one the markdown happened to wrap. `at` is what maps
 * a match back: for each character of {@link text}, which text node it came from and where in it.
 */
export interface TextFlow {
    text: string;
    nodes: Text[];
    /** For each character of {@link text}: its index into {@link nodes}. */
    owner: Int32Array;
    /** For each character of {@link text}: its offset inside that node. */
    at: Int32Array;
}

/** A match in a {@link TextFlow}, as a half-open range `[start, end)` of its text. */
export interface TextHit {
    start: number;
    end: number;
}

/**
 * Where a line break belongs even though no character in the text says so.
 *
 * Without this, the last word of one paragraph and the first of the next are adjacent in the flow and
 * a search for `endbegin` matches across a boundary nobody can see. The set is the block-level tags a
 * markdown renderer emits; anything else — a `<strong>`, a link, a `<span>` — is deliberately absent,
 * because a phrase that runs through emphasis is still that phrase to a reader.
 */
const breaks = new Set([
    "ADDRESS",
    "ARTICLE",
    "ASIDE",
    "BLOCKQUOTE",
    "BR",
    "DD",
    "DETAILS",
    "DIV",
    "DL",
    "DT",
    "FIELDSET",
    "FIGCAPTION",
    "FIGURE",
    "FOOTER",
    "FORM",
    "H1",
    "H2",
    "H3",
    "H4",
    "H5",
    "H6",
    "HEADER",
    "HR",
    "LI",
    "MAIN",
    "NAV",
    "OL",
    "P",
    "PRE",
    "SECTION",
    "TABLE",
    "TD",
    "TH",
    "TR",
    "UL"
]);

/** Never read, whatever they contain: they are not text a reader is looking at. */
const skipped = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);

/**
 * A walker over the text nodes and elements of `root` a reader can see: script, style and template
 * contents are skipped, and so is anything marked `hidden` or `aria-hidden`.
 */
function drawnTextWalker(root: Element): TreeWalker {
    // The root's **own** document, not this one: a mail's original is drawn in a same-origin frame, and
    // a walker built here would refuse a node that lives in there.
    const owning = root.ownerDocument ?? document;
    return owning.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode(node: Node): number {
            if (node.nodeType === Node.ELEMENT_NODE) {
                const element = node as Element;
                if (skipped.has(element.tagName)) {
                    return NodeFilter.FILTER_REJECT;
                }
                // `hidden` and `display: none` are not on screen, and a match in one cannot be
                // scrolled to. Checked by attribute rather than by computed style: this runs over
                // every element of a page, and `getComputedStyle` is a layout read per call.
                if (element.hasAttribute("hidden") || element.getAttribute("aria-hidden") === "true") {
                    return NodeFilter.FILTER_REJECT;
                }
                return NodeFilter.FILTER_ACCEPT;
            }
            return NodeFilter.FILTER_ACCEPT;
        }
    });
}

/** A {@link TextFlow} while it is being read, with what the walk remembers between nodes. */
interface FlowBuilder {
    text: string;
    nodes: Text[];
    owner: number[];
    at: number[];
    /** A block boundary was passed since the last text, so the next text starts a new line. */
    pendingBreak: boolean;
    /** Whether the last character emitted was a space, so a run of whitespace becomes one. */
    spaced: boolean;
}

/** Appends one text node to the flow, whitespace collapsed, after a newline if a block boundary is pending. */
function appendText(flow: FlowBuilder, node: Text): void {
    const value = node.data;
    if (value === "") {
        return;
    }
    const index = flow.nodes.push(node) - 1;
    if (flow.pendingBreak && flow.text !== "") {
        // A newline rather than a space, so a snippet can tell a wrapped line from a new block —
        // and so a phrase cannot be matched across one.
        flow.text += "\n";
        flow.owner.push(index);
        flow.at.push(0);
        flow.spaced = true;
    }
    flow.pendingBreak = false;
    for (let offset = 0; offset < value.length; offset += 1) {
        const character = value[offset]!;
        const white = character === " " || character === "\n" || character === "\t" || character === "\r";
        if (white) {
            if (flow.spaced) {
                continue;
            }
            flow.text += " ";
            flow.spaced = true;
        } else {
            flow.text += character;
            flow.spaced = false;
        }
        flow.owner.push(index);
        flow.at.push(offset);
    }
}

/**
 * Reads the drawn text of `root`, with the map that turns an offset back into a place.
 *
 * Rebuilt per query rather than cached, and that is deliberate: the alternative is a cache that has to
 * be invalidated by every embed that mounts, every picture that loads and every edit that lands, and a
 * stale map does not fail — it highlights the wrong words. Walking a page costs a fraction of the
 * request the same keystroke makes.
 */
export function readTextFlow(root: Element): TextFlow {
    const flow: FlowBuilder = { text: "", nodes: [], owner: [], at: [], pendingBreak: false, spaced: true };
    const walker = drawnTextWalker(root);

    while (walker.nextNode()) {
        const node = walker.currentNode;
        if (node.nodeType === Node.ELEMENT_NODE) {
            if (breaks.has((node as Element).tagName)) {
                flow.pendingBreak = true;
            }
            continue;
        }
        appendText(flow, node as Text);
    }

    const { text, nodes, owner, at } = flow;
    return { text, nodes, owner: Int32Array.from(owner), at: Int32Array.from(at) };
}

/**
 * Every occurrence of `query` in a flow, in reading order.
 *
 * Plain, case-insensitive substring matching — not a regular expression and not the index's
 * `websearch_to_tsquery` grammar, for the reason `findInSource` gives: a find bar inside one thing on
 * screen is the one search in this product where a person expects to type literal characters and find
 * those characters, including the ones that would be operators anywhere else.
 *
 * The needle has its own whitespace collapsed, so a phrase pasted out of a document with a line break
 * in it still matches the line it came from.
 */
export function findInFlow(flow: TextFlow, query: string): TextHit[] {
    const needle = query.trim().replace(/\s+/g, " ").toLowerCase();
    if (needle === "") {
        return [];
    }
    const haystack = flow.text.toLowerCase();
    const hits: TextHit[] = [];
    let index = haystack.indexOf(needle);
    while (index !== -1) {
        const end = index + needle.length;
        hits.push({ start: index, end });
        // `end`, not `index + 1`: overlapping matches of the same word are one match to a reader.
        index = haystack.indexOf(needle, end);
    }
    return hits;
}

/**
 * The live `Range` a hit covers, or nothing when the tree has changed under it.
 *
 * The end is taken from the character **before** `end`, plus one: a half-open range's own end index
 * may be past the last character of the flow, or the first character of the next node, and either
 * would put the range's end in the wrong place.
 */
export function rangeOfHit(flow: TextFlow, hit: TextHit): Range | undefined {
    const last = hit.end - 1;
    if (hit.start < 0 || last < hit.start || hit.end > flow.text.length) {
        return undefined;
    }
    const startNode = flow.nodes[flow.owner[hit.start]!];
    const endNode = flow.nodes[flow.owner[last]!];
    if (!startNode || !endNode) {
        return undefined;
    }
    const range = (startNode.ownerDocument ?? document).createRange();
    try {
        range.setStart(startNode, Math.min(flow.at[hit.start]!, startNode.data.length));
        range.setEnd(endNode, Math.min(flow.at[last]! + 1, endNode.data.length));
    } catch {
        // The node was replaced between the walk and the paint — a picture finished loading, an embed
        // mounted. The caller's answer is to search again, not to throw at the reader.
        return undefined;
    }
    return range;
}

/**
 * The element to scroll to for a hit: the one holding the text, since a text node has no box.
 *
 * Not narrowed with `instanceof HTMLElement`, which is the shape this had and is a bug wherever it
 * matters most: a mail's original is drawn in a frame, and an element in there is an instance of
 * *that* window's constructor and of nothing in this one — so the one case with a document of its own
 * was the one case that answered "no element here" about an element. `parentElement` is an element by
 * definition; whether there is one is the whole question.
 */
export function elementOfHit(flow: TextFlow, hit: TextHit): Element | undefined {
    return flow.nodes[flow.owner[hit.start]!]?.parentElement ?? undefined;
}

/**
 * The name of the highlight a plugin styles: `::highlight(note-find)`, and `note-find-active` for the
 * one under the keyboard.
 *
 * The rule has to live in the **plugin's own stylesheet**, because a highlight is styled from the tree
 * the highlighted node is in and a plugin's tree is its shadow root.
 */
export const findHighlight = "note-find";
export const activeFindHighlight = "note-find-active";

/**
 * What each root is currently asking to have painted.
 *
 * The highlight registry is one per document, so two panels — the same page open in two panes — would
 * otherwise clear each other's marks by setting theirs. Keyed by the root each set belongs to, and the
 * registry is rebuilt from every entry whenever one changes.
 */
const painted = new Map<Element, { all: Range[]; active?: Range }>();

interface HighlightRegistry {
    set(name: string, highlight: unknown): void;
    delete(name: string): void;
}

/** What a document's own window offers: a highlight registry, and the constructor to fill it with. */
interface HighlightWindow {
    CSS?: { highlights?: HighlightRegistry };
    Highlight?: new (...ranges: Range[]) => unknown;
}

/**
 * Every document painted into since this module loaded, so one that empties is cleared.
 *
 * **The registry is per document, and a mail's original is a document of its own.** It is drawn in a
 * same-origin frame (`MailHtmlView.vue`), which is what lets the panel read it at all — and a `Range`
 * over nodes in there is meaningless to the registry of the page around it, so the ranges are grouped
 * by the document they live in and each one's own window is asked to paint them.
 */
const documents = new Set<Document>();

function repaint(): void {
    const byDocument = new Map<Document, { all: Range[]; active: Range[] }>();
    for (const [root, entry] of [...painted]) {
        const owning = root.ownerDocument;
        // A root nobody is looking at any more: a message collapsed, or a frame that reloaded when
        // its pictures were approved. Its ranges cannot be painted and nothing is left to clear them.
        if (!root.isConnected || !owning?.defaultView) {
            painted.delete(root);
            continue;
        }
        documents.add(owning);
        const into = byDocument.get(owning) ?? { all: [], active: [] };
        into.all.push(...entry.all);
        if (entry.active) {
            into.active.push(entry.active);
        }
        byDocument.set(owning, into);
    }

    for (const owning of [...documents]) {
        const view = owning.defaultView as HighlightWindow | null;
        if (!view) {
            // The frame that held it is gone; so is anything it was painting.
            documents.delete(owning);
            continue;
        }
        const highlights = view.CSS?.highlights;
        const Ctor = view.Highlight;
        // Undefined is not an error — it is a browser with no Custom Highlight API, and no highlight.
        if (!highlights || !Ctor) {
            continue;
        }
        const entry = byDocument.get(owning);
        if (!entry || entry.all.length === 0) {
            highlights.delete(findHighlight);
        } else {
            highlights.set(findHighlight, new Ctor(...entry.all));
        }
        if (!entry || entry.active.length === 0) {
            highlights.delete(activeFindHighlight);
        } else {
            highlights.set(activeFindHighlight, new Ctor(...entry.active));
        }
    }
}

/**
 * Paints `hits` inside `root`, with `active` drawn differently, and clears them when it is empty.
 *
 * The Custom Highlight API rather than wrapping the matches in `<mark>`: these trees belong to a
 * renderer, and inserting elements into a tree Vue is about to patch is how a highlight survives into
 * the next render as a stray element or takes a paragraph with it when it is removed. A browser that
 * does not have the API paints nothing — the reader still gets the list and the scroll, which is the
 * part that cannot be done any other way.
 */
export function paintHits(root: Element, ranges: readonly Range[], active?: Range): void {
    if (ranges.length === 0) {
        painted.delete(root);
    } else {
        painted.set(root, { all: [...ranges], ...(active ? { active } : {}) });
    }
    repaint();
}

/** Stops painting whatever this root had. Safe to call for a root that had nothing. */
export function clearHits(root: Element): void {
    if (painted.delete(root)) {
        repaint();
    }
}
