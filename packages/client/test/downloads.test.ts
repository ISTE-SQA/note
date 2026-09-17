// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadsSource } from "@/state/downloads";

/**
 * The shell's view of the desktop app's downloads (ADR 0194).
 *
 * Read back out of the store rather than handed to a formatter: a field that crosses the IPC boundary
 * is only plumbed once it arrives in the state the button draws from.
 */

function fakeSource(initial: unknown[]): DownloadsSource & {
    change(entries: unknown): void;
    start(id: string, entries: unknown[]): void;
} {
    let rows = initial;
    let changed: ((entries: unknown) => void) | undefined;
    let started: ((id: string) => void) | undefined;
    return {
        list: async () => rows,
        act: vi.fn(async () => (rows = [])),
        onChanged: (listener) => ((changed = listener), () => (changed = undefined)),
        onStarted: (listener) => ((started = listener), () => (started = undefined)),
        change: (entries) => changed?.(entries),
        start: (id, entries) => {
            rows = entries;
            started?.(id);
        }
    };
}

const row = { id: "a", filename: "report.pdf", state: "completed", receivedBytes: 10, totalBytes: 10, startedAt: 5 };

beforeEach(() => {
    vi.resetModules();
});

describe("the download list", () => {
    it("reads what the app sends, and treats what an older app leaves out as unknown", async () => {
        const { readEntries } = await import("@/state/downloads");
        expect(
            readEntries([
                row,
                { id: "b", filename: "x.zip", state: "progressing", receivedBytes: 3 },
                { id: "c", filename: "y", state: "exploded", totalBytes: Number.NaN },
                { filename: "no id" },
                null
            ])
        ).toEqual([
            row,
            { id: "b", filename: "x.zip", state: "progressing", receivedBytes: 3, totalBytes: 0, startedAt: 0 },
            { id: "c", filename: "y", state: "interrupted", receivedBytes: 0, totalBytes: 0, startedAt: 0 }
        ]);
        expect(readEntries(undefined)).toEqual([]);
    });

    it("opens the popup when a download starts in this window, once the row is listed", async () => {
        const store = await import("@/state/downloads");
        const source = fakeSource([]);
        store.watchDownloads(source);
        await vi.waitFor(() => expect(store.downloads.value).toEqual([]));

        source.start("new", [{ ...row, id: "new", state: "progressing" }]);
        await vi.waitFor(() => expect(store.downloadsOpen.value).toBe(true));
        expect(store.downloads.value.map((entry) => entry.id)).toEqual(["new"]);
        expect(store.justStarted.value).toBe("new");
    });

    it("closes the popup when the last row goes", async () => {
        const store = await import("@/state/downloads");
        const source = fakeSource([row]);
        store.watchDownloads(source);
        await vi.waitFor(() => expect(store.downloads.value).toHaveLength(1));
        store.downloadsOpen.value = true;

        await store.clearDownload("a");
        expect(source.act).toHaveBeenCalledWith({ action: "clear", id: "a" });
        expect(store.downloads.value).toEqual([]);
        expect(store.downloadsOpen.value).toBe(false);
    });

    it("draws one ring for everything arriving, and none when a size is unknown", async () => {
        const store = await import("@/state/downloads");
        const source = fakeSource([]);
        store.watchDownloads(source);
        source.change([
            { ...row, id: "1", state: "progressing", receivedBytes: 25, totalBytes: 100 },
            { ...row, id: "2", state: "progressing", receivedBytes: 75, totalBytes: 100 }
        ]);
        expect(store.overallProgress.value).toBe(0.5);

        source.change([{ ...row, id: "1", state: "progressing", receivedBytes: 25, totalBytes: 0 }]);
        expect(store.overallProgress.value).toBeUndefined();
    });
});
