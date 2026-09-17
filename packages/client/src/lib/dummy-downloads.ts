import type { DownloadCommand, DownloadsSource } from "@/state/downloads";
import { toast } from "vue-sonner";

/**
 * A pretend download list, for trying the downloads UI in a browser (ADR 0194). Temporary.
 *
 * It behaves like the desktop app's: a download in flight advances and finishes, "open" and "show in
 * folder" say what they would have done, and clearing forgets. A new download arrives a few seconds
 * after the shell starts, so the popup opening by itself can be seen, and `noteDownloads.simulate()`
 * in the console starts another. Nothing here touches the disk or the network.
 */

interface Row {
    id: string;
    filename: string;
    state: "progressing" | "completed" | "cancelled" | "interrupted";
    receivedBytes: number;
    totalBytes: number;
    startedAt: number;
    missing?: boolean;
}

const MB = 1_000_000;

export function dummyDownloads(): DownloadsSource {
    const now = Date.now();
    const minutes = (count: number): number => now - count * 60_000;
    let serial = 0;
    const id = (): string => `dummy-${++serial}`;

    const rows: Row[] = [
        { id: id(), filename: "Q3 planning — final.pdf", state: "progressing", receivedBytes: 4.2 * MB, totalBytes: 18.5 * MB, startedAt: minutes(0) },
        { id: id(), filename: "screenshot-2026-09-17.png", state: "completed", receivedBytes: 842_000, totalBytes: 842_000, startedAt: minutes(3) },
        { id: id(), filename: "meeting-notes.md", state: "completed", receivedBytes: 12_400, totalBytes: 12_400, startedAt: minutes(12) },
        { id: id(), filename: "dataset-export-with-a-really-long-name-that-does-not-fit-on-one-line.csv", state: "completed", receivedBytes: 63 * MB, totalBytes: 63 * MB, startedAt: minutes(40) },
        { id: id(), filename: "installer.exe", state: "cancelled", receivedBytes: 11 * MB, totalBytes: 96 * MB, startedAt: minutes(55) },
        { id: id(), filename: "lecture-recording.mp4", state: "interrupted", receivedBytes: 310 * MB, totalBytes: 1200 * MB, startedAt: minutes(90) },
        { id: id(), filename: "old-draft.docx", state: "completed", receivedBytes: 48_000, totalBytes: 48_000, startedAt: minutes(60 * 5), missing: true },
        { id: id(), filename: "invoice-0042.pdf", state: "completed", receivedBytes: 220_000, totalBytes: 220_000, startedAt: minutes(60 * 26) },
        { id: id(), filename: "diagram.svg", state: "completed", receivedBytes: 31_000, totalBytes: 31_000, startedAt: minutes(60 * 30) },
        { id: id(), filename: "archive.zip", state: "completed", receivedBytes: 245 * MB, totalBytes: 245 * MB, startedAt: minutes(60 * 50) },
        { id: id(), filename: "thesis-v7.pdf", state: "completed", receivedBytes: 3.1 * MB, totalBytes: 3.1 * MB, startedAt: minutes(60 * 72) },
        { id: id(), filename: "photo.jpg", state: "completed", receivedBytes: 2.4 * MB, totalBytes: 2.4 * MB, startedAt: minutes(60 * 100) }
    ];

    const changed = new Set<(entries: unknown) => void>();
    const started = new Set<(id: string) => void>();
    const snapshot = (): Row[] => rows.map((row) => ({ ...row }));
    const emit = (): void => changed.forEach((listener) => listener(snapshot()));

    // Advances whatever is in flight, like the app's progress events.
    setInterval(() => {
        let moved = false;
        for (const row of rows) {
            if (row.state !== "progressing") {
                continue;
            }
            row.receivedBytes = Math.min(row.totalBytes, row.receivedBytes + row.totalBytes * 0.04);
            if (row.receivedBytes >= row.totalBytes) {
                row.state = "completed";
            }
            moved = true;
        }
        if (moved) {
            emit();
        }
    }, 400);

    const names = ["report.pdf", "slides.pptx", "notes.txt", "budget.xlsx", "photo-album.zip", "song.mp3"];
    const simulate = (): void => {
        const row: Row = {
            id: id(),
            filename: names[serial % names.length]!,
            state: "progressing",
            receivedBytes: 0,
            totalBytes: (2 + (serial % 5) * 7) * MB,
            startedAt: Date.now()
        };
        rows.unshift(row);
        emit();
        started.forEach((listener) => listener(row.id));
    };
    (globalThis as { noteDownloads?: unknown }).noteDownloads = { simulate };
    setTimeout(simulate, 4000);

    return {
        list: async () => snapshot(),
        act: async (command: DownloadCommand) => {
            if (command.action === "clearAll") {
                const keep = rows.filter((row) => row.state === "progressing");
                rows.splice(0, rows.length, ...keep);
            } else {
                const row = rows.find((candidate) => candidate.id === command.id);
                if (row) {
                    if (command.action === "open") {
                        toast(`Would open “${row.filename}”`);
                    } else if (command.action === "reveal") {
                        toast(`Would show “${row.filename}” in its folder`);
                    } else if (command.action === "cancel") {
                        row.state = "cancelled";
                    } else {
                        rows.splice(rows.indexOf(row), 1);
                    }
                }
            }
            queueMicrotask(emit);
            return snapshot();
        },
        onChanged: (listener) => {
            changed.add(listener);
            return () => changed.delete(listener);
        },
        onStarted: (listener) => {
            started.add(listener);
            return () => started.delete(listener);
        }
    };
}
