import { registerEditor } from "../src/lib/editors";
import plugin from "../src/index";
import type { ContainerContext, ContainerTypeImpl, RevealTarget } from "@note/plugin-api";
import { LoroDoc } from "loro-crdt";
import { describe, expect, it, vi } from "vitest";

/**
 * Landing on the words, when the hit that opened the page carries them (ADR 0059, ADR 0028).
 *
 * The platform's index holds one row per container, so a hit on a document says *that* it matched and
 * never where: the page opened at the top with the reader to find by eye the word they had searched
 * for by name. Looking for it is what this type's own `Ctrl+F` already does, and the only new part is
 * that the words now arrive with the target.
 */

const document = plugin.containerTypes.find((type) => type.type === "document") as ContainerTypeImpl;

const source = ["# Report", "", "Something before anything else.", "", "The fine print is down here.", ""].join("\n");

function context(): { ctx: ContainerContext; select: ReturnType<typeof vi.fn> } {
    const doc = new LoroDoc();
    doc.getText("content").insert(0, source);
    const ctx = {
        containerId: "d1",
        container: { value: { id: "d1", type: "document", icon: null } },
        document: () => Promise.resolve({ doc, ready: Promise.resolve() })
    } as unknown as ContainerContext;
    const select = vi.fn(() => true);
    registerEditor(ctx, { select });
    return { ctx, select };
}

function target(extra: Partial<RevealTarget>): RevealTarget {
    return { containerId: "d1", type: "document", title: "Report", ...extra };
}

describe("revealing a hit on the page itself", () => {
    it("selects the words that were searched for", async () => {
        const { ctx, select } = context();

        await expect(document.reveal?.(ctx, target({ query: "fine print" }))).resolves.toBe(true);
        const at = source.indexOf("fine print");
        expect(select).toHaveBeenCalledWith(at, at + "fine print".length);
    });

    it("is still a success with no words, and leaves the page where it opened", async () => {
        // An ordinary open — a reference followed, a notification's action — has nothing to look for.
        const { ctx, select } = context();

        await expect(document.reveal?.(ctx, target({}))).resolves.toBe(true);
        expect(select).not.toHaveBeenCalled();
    });

    it("says nothing when the index matched something the source does not literally contain", async () => {
        // `websearch_to_tsquery` stems and matches prefixes; this is a substring search and does not.
        const { ctx, select } = context();

        await expect(document.reveal?.(ctx, target({ query: "reporting" }))).resolves.toBe(true);
        expect(select).not.toHaveBeenCalled();
    });
});
