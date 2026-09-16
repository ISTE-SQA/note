import { emptyFolder, moveLabel, moveMail, movesFor } from "../src/lib/moves";
import type { ContainerContext } from "@note/plugin-api";
import { describe, expect, it, vi } from "vitest";

// The editor's package only runs inside the shell; `containerUrl` is all `moves.ts` takes from it.
vi.mock("@note/editor-document", () => ({ containerUrl: (id: string) => `/c/${id}` }));

/**
 * Delete, Junk, Not junk and Empty, shared by the buttons under a mail and the right-click menus on a
 * row and a folder. What each place offers, and that the irreversible ones ask first.
 */

function fakeCtx(answer: boolean) {
    const calls: { containerId: string; action: string }[] = [];
    const asked: string[] = [];
    const toasts: string[] = [];
    const ctx = {
        rpc: async (request: { containerId: string; action: string }) => {
            calls.push({ containerId: request.containerId, action: request.action });
            return {};
        },
        ui: {
            confirm: async (question: string) => {
                asked.push(question);
                return answer;
            },
            toast: (message: string) => toasts.push(message)
        }
    } as unknown as ContainerContext;
    return { ctx, calls, asked, toasts };
}

describe("movesFor", () => {
    it("offers Junk in an ordinary folder and Not junk in Junk", () => {
        expect(movesFor(undefined)).toEqual(["trash", "junk"]);
        expect(movesFor("inbox")).toEqual(["trash", "junk"]);
        expect(movesFor("junk")).toEqual(["trash", "notJunk"]);
    });

    it("offers only Delete where junk means nothing", () => {
        for (const role of ["trash", "sent", "drafts"] as const) {
            expect(movesFor(role)).toEqual(["trash"]);
        }
    });

    it("says Delete for good in Trash", () => {
        expect(moveLabel("trash", "trash")).toBe("Delete for good");
        expect(moveLabel("trash", "inbox")).toBe("Delete");
    });
});

describe("moveMail", () => {
    it("moves to Trash without asking", async () => {
        const { ctx, calls, asked, toasts } = fakeCtx(false);
        expect(await moveMail(ctx, "m1", "trash", "inbox")).toBe(true);
        expect(asked).toEqual([]);
        expect(calls).toEqual([{ containerId: "m1", action: "trash" }]);
        expect(toasts).toEqual(["Moved to Trash"]);
    });

    it("asks before deleting for good, and does nothing on no", async () => {
        const { ctx, calls, asked } = fakeCtx(false);
        expect(await moveMail(ctx, "m1", "trash", "trash")).toBe(false);
        expect(asked).toHaveLength(1);
        expect(calls).toEqual([]);
    });
});

describe("emptyFolder", () => {
    it("asks, and empties on yes", async () => {
        const { ctx, calls, asked } = fakeCtx(true);
        expect(await emptyFolder(ctx, "f1", "junk")).toBe(true);
        expect(asked).toEqual(["Empty Junk?"]);
        expect(calls).toEqual([{ containerId: "f1", action: "emptyFolder" }]);
    });
});
