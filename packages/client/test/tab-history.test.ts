import { canGoBack, popViewStep, pushViewStep, retainViewSteps, topViewStep } from "@/state/tab-history";
import { describe, expect, it, vi } from "vitest";

/**
 * Back inside a view (`state/tab-history.ts`): the steps a narrow mail or chat pane offers when it
 * shows one column instead of two, which `Alt+←` and a mouse's back button take.
 */

let next = 0;

/** A tab id nothing else in this file uses: the store is module scope and shared between tests. */
function tab(): string {
    return `h${++next}`;
}

describe("a view's own steps", () => {
    it("are taken newest first", () => {
        const id = tab();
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

    it("die with the tab", () => {
        const id = tab();
        pushViewStep(id, { label: "Inbox", go: () => {} });
        retainViewSteps(new Set());

        expect(canGoBack(id)).toBe(false);
    });
});
