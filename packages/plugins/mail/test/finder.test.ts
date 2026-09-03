// @vitest-environment jsdom
import { findInMail, isPlaceInMail, markMail, registerBody } from "../src/lib/finder";
import { afterEach, describe, expect, it } from "vitest";

/**
 * `Ctrl+F` in the mail on screen (ADR 0113).
 *
 * The index says one thing about a mail — that it matched — because it holds one row per container.
 * What the reader means with a mail open in front of them is *where in this one*, and only the view
 * that rendered the body can answer it. What is worth holding here is the seam around that: which
 * bodies a scope covers, that a collapsed one is not searched, and that a conversation's rows say
 * which message they are in while one mail's do not.
 */

const thread = "01912f00-0000-7000-8000-0000000000f0";
const first = "01912f00-0000-7000-8000-0000000000f1";
const second = "01912f00-0000-7000-8000-0000000000f2";

const releases: (() => void)[] = [];

afterEach(() => {
    releases.splice(0).forEach((release) => release());
    document.body.replaceChildren();
});

/** One drawn message body, in document order after whatever came before it. */
function draw(messageId: string, html: string, options: { threadId?: string; open?: boolean } = {}): HTMLElement {
    const body = document.createElement("div");
    body.innerHTML = html;
    document.body.append(body);
    releases.push(
        registerBody({
            messageId,
            ...(options.threadId ? { threadId: options.threadId } : {}),
            label: () => `sender of ${messageId.slice(-2)}`,
            drawn: () => (options.open === false ? undefined : { body, viewport: undefined })
        })
    );
    return body;
}

describe("finding words in the mail on screen", () => {
    it("covers every message the conversation has drawn, in reading order", () => {
        draw(first, "<p>the deployment is red</p>", { threadId: thread });
        draw(second, "<p>the deployment is green</p>", { threadId: thread });

        const hits = findInMail(thread, "deployment");

        expect(hits.map((hit) => hit.containerId)).toEqual([first, second]);
        // A hit names the **message** it is in, not the conversation asked about: clicking it opens
        // the mail those words are in.
        expect(hits.every((hit) => hit.type === "mail-message")).toBe(true);
        expect(isPlaceInMail(hits[0]!.locator)).toBe(true);
        expect((hits[0]!.locator as { message: string }).message).toBe(first);
    });

    it("says which message a row is in only when there is more than one", () => {
        draw(first, "<p>the deployment is red</p>", { threadId: thread });
        expect(findInMail(first, "deployment")[0]!.title).toBe("");

        draw(second, "<p>the deployment is green</p>", { threadId: thread });
        // Two mails, and the sender and the time are the only thing telling one row from another.
        expect(findInMail(thread, "deployment").map((hit) => hit.title)).toEqual(["sender of f1", "sender of f2"]);
    });

    it("does not search a message that is collapsed", () => {
        draw(first, "<p>the deployment is red</p>", { threadId: thread });
        draw(second, "<p>the deployment is green</p>", { threadId: thread, open: false });

        // A thread opens with its last mail expanded and the rest as one line each. Those are
        // containers with index rows of their own, and the folder's section is where they turn up.
        expect(findInMail(thread, "deployment")).toHaveLength(1);
    });

    it("quotes the match, with the mark the shell renders", () => {
        draw(first, "<p>please restart the deployment pipeline today</p>");
        expect(findInMail(first, "pipeline")[0]!.snippet).toContain("<mark>pipeline</mark>");
    });

    it("clears a body it is no longer listing, and survives having nothing to clear", () => {
        draw(first, "<p>the deployment</p>");
        const hits = findInMail(first, "deployment");

        expect(() => markMail(hits, hits[0]!.id)).not.toThrow();
        // The empty call is the only teardown there is, so it has to reach a body that has marks on
        // it and one that never did.
        expect(() => markMail([])).not.toThrow();
    });
});
