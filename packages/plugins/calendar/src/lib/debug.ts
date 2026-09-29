import type { ContainerContext } from "@note/plugin-api";

/**
 * Opt-in tracing for the path from "open this entry" to the card on the week (ADR 0028).
 *
 * Silent unless `localStorage["note.debug.reveal"]` is `"1"`, because it is chatty and nobody but a
 * person chasing a card that closes by itself wants it. Written through `ctx.log.warn` because the
 * built shell drops `info` and `debug`, and the built shell is the one being debugged.
 *
 * Turn it on in the browser console with `localStorage.setItem("note.debug.reveal", "1")`, reload, and
 * every line is prefixed `[reveal]` with the milliseconds since the page loaded.
 */
export function revealTrace(
    ctx: Pick<ContainerContext, "log">,
    message: string,
    detail: Record<string, unknown> = {}
): void {
    if (traceOn()) {
        ctx.log.warn(`[reveal] ${Math.round(performance.now())}ms ${message}`, detail);
    }
}

/** Storage can throw (a sandboxed frame, blocked site data), and a trace must never be why a card fails. */
function traceOn(): boolean {
    try {
        return globalThis.localStorage?.getItem("note.debug.reveal") === "1";
    } catch {
        return false;
    }
}

/**
 * A short name for where a DOM event landed, through shadow roots: `button[data-testid=…]`.
 *
 * reka re-dispatches `focusOutside` after the original event has finished, when `composedPath()` is
 * already empty — so this falls back to the event's own `target`, which survives (retargeted to a
 * shadow host when it came from inside one).
 */
export function describeTarget(event: Event | undefined): string {
    const node =
        event?.composedPath().find((entry): entry is Element => entry instanceof Element) ??
        (event?.target instanceof Element ? event.target : undefined);
    return node ? describeElement(node) : "nothing";
}

/** Where focus actually is right now, following it down through open shadow roots. */
export function describeFocus(): string {
    let active: Element | null = document.activeElement;
    while (active?.shadowRoot?.activeElement) {
        active = active.shadowRoot.activeElement;
    }
    return active ? describeElement(active) : "nothing";
}

function describeElement(node: Element): string {
    const mark = node.getAttribute("data-testid") ?? node.getAttribute("data-slot") ?? node.getAttribute("aria-label");
    return `${node.tagName.toLowerCase()}${mark ? `[${mark}]` : ""}`;
}
