import { CONTENT } from "../src/editor/collab";
import { appendEmbed } from "../src/editor/embed-placement";
import type { ContainerContext, DocumentHandle } from "@note/plugin-api";
import { LoroDoc } from "loro-crdt";
import { describe, expect, it, vi } from "vitest";

/**
 * An embed put at the end of a draft nobody has an editor open on (`appendEmbed`).
 *
 * Quoting a chat message used to wait on the platform's ring check before anything appeared. Through
 * the apps' local copy that was up to ten seconds on a slow network, and a timeout there reads as a
 * refusal, so the quote then arrived as a reference with a toast about the page containing itself.
 */

function setup(allowed: boolean) {
    const doc = new LoroDoc();
    const canEmbed = vi.fn(async () => allowed);
    const toast = vi.fn();
    const ctx = { containers: { canEmbed }, ui: { toast } } as unknown as ContainerContext;
    const handle = { doc } as unknown as DocumentHandle;
    return { ctx, handle, canEmbed, toast, text: () => doc.getText(CONTENT).toString() };
}

describe("appendEmbed", () => {
    it("asks the platform, and leaves a reference when the embed would close a ring", async () => {
        const { ctx, handle, canEmbed, toast, text } = setup(false);
        await appendEmbed(ctx, handle, "draft", "message", "embed");
        expect(canEmbed).toHaveBeenCalledWith("draft", "message");
        expect(text()).toBe("!embed[message]{mode=link}\n");
        expect(toast).toHaveBeenCalledOnce();
    });

    it("does not ask when the caller knows it cannot close one", async () => {
        const { ctx, handle, canEmbed, toast, text } = setup(false);
        await appendEmbed(ctx, handle, "draft", "message", "embed", { cannotCloseRing: true });
        expect(canEmbed).not.toHaveBeenCalled();
        expect(text()).toBe("!embed[message]{mode=embed}\n");
        expect(toast).not.toHaveBeenCalled();
    });
});
