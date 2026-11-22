import { syntaxTree } from "@codemirror/language";
import type { EditorState, Extension } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { safeUrl } from "@note/editor-model";
import type { SyntaxNode } from "@lezer/common";
import { containerIdOfLink } from "../container-link.js";
import { showIcon } from "./icons.js";

/**
 * The bar that appears under a link the caret is standing in: where it goes, and a way to go there.
 *
 * Live preview draws a link as its label, so the one gesture that finds a link in the editor — a click
 * — puts a caret in it rather than following it, which is right (the label is text somebody may want
 * to change) and leaves no way to open it short of switching to the rendered view. This is the way:
 * the same kind of floating bar as the format bar (`format-bar.ts`), holding the target as a real
 * anchor, so opening it behaves exactly as a link in the rendered view does — `_blank`, `noopener`.
 * Ctrl-click opens one without the stop in between (`followLink`).
 *
 * A link to a container here is not one of these: live preview draws it as a badge, and the badge is
 * already the way in (ADR 0176).
 */

/** Between the bar and the line it is about. */
const GAP = 6;

export interface LinkAt {
    from: number;
    to: number;
    href: string;
}

/**
 * The link the caret is inside, if any — `[label](url)`, `<url>` or a bare URL GFM linkified.
 *
 * *Inside*, not touching: a caret parked just after a link is somebody who has finished it and is
 * typing the next word, and a bar popping up under every sentence that ends in a link is noise.
 */
export function linkAt(state: EditorState, pos: number): LinkAt | null {
    for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 0); node; node = node.parent) {
        const name = node.name;
        if (name === "Image") {
            return null;
        }
        let url: { from: number; to: number } | null = null;
        if (name === "Link" || name === "Autolink") {
            url = node.getChild("URL");
            if (!url) {
                // A reference-style link, `[label][ref]`: the target is somewhere else in the document.
                return null;
            }
        } else if (name === "URL" && node.parent?.name !== "Link" && node.parent?.name !== "Autolink") {
            url = node;
        }
        if (!url) {
            continue;
        }
        if (pos <= node.from || pos >= node.to) {
            return null;
        }
        const href = safeUrl(state.sliceDoc(url.from, url.to));
        if (!href || containerIdOfLink(href)) {
            return null;
        }
        return { from: node.from, to: node.to, href };
    }
    return null;
}

class LinkBar {
    private readonly bar: HTMLElement;
    private readonly anchor: HTMLAnchorElement;
    private readonly open: HTMLAnchorElement;
    private link: LinkAt | null = null;

    constructor(private readonly view: EditorView) {
        this.bar = document.createElement("div");
        this.bar.className = "cm-note-format-bar cm-note-link-bar";
        this.bar.setAttribute("role", "toolbar");
        this.bar.setAttribute("aria-label", "Link");
        this.bar.hidden = true;
        // The editor keeps its caret: a `mousedown` in here would otherwise blur it, and the bar is
        // hidden by the blur before the click that was meant for it lands.
        this.bar.addEventListener("mousedown", (event) => event.preventDefault());

        this.anchor = this.anchorFor("cm-note-link-bar-url");
        this.open = this.anchorFor("cm-note-format-button");
        showIcon(this.open, "external-link", "Open link");
        this.bar.append(this.anchor, this.open);

        view.dom.appendChild(this.bar);
        this.render();
    }

    update(update: ViewUpdate): void {
        if (update.selectionSet || update.docChanged || update.geometryChanged || update.focusChanged) {
            this.render();
        }
    }

    destroy(): void {
        this.bar.remove();
    }

    private anchorFor(className: string): HTMLAnchorElement {
        const anchor = document.createElement("a");
        anchor.className = className;
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
        return anchor;
    }

    private render(): void {
        const { state } = this.view;
        const range = state.selection.main;
        const link = this.view.hasFocus && range.empty ? linkAt(state, range.head) : null;
        this.link = link;
        this.bar.hidden = !link;
        if (!link) {
            return;
        }
        if (this.anchor.getAttribute("href") !== link.href) {
            this.anchor.href = link.href;
            this.anchor.textContent = link.href;
            this.anchor.setAttribute("data-tip", link.href);
            this.open.href = link.href;
        }
        this.place();
    }

    /** Under the start of the link, measured the way the format bar is — see `FormatBar.place`. */
    private place(): void {
        this.view.requestMeasure({
            read: () => {
                const link = this.link;
                const at = link ? this.view.coordsAtPos(link.from, 1) : null;
                return at ? { at, frame: this.view.dom.getBoundingClientRect() } : null;
            },
            write: (measured) => {
                if (!measured || this.bar.hidden) {
                    return;
                }
                const { at, frame } = measured;
                const height = this.bar.offsetHeight || 32;
                const width = this.bar.offsetWidth || 200;
                const viewport = this.view.dom.ownerDocument.defaultView;
                const floor = viewport?.innerHeight ?? frame.bottom;
                const ceiling = viewport?.innerWidth ?? frame.right;
                // Below, where it covers the line under the link rather than the one being read. Above
                // when below would leave the window — the last line of a page, a one-line composer.
                const below = at.bottom + GAP;
                const top = below + height <= floor - 4 ? below : Math.max(4, at.top - height - GAP);
                this.bar.style.top = `${top}px`;
                this.bar.style.left = `${Math.max(4, Math.min(at.left - 8, ceiling - width - 4))}px`;
            }
        });
    }
}

/**
 * Ctrl-click (⌘ on a Mac) follows a link directly, the gesture every code editor and word processor
 * uses for a link in editable text. It takes the click from CodeMirror, whose own use of the same
 * modifier — add a second cursor — is not something anybody means on a link.
 */
function followLink(event: MouseEvent, view: EditorView): boolean {
    if (event.button !== 0 || !(event.ctrlKey || event.metaKey)) {
        return false;
    }
    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
    const link = pos === null ? null : linkAt(view.state, pos);
    if (!link) {
        return false;
    }
    event.preventDefault();
    // Through an anchor rather than `window.open`, so the shell's link handling sees it like any
    // other link — a wiki's address opens the page in Note, a `mailto:` a new message — and a link
    // nothing claims goes where an anchor's click goes, as before.
    const opener = view.dom.ownerDocument.createElement("a");
    opener.href = link.href;
    opener.target = "_blank";
    opener.rel = "noopener noreferrer";
    opener.hidden = true;
    view.dom.appendChild(opener);
    opener.click();
    opener.remove();
    return true;
}

/**
 * The bar under a link the caret is in, holding the target as a real anchor; Ctrl-click follows a link
 * directly (`followLink`).
 */
export function linkBar(): Extension {
    return ViewPlugin.fromClass(LinkBar, { eventHandlers: { mousedown: followLink } });
}
