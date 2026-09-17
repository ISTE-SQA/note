import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Downloads, isRunnable, safeFilename, type DownloadItemLike, type DownloadsOptions } from "../src/downloads.js";

/**
 * The download list behind the button beside the window controls (ADR 0194).
 *
 * Electron's `DownloadItem` is a native object nothing here can make, so the tests hand over one that
 * does what Chromium would: report progress, then finish one of three ways. What is under test is what
 * this module decides — where the file goes, what a row says, and that the page cannot run a program
 * by asking to open it.
 */

class FakeItem implements DownloadItemLike {
    savePath = "";
    cancelled = false;
    received = 0;
    private readonly listeners = new Map<string, ((event: unknown, state: never) => void)[]>();

    constructor(
        private readonly name: string,
        readonly total = 100
    ) {}

    getFilename(): string {
        return this.name;
    }
    getTotalBytes(): number {
        return this.total;
    }
    getReceivedBytes(): number {
        return this.received;
    }
    setSavePath(path: string): void {
        this.savePath = path;
    }
    cancel(): void {
        this.cancelled = true;
        this.emit("done", "cancelled");
    }
    on(event: string, listener: (event: unknown, state: never) => void): this {
        this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
        return this;
    }
    emit(event: "updated" | "done", state: string): void {
        for (const listener of this.listeners.get(event) ?? []) {
            listener({}, state as never);
        }
    }
}

const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as DownloadsOptions["log"];

let root: string;
let onDisk: Set<string>;

function make(overrides: Partial<DownloadsOptions> = {}): { downloads: Downloads; options: DownloadsOptions } {
    const options: DownloadsOptions = {
        log,
        file: join(root, "state", "downloads.json"),
        folder: () => join(root, "Downloads"),
        openPath: vi.fn(async () => ""),
        showInFolder: vi.fn(),
        confirmRun: vi.fn(async () => false),
        onChanged: vi.fn(),
        now: () => 1_000,
        exists: (path) => onDisk.has(path),
        ...overrides
    };
    return { downloads: new Downloads(options), options };
}

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "note-downloads-"));
    onDisk = new Set();
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
});

describe("a download", () => {
    it("goes into the Downloads folder without asking, under a name that overwrites nothing", () => {
        const { downloads } = make();
        onDisk.add(join(root, "Downloads", "report.pdf"));

        const first = new FakeItem("report.pdf");
        const second = new FakeItem("report.pdf");
        downloads.track(first);
        downloads.track(second);

        // One already on disk, and one promised to a download still being written.
        expect(first.savePath).toBe(join(root, "Downloads", "report (1).pdf"));
        expect(second.savePath).toBe(join(root, "Downloads", "report (2).pdf"));
        expect(downloads.list().map((entry) => entry.filename)).toEqual(["report (2).pdf", "report (1).pdf"]);
    });

    it("reports its progress to the windows, coalesced, and its end", () => {
        const { downloads, options } = make();
        const item = new FakeItem("movie.mp4", 1000);
        const id = downloads.track(item);

        for (const received of [100, 200, 300]) {
            item.received = received;
            item.emit("updated", "progressing");
        }
        vi.advanceTimersByTime(250);
        expect(options.onChanged).toHaveBeenCalledTimes(1);
        expect(vi.mocked(options.onChanged).mock.calls[0]![0]).toEqual([
            { id, filename: "movie.mp4", state: "progressing", receivedBytes: 300, totalBytes: 1000, startedAt: 1_000 }
        ]);

        item.received = 1000;
        item.emit("done", "completed");
        onDisk.add(item.savePath);
        vi.advanceTimersByTime(250);
        expect(downloads.list()[0]).toMatchObject({ state: "completed", receivedBytes: 1000 });
        expect(downloads.list()[0]).not.toHaveProperty("path");
    });

    it("says so when its file has gone since", () => {
        const { downloads } = make();
        const item = new FakeItem("notes.txt");
        downloads.track(item);
        item.emit("done", "completed");

        expect(downloads.list()[0]).toMatchObject({ state: "completed", missing: true });
    });
});

describe("what the page may do to one", () => {
    it("opens a finished file and shows it in its folder, by id", async () => {
        const { downloads, options } = make();
        const item = new FakeItem("photo.jpg");
        const id = downloads.track(item);

        await downloads.command({ action: "open", id });
        expect(options.openPath).not.toHaveBeenCalled();

        item.emit("done", "completed");
        onDisk.add(item.savePath);
        await downloads.command({ action: "open", id });
        await downloads.command({ action: "reveal", id });
        expect(options.openPath).toHaveBeenCalledWith(item.savePath);
        expect(options.showInFolder).toHaveBeenCalledWith(item.savePath);
    });

    it("runs a program only when the person says yes in a native dialog", async () => {
        const confirmRun = vi.fn(async () => false);
        const { downloads, options } = make({ confirmRun });
        const item = new FakeItem("setup.EXE");
        const id = downloads.track(item);
        item.emit("done", "completed");
        onDisk.add(item.savePath);

        await downloads.command({ action: "open", id });
        expect(confirmRun).toHaveBeenCalledWith("setup.EXE");
        expect(options.openPath).not.toHaveBeenCalled();

        confirmRun.mockResolvedValueOnce(true);
        await downloads.command({ action: "open", id });
        expect(options.openPath).toHaveBeenCalledWith(item.savePath);
    });

    it("cancels a download that is cleared while it is still arriving", async () => {
        const { downloads } = make();
        const item = new FakeItem("big.zip");
        const id = downloads.track(item);

        expect(await downloads.command({ action: "clear", id })).toEqual([]);
        expect(item.cancelled).toBe(true);
    });

    it("clears everything finished and keeps what is still arriving", async () => {
        const { downloads } = make();
        const done = new FakeItem("a.txt");
        downloads.track(done);
        done.emit("done", "completed");
        const running = new FakeItem("b.txt");
        const runningId = downloads.track(running);

        const left = await downloads.command({ action: "clearAll" });
        expect(left.map((entry) => entry.id)).toEqual([runningId]);
        expect(running.cancelled).toBe(false);
    });
});

describe("the list across a restart", () => {
    it("is remembered, and a download that was still arriving comes back as failed", () => {
        const first = make();
        const finished = new FakeItem("kept.pdf");
        first.downloads.track(finished);
        finished.emit("done", "completed");
        onDisk.add(finished.savePath);
        first.downloads.track(new FakeItem("half.iso"));
        first.downloads.flush();

        const written = readFileSync(join(root, "state", "downloads.json"), "utf8");
        expect(written).toContain(finished.savePath);

        const second = make();
        expect(second.downloads.list().map((entry) => [entry.filename, entry.state])).toEqual([
            ["half.iso", "interrupted"],
            ["kept.pdf", "completed"]
        ]);
    });

    it("starts empty from a file it cannot read", () => {
        mkdirSync(join(root, "state"));
        writeFileSync(join(root, "state", "downloads.json"), "{not json");
        expect(make().downloads.list()).toEqual([]);
    });
});

describe("names", () => {
    it("keeps a name a name", () => {
        expect(safeFilename("..\\..\\evil.exe")).toBe("evil.exe");
        expect(safeFilename("a:b*c?.txt")).toBe("a_b_c_.txt");
        expect(safeFilename("trailing. ")).toBe("trailing");
        expect(safeFilename("..")).toBe("download");
    });

    it("knows a program when it sees one", () => {
        expect(isRunnable("Setup.MSI")).toBe(true);
        expect(isRunnable("script.ps1")).toBe(true);
        expect(isRunnable("report.pdf")).toBe(false);
    });
});
