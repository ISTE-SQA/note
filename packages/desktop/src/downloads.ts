import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Logger } from "./logger.js";

/**
 * What the window downloaded, kept the way a browser keeps it (ADR 0194).
 *
 * Without this Electron asks, for every file, where to save it — a native save dialog for an
 * attachment somebody clicked, which no browser has done by default in a decade — and once the file is
 * written nothing in the window remembers it. So a person who downloaded something had to know where
 * they had put it, and go and find it in a file manager.
 *
 * This does what Chrome does: the file goes straight into the Downloads folder under a name that does
 * not overwrite anything already there, and the shell is told about it so the button beside the
 * window controls can list it, show its progress, open it and show it in its folder.
 *
 * **The page never sees a path.** Plugin code runs in the page (D4), and a full path says what the
 * account on this machine is called. The page names a download by its id and this process looks the
 * path up.
 */

export type DownloadState = "progressing" | "completed" | "cancelled" | "interrupted";

/** One row, as the shell draws it. */
export interface DownloadEntry {
    id: string;
    /** The file's name on disk, which is not always the name the server suggested: see `uniquePath`. */
    filename: string;
    state: DownloadState;
    receivedBytes: number;
    /** `0` when the server did not say how big it is. */
    totalBytes: number;
    startedAt: number;
    /** A finished download whose file has since been moved or deleted. Only ever set on `completed`. */
    missing?: boolean;
}

/** What is remembered about a row, which is the row plus where it is. */
interface Stored extends Omit<DownloadEntry, "missing"> {
    path: string;
}

/** The part of Electron's `DownloadItem` used here, so a test can hand over something else. */
export interface DownloadItemLike {
    getFilename(): string;
    getTotalBytes(): number;
    getReceivedBytes(): number;
    setSavePath(path: string): void;
    cancel(): void;
    on(event: "updated", listener: (event: unknown, state: "progressing" | "interrupted") => void): unknown;
    on(event: "done", listener: (event: unknown, state: "completed" | "cancelled" | "interrupted") => void): unknown;
}

export type DownloadCommand =
    | { action: "list" }
    | { action: "open"; id: string }
    | { action: "reveal"; id: string }
    | { action: "cancel"; id: string }
    | { action: "clear"; id: string }
    | { action: "clearAll" };

export interface DownloadsOptions {
    log: Logger;
    /** Where the list is written, so it outlives a restart as a browser's does. */
    file: string;
    /** The Downloads folder. Asked each time, because a person can move it while the app runs. */
    folder: () => string;
    /** Opens a file with the application the operating system would use. Resolves `""` or an error. */
    openPath: (path: string) => Promise<string>;
    showInFolder: (path: string) => void;
    /** Asks the person, natively, whether to run a program. The page cannot click a native dialog. */
    confirmRun: (filename: string) => Promise<boolean>;
    /** The list changed. Coalesced: a download reports progress far more often than a person reads it. */
    onChanged: (entries: DownloadEntry[]) => void;
    now?: () => number;
    exists?: (path: string) => boolean;
}

/** Past this the oldest finished rows are forgotten. The files are not touched. */
export const rememberedDownloads = 100;

/**
 * Files the operating system will *run* rather than show.
 *
 * Opening a download is one call from the page, and plugin code is in the page. A plugin that could
 * write a file into Downloads and then open it would be running a program on this machine. So opening
 * one of these asks first, in a dialog the page cannot reach — which is also what a browser does.
 */
const runnable = new Set([
    ".app",
    ".appimage",
    ".bat",
    ".cmd",
    ".com",
    ".command",
    ".cpl",
    ".deb",
    ".desktop",
    ".dmg",
    ".exe",
    ".hta",
    ".jar",
    ".js",
    ".jse",
    ".lnk",
    ".msc",
    ".msi",
    ".msix",
    ".msp",
    ".pif",
    ".pkg",
    ".ps1",
    ".py",
    ".reg",
    ".rpm",
    ".run",
    ".scr",
    ".sh",
    ".url",
    ".vb",
    ".vbe",
    ".vbs",
    ".ws",
    ".wsf",
    ".wsh"
]);

export function isRunnable(filename: string): boolean {
    return runnable.has(extname(filename).toLowerCase());
}

export class Downloads {
    private readonly entries: Stored[] = [];
    private readonly items = new Map<string, DownloadItemLike>();
    /** Paths promised to a download still being written, which `existsSync` cannot see yet. */
    private readonly claimed = new Set<string>();
    private timer: ReturnType<typeof setTimeout> | undefined;
    private readonly now: () => number;
    private readonly exists: (path: string) => boolean;

    constructor(private readonly options: DownloadsOptions) {
        this.now = options.now ?? Date.now;
        this.exists = options.exists ?? existsSync;
        this.load();
    }

    /**
     * Takes over a download Electron is about to start, and answers its id.
     *
     * Must be called synchronously inside `will-download`: a save path set later is too late, and
     * Electron has already opened its dialog.
     */
    track(item: DownloadItemLike): string {
        const id = randomUUID();
        const path = this.uniquePath(item.getFilename());
        this.claimed.add(path);
        item.setSavePath(path);
        this.items.set(id, item);

        const entry: Stored = {
            id,
            filename: basename(path),
            path,
            state: "progressing",
            receivedBytes: item.getReceivedBytes(),
            totalBytes: item.getTotalBytes(),
            startedAt: this.now()
        };
        this.entries.unshift(entry);
        this.trim();

        item.on("updated", (_event, state) => {
            entry.receivedBytes = item.getReceivedBytes();
            entry.totalBytes = item.getTotalBytes();
            // `interrupted` here is a pause the network imposed and Chromium may still resume. The row
            // says so only once `done` agrees.
            this.changed(false);
            if (state === "interrupted") {
                this.options.log.debug({ id }, "a download stalled");
            }
        });
        item.on("done", (_event, state) => {
            entry.state = state;
            entry.receivedBytes = item.getReceivedBytes();
            entry.totalBytes = item.getTotalBytes() || entry.receivedBytes;
            this.items.delete(id);
            this.claimed.delete(path);
            this.changed(true);
        });

        this.changed(true);
        return id;
    }

