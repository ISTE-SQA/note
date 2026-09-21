import {
    canGoBack,
    canGoForward,
    forgetVisitsTo,
    popViewStep,
    previousVisit,
    pushViewStep,
    recordVisit,
    retainTabHistories,
    stepThrough,
    topViewStep,
    type Visit
} from "@/state/tab-history";
import { attachViews, detachViews, nestedViewKey, tabViewKey, viewScope } from "@/state/view-state";
import { describe, expect, it, vi } from "vitest";

/**
 * A tab's history (`state/tab-history.ts`): the visits a followed link leaves behind, and the steps a
 * view offers inside itself. The layout half — which container the tab shows — is `state/layout.ts`
 * and is exercised in the browser; what is here is the bookkeeping it trusts.
 */

let next = 0;

/** A tab id nothing else in this file uses: the store is module scope and shared between tests. */
function tab(): string {
    return `h${++next}`;
}

function visit(containerId: string): Visit {
    return { containerId, views: new Map() };
}

describe("visits", () => {
    it("goes back to the page a link was followed from, and forward again", () => {
        const id = tab();
        expect(canGoBack(id)).toBe(false);

        recordVisit(id, visit("page-a"));
        expect(canGoBack(id)).toBe(true);
        expect(canGoForward(id)).toBe(false);

        // Back from page B: page A comes off the back stack, B goes onto forward.
        expect(stepThrough(id, "back", visit("page-b"))?.containerId).toBe("page-a");
        expect(canGoBack(id)).toBe(false);
        expect(canGoForward(id)).toBe(true);

        expect(stepThrough(id, "forward", visit("page-a"))?.containerId).toBe("page-b");
        expect(previousVisit(id)?.containerId).toBe("page-a");
    });

    it("forgets forward when a new link is followed, as a browser does", () => {
        const id = tab();
        recordVisit(id, visit("a"));
        stepThrough(id, "back", visit("b"));
        recordVisit(id, visit("a"));

        expect(canGoForward(id)).toBe(false);
    });

    it("has nowhere to go when a stack is empty", () => {
        expect(stepThrough(tab(), "back", visit("x"))).toBeUndefined();
    });

    it("drops a container that is gone from every stack", () => {
        const id = tab();
        recordVisit(id, visit("gone"));
        recordVisit(id, visit("kept"));
        forgetVisitsTo("gone");

        expect(stepThrough(id, "back", visit("here"))?.containerId).toBe("kept");
        expect(canGoBack(id)).toBe(false);
    });

    it("dies with the tab", () => {
        const id = tab();
        recordVisit(id, visit("a"));
        pushViewStep(id, { label: "Inbox", go: () => {} });
        retainTabHistories(new Set());

        expect(canGoBack(id)).toBe(false);
    });
});

describe("a view's own steps", () => {
    it("come before the tab's visits, newest first", () => {
        const id = tab();
        recordVisit(id, visit("a"));
        const toList = vi.fn();
        const toFolders = vi.fn();
        pushViewStep(id, { label: "Folders", go: toFolders });
        pushViewStep(id, { label: "Inbox", go: toList });

        expect(topViewStep(id)?.label).toBe("Inbox");
        popViewStep(id)?.go();
        expect(toList).toHaveBeenCalledOnce();
        expect(topViewStep(id)?.label).toBe("Folders");
    });

    it("can be withdrawn by the view, and withdrawing twice is harmless", () => {
        const id = tab();
        const withdraw = pushViewStep(id, { label: "Inbox", go: () => {} });
        expect(canGoBack(id)).toBe(true);

        withdraw();
        withdraw();
        expect(canGoBack(id)).toBe(false);
    });
});

describe("the view state a visit carries", () => {
    it("sets a page's state aside, nested views included, and puts it back", () => {
        const key = tabViewKey(tab());
        viewScope(key).ref("scroll", 0).value = 480;
        viewScope(nestedViewKey(key, "embed")).ref("open", false).value = true;

        const saved = detachViews(key);
        expect(viewScope(key).ref("scroll", 0).value).toBe(0);
        expect(viewScope(nestedViewKey(key, "embed")).ref("open", false).value).toBe(false);

        attachViews(key, saved);
        expect(viewScope(key).ref("scroll", 0).value).toBe(480);
        expect(viewScope(nestedViewKey(key, "embed")).ref("open", false).value).toBe(true);
    });

    it("keeps what the page being left writes on its way out with that page", () => {
        const key = tabViewKey(tab());
        // The instance being replaced holds its scope, and its dispose hooks run after the swap.
        const leaving = viewScope(key);
        leaving.ref("scroll", 0).value = 10;
        const saved = detachViews(key);

        leaving.ref("scroll", 0).value = 99;
        leaving.ref("filter", "").value = "late";

        // The next page starts from nothing…
        expect(viewScope(key).ref("filter", "").value).toBe("");
        // …and coming back finds the last thing the old one wrote.
        attachViews(key, saved);
        expect(viewScope(key).ref("scroll", 0).value).toBe(99);
        expect(viewScope(key).ref("filter", "").value).toBe("late");
    });
});
