import { snippetAround } from "@note/ui/lib/snippet";
import type { StoredElement } from "./scene.js";
import type { ContainerContext, ContainerSearchHit, ContainerSearchRequest } from "@note/plugin-api";

/**
 * Finding words on a canvas (ADR 0059).
 *
 * A drawing is the container where "it matched" is least actionable of all: the words are somewhere
 * in two dimensions, possibly outside the viewport, possibly inside a frame that is scrolled away.
 * The platform's index holds one row per container and can only say the drawing matched — so this
 * says **which element**, and `reveal` scrolls the canvas to it and selects it.
 *
 * Matching is over the same text `sceneToText` projects: an element's own `text`, and a frame's
 * `name`. There is nothing else on a canvas that is words rather than geometry.
 */

/** Which element a hit is on. Handed back to `reveal` untouched. */
export interface ElementLocator {
    elementId: string;
}

/** Whether a locator names an element of the drawing. */
export function isElementLocator(locator: unknown): locator is ElementLocator {
    return typeof (locator as ElementLocator | undefined)?.elementId === "string";
}

/** An element's words: what it says, or what a frame is called. */
function wordsOf(element: StoredElement): string {
    const text = typeof element.text === "string" ? element.text : "";
    const name = typeof element.name === "string" ? element.name : "";
    return text || name;
}

/**
 * What to call the row in the result list.
 *
 * A canvas has no addresses — no row 4, no page 2 — so a hit is named by the thing it is on. A frame
 * is named as a frame, because a frame's name is a label somebody gave a region and saying
 * “Frame “Backend”” tells a reader where they are about to be taken. Everything else is named by its
 * own first line, which is the only handle it has.
 */
function nameOf(element: StoredElement, words: string): string {
    const line =
        words
            .split("\n")
            .find((entry) => entry.trim().length > 0)
            ?.trim() ?? "";
    const clipped = line.length > 60 ? `${line.slice(0, 59)}…` : line;
    if (element.type === "frame" || element.type === "magicframe") {
        return clipped ? `Frame “${clipped}”` : "Frame";
    }
    return clipped || "Text";
}

/**
 * Every occurrence of `query` on the canvas, in the scene's own z-order.
 *
 * One hit per occurrence rather than per element: a sticky note with the word three times is three
 * places a reader might mean, and the reveal takes them to the same element either way — but the
 * snippet around each is different, which is how they tell them apart.
 */
export function* findInScene(
    elements: readonly StoredElement[],
    query: string,
    container: { id: string; type: string; icon?: string | null }
): Generator<ContainerSearchHit> {
    const needle = query.toLowerCase();
    if (needle === "") {
        return;
    }
    for (const element of elements) {
        if (element.isDeleted) {
            continue;
        }
        const words = wordsOf(element);
        const haystack = words.toLowerCase();
        let at = haystack.indexOf(needle);
        while (at !== -1) {
            const to = at + needle.length;
            yield {
                id: `${container.id}#${element.id}#${at}`,
                containerId: container.id,
                type: container.type,
                title: nameOf(element, words),
                icon: container.icon ?? null,
                snippet: snippetAround(words, at, to),
                locator: { elementId: element.id } satisfies ElementLocator
            };
            at = haystack.indexOf(needle, to);
        }
    }
}

/** The provider, given something that can read the scene as it stands. */
export async function* searchDrawing(
    ctx: ContainerContext,
    request: ContainerSearchRequest,
    readScene: () => Promise<readonly StoredElement[]>
): AsyncGenerator<ContainerSearchHit> {
    const elements = await readScene();
    if (request.signal.aborted) {
        return;
    }
    yield* findInScene(elements, request.query, {
        id: ctx.containerId,
        type: ctx.container.value.type,
        icon: ctx.container.value.icon
    });
}
