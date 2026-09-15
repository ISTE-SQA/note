import { describe, expect, it } from "vitest";
import { toAst } from "../src/ast.js";
import { astToHtml } from "../src/html.js";

const ID = "019ffb2e-afd1-7187-83a9-4b06ab5f6911";

/**
 * `astToHtml`'s `embed` option: the one seam a mail uses to write a container into its body where it
 * stood (ADR 0165). Without it, nothing may change — the clipboard's round-trip form depends on it.
 */
describe("what an embed becomes in html", () => {
    it("is the clipboard's placeholder when nobody says otherwise", () => {
        expect(astToHtml(toAst(`!embed[${ID}]{mode=embed}`))).toBe(
            `<p><span data-note-embed="${ID}" data-note-mode="embed"></span></p>`
        );
    });

    it("is whatever the caller writes, told whether it stood on its own line", () => {
        const seen: [string, boolean][] = [];
        const html = astToHtml(
            toAst(`before\n\n!embed[${ID}]{mode=embed}\n\n- in **a list !embed[${ID}]{mode=link}**`),
            {
                embed: (ref, block) => {
                    seen.push([ref.mode, block]);
                    return block ? "<table></table>" : "TITLE";
                }
            }
        );
        expect(seen).toEqual([
            ["embed", true],
            ["link", false]
        ]);
        expect(html).toBe("<p>before</p>\n<table></table>\n<ul>\n<li>in <strong>a list TITLE</strong></li>\n</ul>");
    });
});
