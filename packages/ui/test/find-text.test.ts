// @vitest-environment jsdom
import { elementOfHit, findInFlow, rangeOfHit, readTextFlow } from "../src/lib/find-text.js";
import { describe, expect, it } from "vitest";

/**
 * Finding words in text that has been drawn (ADR 0113).
 *
 * The cases worth holding are the ones where the flow and the DOM disagree about what a character is:
 * a paragraph break that is not a character at all, a line break inside a paragraph that the reader
 * sees as a space, and a phrase that runs through a `<strong>` and is therefore three text nodes.
 */

function body(html: string): HTMLElement {
    const root = document.createElement("div");
    root.innerHTML = html;
    document.body.replaceChildren(root);
    return root;
}

describe("reading the drawn text", () => {
    it("collapses the source's own wrapping, so a phrase matches the line the reader sees", () => {
        // Markdown keeps the line break inside the paragraph; nobody searching for this types one.
        const flow = readTextFlow(body("<p>the deployment\n   pipeline is red</p>"));
        expect(flow.text).toBe("the deployment pipeline is red");
        expect(findInFlow(flow, "deployment pipeline")).toEqual([{ start: 4, end: 23 }]);
    });

    it("matches a phrase that runs through emphasis", () => {
        const flow = readTextFlow(body("<p>the <strong>deployment</strong> runbook</p>"));
        const [hit] = findInFlow(flow, "deployment runbook");
        expect(hit).toBeDefined();
        // Three text nodes, one match, and the range starts in the second of them.
        const range = rangeOfHit(flow, hit!)!;
        expect(range.toString()).toBe("deployment runbook");
    });

    it("does not match across a block boundary", () => {
        const flow = readTextFlow(body("<p>the end</p><p>begin again</p>"));
        // "end" and "begin" are adjacent in the tree and are not adjacent to a reader.
        expect(findInFlow(flow, "end begin")).toEqual([]);
        expect(findInFlow(flow, "begin again")).toHaveLength(1);
    });

    it("finds every occurrence, in reading order, without overlapping itself", () => {
        const flow = readTextFlow(body("<p>aaa</p>"));
        // "aa" twice would be a mark inside a mark; a reader counts one match and then the next.
        expect(findInFlow(flow, "aa")).toEqual([{ start: 0, end: 2 }]);
        expect(findInFlow(flow, "a")).toHaveLength(3);
    });

    it("ignores what is not on the screen", () => {
        const flow = readTextFlow(
            body("<p>visible</p><style>p { color: red }</style><p hidden>secret</p><p aria-hidden='true'>ghost</p>")
        );
        expect(flow.text).toBe("visible");
    });

    it("hands back the element to scroll to, since a text node has no box", () => {
        const root = body("<p>one</p><blockquote><p id='target'>the pipeline</p></blockquote>");
        const flow = readTextFlow(root);
        const [hit] = findInFlow(flow, "pipeline");
        expect(elementOfHit(flow, hit!)?.id).toBe("target");
    });

    it("is case-insensitive, and tolerates a query pasted with its own line break", () => {
        const flow = readTextFlow(body("<p>The Deployment Pipeline</p>"));
        expect(findInFlow(flow, "deployment\npipeline")).toHaveLength(1);
    });

    it("answers nothing for an empty query rather than everything", () => {
        const flow = readTextFlow(body("<p>anything</p>"));
        expect(findInFlow(flow, "   ")).toEqual([]);
    });
});
