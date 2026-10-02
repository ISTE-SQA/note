/**
 * A static copy of something rendered into a shadow root: the same picture, with nothing behind it.
 *
 * The phone's tab cards show each tab's embed view (`TabPreview.vue`), and a live embed is a plugin's
 * Vue app, its document subscriptions and its observers. A card only needs the *picture*, and only
 * as of the moment the grid was opened, so the live view is mounted once, allowed to settle, copied
 * here, and taken down again. Scrolling back to a card shows the copy at once instead of mounting
 * the view a second time.
 *
 * **Why a DOM copy and not an image.** Rasterising a page in the browser means serialising it into an
 * SVG `foreignObject`, and that loses exactly what these views are made of: adopted stylesheets, nested
 * shadow roots (a document quoting a drawing is two), and fonts. A copy of the nodes keeps all three —
 * a `CSSStyleSheet` can be adopted by any number of roots in the same document, so the copy is styled
 * by the very sheets the original was. What cannot be copied as a node is a canvas's pixels, so a
 * canvas becomes an `<img>` of itself.
 */

/** Copies `source`'s shadow root into a fresh, inert host element. */
export function snapshotShadowHost(source: HTMLElement): HTMLElement {
    const host = document.createElement("div");
    const root = source.shadowRoot;
    if (root) {
        copyShadow(root, host);
    }
    return host;
}

/** A copy of a snapshot, for a second place to show it: nothing in one is live, so this is cheap. */
export function copySnapshot(snapshot: HTMLElement): HTMLElement {
    return snapshotShadowHost(snapshot);
}

function copyShadow(from: ShadowRoot, onto: Element): void {
    let root: ShadowRoot;
    try {
        root = onto.attachShadow({ mode: "open" });
    } catch {
        // A custom element that built its own root when it was constructed: it draws itself.
        return;
    }
    root.adoptedStyleSheets = [...from.adoptedStyleSheets];
    for (const child of from.childNodes) {
        const copied = copyNode(child);
        if (copied) {
            root.append(copied);
        }
    }
}

function copyNode(node: Node): Node | null {
    if (node instanceof HTMLCanvasElement) {
        return canvasImage(node);
    }
    if (node instanceof HTMLScriptElement) {
        return null;
    }
    const copy = node.cloneNode(false);
    if (node instanceof Element && copy instanceof Element && node.shadowRoot) {
        copyShadow(node.shadowRoot, copy);
    }
    for (const child of node.childNodes) {
        const copied = copyNode(child);
        if (copied) {
            copy.appendChild(copied);
        }
    }
    return copy;
}

function canvasImage(canvas: HTMLCanvasElement): HTMLImageElement {
    const image = document.createElement("img");
    image.className = canvas.className;
    image.style.cssText = canvas.style.cssText;
    const box = canvas.getBoundingClientRect();
    image.width = Math.round(box.width) || canvas.width;
    image.height = Math.round(box.height) || canvas.height;
    try {
        image.src = canvas.toDataURL();
    } catch {
        // A tainted canvas cannot be read; the frame keeps its size and shows nothing.
    }
    return image;
}

/** How many nodes a rendered tree has, shadow roots included: the signal {@link settled} watches. */
function weight(node: Node): number {
    let total = 1;
    if (node instanceof Element && node.shadowRoot) {
        total += weight(node.shadowRoot);
    }
    for (const child of node.childNodes) {
        total += weight(child);
    }
    return total;
}

/**
 * Resolves once what is rendered under `element` has stopped growing, or after `budget` ms.
 *
 * An embed resolves as soon as it is mounted, which is before the plugin has loaded its chunk, the
 * container its row, or a drawing its SVG. There is no one signal for "done" across every plugin, so
 * this watches the only thing they have in common: the tree stops changing. Two quiet polls in a row,
 * after a floor, and never longer than the budget. The floor is for what changes without adding nodes:
 * a diagram fitting itself to the box is a transform, and a picture taken before it is the diagram at
 * the wrong zoom. `abandoned` ends the wait early for a picture nobody will see any more.
 */
export async function settled(element: HTMLElement, budget = 3000, abandoned = () => false): Promise<void> {
    const started = performance.now();
    let last = -1;
    let quiet = 0;
    while (performance.now() - started < budget && !abandoned()) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        const now = weight(element);
        quiet = now === last ? quiet + 1 : 0;
        last = now;
        if (quiet >= 2 && performance.now() - started >= 800) {
            return;
        }
    }
}
