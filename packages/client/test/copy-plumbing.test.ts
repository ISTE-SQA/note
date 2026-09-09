import { beforeEach, describe, expect, it } from "vitest";
import { describeCopy, loadOfflineState, offlineState } from "@/lib/offline";

/**
 * The IPC answer reaching the panel's state — the half `copy-progress.test.ts` cannot see.
 *
 * Those tests hand `describeCopy` a `files` object directly and are green, and the panel still drew
 * nothing, because the field was dropped one layer earlier: `apply()` builds the state by listing
 * fields by hand, and `files` was not among them. Every app reported its file queue, and the shell
 * threw it away before anything could read it — so "Files: 812 still to come" never rendered once,
 * and neither did the bar that replaced it. The comment beside that literal warns about exactly this
 * happening to `shell`; the warning was not enough on its own, so this is the check instead.
 *
 * The rule it encodes: **a field is not plumbed through until a test reads it back out of the state**,
 * rather than passing it to the function that formats it.
 */
const answer = {
    ok: true,
    policy: { mode: "all" as const },
    usage: { bytes: 10, rows: 1 },
    available: true,
    account: null,
    others: 0,
    plugins: null,
    restore: null,
    backfill: {
        state: "done" as const,
        containers: 12,
        discovered: 12,
        requests: 20,
        skipped: 0,
        bytes: 3_400_000,
        finishedAt: "2026-09-09T10:30:00.000Z"
    },
    files: { copied: 40, waiting: 812, bytes: 5_000_000 }
};

function bridge(answered: unknown): void {
    (globalThis as { note?: unknown }).note = { desktop: true, offline: async () => answered };
}

beforeEach(() => {
    offlineState.value = undefined;
});

describe("what the app says reaches the panel", () => {
    it("carries the file queue across the IPC boundary", async () => {
        bridge(answer);
        await loadOfflineState();
        expect(offlineState.value?.files).toEqual({ copied: 40, waiting: 812, bytes: 5_000_000 });
    });

    it("does not claim the copy is finished while the app says files are still coming", async () => {
        bridge(answer);
        await loadOfflineState();
        const status = describeCopy(offlineState.value?.backfill ?? undefined, { files: offlineState.value?.files });
        expect(status?.headline).not.toMatch(/Finished/);
        expect(status?.bars.map((bar) => bar.kind)).toContain("files");
    });

    /** An app older than ADR 0140 sends no `files`, and that absence still has to mean "cannot say". */
    it("leaves files absent when the app did not send any", async () => {
        const { files, ...older } = answer;
        void files;
        bridge(older);
        await loadOfflineState();
        expect(offlineState.value?.files).toBeUndefined();
        expect(describeCopy(offlineState.value?.backfill ?? undefined, {})?.headline).toMatch(
            /as far as its containers go/
        );
    });

    /**
     * A machine whose rows came over the push has no walk to report, and its files are still a queue
     * with a length. This was `undefined` — so the panel drew nothing while files were streaming in.
     */
    it("still describes the files when there is no walk at all", () => {
        const status = describeCopy(undefined, { files: { copied: 3, waiting: 97, bytes: 1000 } });
        expect(status?.moving).toBe(true);
        expect(status?.headline).toMatch(/97 still to come/);
        expect(status?.bars.map((bar) => bar.kind)).toEqual(["files"]);
    });
});