    list(): DownloadEntry[] {
        return this.entries.map(({ path, ...entry }) =>
            entry.state === "completed" && !this.exists(path) ? { ...entry, missing: true } : entry
        );
    }

    async command(command: DownloadCommand): Promise<DownloadEntry[]> {
        if (command.action === "clearAll") {
            // What a browser's "Clear all" does: forgets what is finished and leaves what is still
            // arriving, which is not history yet.
            const keep = this.entries.filter((entry) => entry.state === "progressing");
            this.entries.splice(0, this.entries.length, ...keep);
            this.changed(true);
            return this.list();
        }
        if (command.action === "list") {
            return this.list();
        }

        const entry = this.entries.find((candidate) => candidate.id === command.id);
        if (!entry) {
            return this.list();
        }
        switch (command.action) {
            case "open": {
                if (entry.state !== "completed" || !this.exists(entry.path)) {
                    break;
                }
                if (isRunnable(entry.filename) && !(await this.options.confirmRun(entry.filename))) {
                    break;
                }
                const failure = await this.options.openPath(entry.path);
                if (failure) {
                    this.options.log.warn({ failure }, "could not open a download");
                }
                break;
            }
            case "reveal":
                // A missing file is shown as its folder, which is where somebody would look for it.
                this.options.showInFolder(this.exists(entry.path) ? entry.path : dirname(entry.path));
                break;
            case "cancel":
                this.items.get(entry.id)?.cancel();
                break;
            case "clear": {
                // Clearing something still arriving is cancelling it: a row that disappears while the
                // bytes carry on landing would be a download nobody can see or stop.
                this.items.get(entry.id)?.cancel();
                this.items.delete(entry.id);
                this.entries.splice(this.entries.indexOf(entry), 1);
                this.changed(true);
                break;
            }
        }
        return this.list();
    }

    /** Writes anything pending and stops the timer. Called on quit. */
    flush(): void {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
        this.save();
    }

    /**
     * `name.ext`, or `name (1).ext`, `name (2).ext`… — the first that is neither on disk nor promised to
     * a download still in flight. Chrome's rule, and the reason two attachments called `report.pdf` do
     * not end up as one.
     */
    private uniquePath(suggested: string): string {
        const folder = this.options.folder();
        const name = safeFilename(suggested);
        const extension = extname(name);
        const stem = name.slice(0, name.length - extension.length);
        for (let attempt = 0; ; attempt++) {
            const candidate = join(folder, attempt === 0 ? name : `${stem} (${attempt})${extension}`);
            if (!this.claimed.has(candidate) && !this.exists(candidate)) {
                return candidate;
            }
        }
    }

    private trim(): void {
        while (this.entries.length > rememberedDownloads) {
            const index = this.entries.findLastIndex((entry) => entry.state !== "progressing");
            if (index === -1) {
                return;
            }
            this.entries.splice(index, 1);
        }
    }

    /**
     * Tells the windows, at most four times a second — progress arrives per network read — and writes
     * the list down when something other than a byte count moved.
     */
    private changed(settled: boolean): void {
        if (settled) {
            this.save();
        }
        if (this.timer) {
            return;
        }
        this.timer = setTimeout(() => {
            this.timer = undefined;
            this.options.onChanged(this.list());
        }, 250);
    }

    private load(): void {
        try {
            const parsed = JSON.parse(readFileSync(this.options.file, "utf8")) as unknown;
            if (!Array.isArray(parsed)) {
                return;
            }
            for (const value of parsed as Partial<Stored>[]) {
                if (typeof value?.id !== "string" || typeof value.path !== "string") {
                    continue;
                }
                this.entries.push({
                    id: value.id,
                    path: value.path,
                    filename: typeof value.filename === "string" ? value.filename : basename(value.path),
                    // A download that was arriving when the app last stopped did not finish.
                    state: value.state === "completed" || value.state === "cancelled" ? value.state : "interrupted",
                    receivedBytes: Number.isFinite(value.receivedBytes) ? Number(value.receivedBytes) : 0,
                    totalBytes: Number.isFinite(value.totalBytes) ? Number(value.totalBytes) : 0,
                    startedAt: Number.isFinite(value.startedAt) ? Number(value.startedAt) : 0
                });
            }
            this.trim();
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                this.options.log.warn({ err: error }, "could not read the download list; starting a new one");
            }
        }
    }

    private save(): void {
        try {
            mkdirSync(dirname(this.options.file), { recursive: true });
            const temporary = `${this.options.file}.tmp`;
            writeFileSync(temporary, JSON.stringify(this.entries));
            renameSync(temporary, this.options.file);
        } catch (error) {
            this.options.log.warn({ err: error }, "could not write the download list");
        }
    }
}

/**
 * A name that is a name and nothing else. Chromium has already taken the path out of what the server
 * suggested; this is the part Windows refuses on top of that, applied everywhere so a file downloaded
 * on Linux does not get a name its owner cannot copy to a Windows share.
 */
export function safeFilename(suggested: string): string {
    const cleaned = basename(suggested.replaceAll("\\", "/"))
        // eslint-disable-next-line no-control-regex
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
        .replace(/[. ]+$/, "")
        .trim();
    return cleaned === "" || cleaned === "." || cleaned === ".." ? "download" : cleaned;
}
