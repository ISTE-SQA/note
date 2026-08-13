import { nestedViewKey, paneViewKey, retainViews, tabViewKey, viewScope, viewScopeCount } from "@/state/view-state";
import { describe, expect, it } from "vitest";

/**
 * View state (`state/view-state.ts`): the state a *view* has, as opposed to the container it shows.
 *
 * There are only two rules and both of them are here. State asked for twice under the same key is the
 * same state — that is the whole point, because the second ask comes from a component the shell built
 * to replace the first one. And state belonging to a view that has closed is gone, because otherwise
 * this is a leak that grows for as long as the tab is open.
 */

let next = 0;

/** A key nothing else in this file uses: the store is module scope and shared between tests. */
function tab(): string {
    return tabViewKey(`t${++next}`);
}

describe("a view's state", () => {
    it("hands the same ref back to whoever asks next", () => {
        const key = tab();
        viewScope(key).ref("draft", "").value = "half a sentence";

        // A different scope object for the same key — which is what the next instance of a component
        // gets — and the same state inside it. The initial value is ignored because there is one.
        expect(viewScope(key).ref("draft", "").value).toBe("half a sentence");
    });

    it("keeps views apart, including the same container in two panes", () => {
        const one = tab();
        const two = tab();
        viewScope(one).ref("scroll", 0).value = 320;

        expect(viewScope(two).ref("scroll", 0).value).toBe(0);
    });

    it("gives an embedded container its own state, under the view it is embedded in", () => {
        const host = tab();
        const inner = nestedViewKey(host, "container-1");
        viewScope(inner).ref("opened", ["a"]);

        // Nested keys hang off the tab, so closing the tab takes them with it.
        retainViews(new Set([host]));
        expect(viewScope(inner).ref("opened", []).value).toEqual(["a"]);

        retainViews(new Set());
        expect(viewScope(inner).ref("opened", []).value).toEqual([]);
    });

    it("releases a tab's state when the tab is gone, and a pane's when the pane is", () => {
        const gone = tab();
        const kept = tab();
        const pane = paneViewKey("p1");
        viewScope(gone).ref("draft", "").value = "typed";
        viewScope(kept).ref("draft", "").value = "also typed";
        viewScope(pane).ref("term", "").value = "searching";

        // Everything the layout still has, which is how the store calls it: the two named here, and
        // nothing else in the module — including whatever the tests above left behind.
        retainViews(new Set([kept, pane]));

        expect(viewScopeCount()).toBe(2);
        expect(viewScope(gone).ref("draft", "").value).toBe("");
        expect(viewScope(kept).ref("draft", "").value).toBe("also typed");
        expect(viewScope(pane).ref("term", "").value).toBe("searching");
    });
});
