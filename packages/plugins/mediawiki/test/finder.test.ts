// @vitest-environment jsdom
import { findInPage, isPlaceInPage, markPage, registerFinder } from "../src/lib/finder";
import type { ContainerContext, ContainerSearchHit } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { ref } from "vue";
import { describe, expect, it } from "vitest";

/**
 * `Ctrl+F` in a wiki page, answered by the page that is drawn (ADR 0059).
 *
 * The index cannot answer this at all — one `search_document` row per container, so the most it can
 * say is that the page matched, once — and the markdown the mirror wrote is not what is on screen. So
 * what is worth asserting is the seam: that the view's element is what gets searched, that a hit
 * carries a place rather than a name, and that a page nobody has drawn answers with nothing rather
 * than with an exception.
 */

const pageId = "01912f00-0000-7000-8000-0000000000d4";

function context(): ContainerContext {
    const container = ref<Container>({
        id: pageId,
        type: "mediawiki-page",
        title: "Deployment runbook",
        icon: null
    } as unknown as Container);
    return { containerId: pageId, container } as unknown as ContainerContext;
}

function drawn(html: string): { ctx: ContainerContext; body: HTMLElement } {
    const ctx = context();
    const body = document.createElement("div");
    body.innerHTML = html;
    document.body.replaceChildren(body);
    registerFinder(ctx, { drawn: () => ({ body, viewport: undefined }) });
    return { ctx, body };
}

describe("finding words in the page on screen", () => {
    it("answers with a place per occurrence, quoted, and with no name", () => {
        const { ctx } = drawn("<p>The deployment pipeline is red.</p><p>Restart the pipeline.</p>");

        const hits = findInPage(ctx, "pipeline");

        expect(hits).toHaveLength(2);
        // A row's first line is where the hit is, and these are all in the page the reader is looking
        // at — so there is nothing to say and no line is drawn (ADR 0059).
        expect(hits.every((hit) => hit.title === "")).toBe(true);
        expect(hits.every((hit) => hit.containerId === pageId)).toBe(true);
        expect(hits[0]!.snippet).toContain("<mark>pipeline</mark>");
        expect(hits.map((hit) => hit.id)).toEqual([...new Set(hits.map((hit) => hit.id))]);
        expect(isPlaceInPage(hits[0]!.locator)).toBe(true);
    });

    it("searches the text as rendered, not the markdown behind it", () => {
        const { ctx } = drawn("<h2>Deployment</h2><p>run <code>npm run deploy</code> twice</p>");

        // `##` is in the source and is not on the screen; the code fence's contents are.
        expect(findInPage(ctx, "##")).toEqual([]);
        expect(findInPage(ctx, "npm run deploy")).toHaveLength(1);
    });

    it("answers with nothing for a page this view is not drawing", () => {
        // The panel can ask before the page has loaded, and does — `Ctrl+F` a moment after opening
        // something is the most ordinary thing in the world.
        expect(findInPage(context(), "anything")).toEqual([]);
    });

    it("paints nothing, and throws nothing, when there is nothing listed", () => {
        const { ctx } = drawn("<p>the pipeline</p>");
        const hits = findInPage(ctx, "pipeline");

        expect(() => markPage(ctx, hits, hits[0]!.id)).not.toThrow();
        // The empty call is the only teardown there is, so it must be safe from any state.
        expect(() => markPage(ctx, [] as ContainerSearchHit[])).not.toThrow();
    });
});
