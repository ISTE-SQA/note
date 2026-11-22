/**
 * A link **to a container in this instance** — `https://…/c/019ff…` — is that container, not a URL.
 *
 * It exists because of the round trip. An embed is `!embed[id]{mode}` in the source, and that syntax
 * cannot leave the building: a message sent to RocketChat or to somebody's Outlook carries a *link*
 * beside the exported file (ADR 0025), because a link is the one form every other system understands.
 * So the copy that comes back through the mirror has a URL where the embed was, and a product that
 * renders it as a URL has forgotten what it sent — a calendar invitation arrives as a blue `/c/019ff…`
 * under an attachment, when the reader is looking at their own event.
 *
 * Only this origin, and only what looks like a container id. Somebody else's `/c/` is somebody else's
 * page.
 *
 * ## Why it is a module of its own
 *
 * Both renderers need it and they cannot share a file. `render/nodes.ts` imports Vue and two `.vue`
 * components; `editor/live-preview.ts` imports neither and must not start — it is the editor's hot
 * path, compiled into every plugin that has a composer. So the rule that decides what a `/c/` link
 * *is* lives here, with no imports at all, and both sides read it from one place (ADR 0176).
 */
const containerLink = /^\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * The container id a `/c/<uuid>` link on this origin names, or `undefined` for any other link, a
 * malformed one, or outside a browser.
 */
export function containerIdOfLink(href: string): string | undefined {
    if (typeof window === "undefined") {
        return undefined;
    }
    try {
        const url = new URL(href, window.location.origin);
        if (url.origin !== window.location.origin) {
            return undefined;
        }
        return containerLink.exec(url.pathname)?.[1];
    } catch {
        return undefined;
    }
}
