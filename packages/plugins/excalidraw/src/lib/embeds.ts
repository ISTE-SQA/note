/**
 * A container on the canvas (§7.4: "must support embedding other containers as scene elements").
 *
 * Excalidraw already has an element type for a rectangle whose inside is not a drawing: `embeddable`.
 * It is the one used for a YouTube video or a Figma frame, it is positioned, scaled, rotated, framed,
 * z-ordered and exported like every other element, and the host decides what goes in it —
 * `renderEmbeddable` replaces the iframe entirely. So a container embedded here is an ordinary
 * Excalidraw element that the platform mounts a container into, rather than a custom element type this
 * plugin would have to teach the editor to draw, hit-test, resize and serialise.
 *
 * Two things identify it, and they are for different readers:
 *
 * - `customData.noteContainerId` is what this plugin reads. It is exact, it survives a copy-paste
 *   inside the canvas, and it cannot be confused with a link somebody typed.
 * - `link` is the container's URL **in this instance of the product**. It is what makes the drawing
 *   honest outside itself: the element carries a working address, so a scene exported to `.excalidraw`
 *   and opened anywhere still says what it pointed at, and the link popup in the editor offers to
 *   follow it. `onLinkOpen` intercepts the click and opens a pane instead of navigating the tab.
 */

const CONTAINER_KEY = "noteContainerId";

/** Default size of a dropped embed: wide enough for a document's first paragraph to be legible. */
export const EMBED_SIZE = { width: 420, height: 260 };

/** The link to a container on this instance, as an embedded element stores it. */
export function containerLink(containerId: string): string {
    return new URL(`/c/${containerId}`, window.location.origin).href;
}

/** The container an element embeds, if it is one of ours. */
export function containerOf(element: { customData?: unknown; link?: string | null }): string | undefined {
    const custom = element.customData as Record<string, unknown> | undefined;
    const marked = custom?.[CONTAINER_KEY];
    if (typeof marked === "string" && marked) {
        return marked;
    }
    return typeof element.link === "string" ? containerFromLink(element.link) : undefined;
}

/**
 * The container id in a platform URL, if that is what this is.
 *
 * Deliberately forgiving about the origin: a drawing made on the instance at one address and opened at
 * another is the same drawing, and `/c/<id>` is unambiguous enough that guessing is not involved.
 */
export function containerFromLink(link: string): string | undefined {
    const match = /\/c\/([0-9a-f-]{36})(?:[/?#]|$)/i.exec(link);
    return match?.[1];
}

/**
 * The skeleton `convertToExcalidrawElements` fills in, for a container dropped onto the canvas — a
 * **rectangle**, which {@link asEmbeddable} then re-types.
 *
 * Not a detour, and not cleverness. `convertToExcalidrawElements` fills in the missing half of a
 * skeleton for every element type it knows how to build — and `embeddable` is one of three it passes
 * through *verbatim* instead (`freedraw`, `iframe`, `embeddable`), because its own drop handler builds
 * those with an internal factory that is not exported. So an embed made from a skeleton arrived on the
 * canvas with no `backgroundColor`, no `seed`, no `version` — enough to draw, and not enough to touch:
 * hit-testing asks `isTransparent(element.backgroundColor)` about everything under the pointer, so
 * moving the mouse near a dropped container threw on every tick, and dragging one was impossible.
 *
 * An `ExcalidrawEmbeddableElement` is `_ExcalidrawElementBase & { type: "embeddable" }` — a base
 * element and nothing else — so a rectangle with the type changed is not an approximation of one, it
 * *is* one, built by the library's own factory with the library's own defaults. That is also what
 * keeps it right when a field is added to the base in a future version.
 */
export function embedSkeleton(containerId: string, at: { x: number; y: number }) {
    return {
        type: "rectangle" as const,
        x: at.x - EMBED_SIZE.width / 2,
        y: at.y - EMBED_SIZE.height / 2,
        ...EMBED_SIZE,
        link: containerLink(containerId),
        customData: { [CONTAINER_KEY]: containerId }
    };
}

/** See {@link embedSkeleton}: the rectangle it made, as what it is meant to be. */
export function asEmbeddable<T extends { type: string }>(elements: readonly T[]): T[] {
    return elements.map((element) => ({ ...element, type: "embeddable" }) as T);
}

/**
 * The smaller version of the same gesture: a **reference**, which names the container and mounts
 * nothing.
 *
 * It is a text element carrying the link, because that is what a reference is on a canvas — a word you
 * can move, colour, join with an arrow and click. It is also the fallback when an embed would close a
 * loop, exactly as in a document: a badge instead of a page inside itself.
 */
export function referenceSkeleton(containerId: string, title: string, at: { x: number; y: number }) {
    return {
        type: "text" as const,
        x: at.x,
        y: at.y,
        text: title,
        fontSize: 20,
        link: containerLink(containerId),
        customData: { [CONTAINER_KEY]: containerId }
    };
}
