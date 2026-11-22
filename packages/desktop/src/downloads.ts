import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
    /**
     * Asks the person, natively, whether to open a file. The page cannot click a native dialog. Only
     * an `unknown` format offers to stop asking; a `program` always asks.
     */
    confirmOpen: (filename: string, risk: Exclude<OpenRisk, "known">) => Promise<OpenAnswer>;
    /** Where the extensions somebody said not to ask about again are written. */
    trustFile: string;
    /** The list changed. Coalesced: a download reports progress far more often than a person reads it. */
    onChanged: (entries: DownloadEntry[]) => void;
    now?: () => number;
    exists?: (path: string) => boolean;
}

/** Past this the oldest finished rows are forgotten. The files are not touched. */
export const rememberedDownloads = 100;

/**
 * How much opening a file can do, which decides whether opening it asks first (ADR 0194).
 *
 * Opening a download is one call from the page, and plugin code is in the page. A plugin that could
 * write a file into Downloads and then open it would be doing whatever that file does when it is
 * opened. So the answer is decided here, by the name on disk, in three parts:
 *
 * - **`program`** — something the operating system *runs*, or hands to something that runs what is in
 *   it: executables, installers, scripts, shortcuts, disk images, macro-enabled Office files. Always
 *   asks, and cannot be told to stop. So does a file with no extension at all, which on Linux and macOS
 *   is what a program usually looks like.
 * - **`known`** — a fixed list of formats that open in a viewer: documents, pictures, audio, video,
 *   archives. Never asks; a dialog before every PDF teaches people to click through dialogs. RTF, EPUB,
 *   TIFF and ICO are deliberately not on it: their parsers have a long record of exploitable bugs and
 *   they are rare enough in a workspace that asking once, rememberably, costs nothing.
 * - **`unknown`** — everything else. Asks, with "don't ask again for these files", remembered per
 *   extension on this machine.
 *
 * The dialog is native, so the page cannot answer it.
 */
export type OpenRisk = "program" | "known" | "unknown";

const programs = new Set([
    // Windows executables, installers and the things that run one.
    ".exe",
    ".com",
    ".scr",
    ".pif",
    ".cpl",
    ".msc",
    ".msi",
    ".msix",
    ".msixbundle",
    ".msp",
    ".msu",
    ".appx",
    ".appxbundle",
    ".application",
    ".gadget",
    ".hta",
    ".inf",
    ".lnk",
    ".reg",
    ".scf",
    ".url",
    ".website",
    ".settingcontent-ms",
    ".diagcab",
    ".appref-ms",
    ".appinstaller",
    ".cab",
    ".dll",
    ".ocx",
    ".sys",
    ".xll",
    ".ade",
    ".adp",
    ".accde",
    ".mde",
    ".mda",
    ".mst",
    ".wsb",
    ".rdp",
    ".chm",
    ".hlp",
    ".xbap",
    // Windows files that are not programs but make Explorer, Excel or the shell reach for one: a help
    // file runs script, a web query and a symbolic-link spreadsheet fetch and evaluate, a library or
    // search connector points Explorer at a remote share, a theme loads a cursor and a wallpaper from
    // wherever it names, and a scriptlet is a COM object.
    ".iqy",
    ".rqy",
    ".dqy",
    ".oqy",
    ".slk",
    ".library-ms",
    ".search-ms",
    ".searchconnector-ms",
    ".theme",
    ".themepack",
    ".deskthemepack",
    ".wsc",
    ".sct",
    // Scripts, wherever an interpreter is associated with them.
    ".bat",
    ".cmd",
    ".ps1",
    ".psm1",
    ".psd1",
    ".ps1xml",
    ".psc1",
    ".vb",
    ".vbe",
    ".vbs",
    ".js",
    ".jse",
    ".mjs",
    ".cjs",
    ".ws",
    ".wsf",
    ".wsh",
    ".sh",
    ".bash",
    ".zsh",
    ".csh",
    ".command",
    ".py",
    ".pyw",
    ".pl",
    ".rb",
    ".php",
    ".jar",
    ".jnlp",
    ".scpt",
    ".scptd",
    ".applescript",
    // Linux and macOS packages and launchers.
    ".app",
    ".appimage",
    ".run",
    ".desktop",
    ".deb",
    ".rpm",
    ".pkg",
    ".mpkg",
    ".dmg",
    ".workflow",
    ".action",
    ".terminal",
    ".tool",
    ".webloc",
    ".inetloc",
    ".fileloc",
    ".mobileconfig",
    ".prefpane",
    ".kext",
    ".plugin",
    ".snap",
    ".flatpak",
    ".flatpakref",
    // A page opened from Downloads is opened by the browser at a `file:` origin, where its script can
    // read other local files in some browsers and can dress itself up as anything in all of them. An
    // SVG is a page for this purpose.
    ".html",
    ".htm",
    ".xhtml",
    ".xht",
    ".shtml",
    ".mht",
    ".mhtml",
    ".svg",
    ".svgz",
    // Disk images, which mount and can carry any of the above.
    ".iso",
    ".img",
    ".vhd",
    ".vhdx",
    ".sparseimage",
    ".sparsebundle",
    // Office files that carry macros.
    ".docm",
    ".dotm",
    ".xlsm",
    ".xltm",
    ".xlam",
    ".pptm",
    ".potm",
    ".ppam",
    ".ppsm",
    ".sldm"
]);

const known = new Set([
    // Text and documents.
    ".pdf",
    ".txt",
    ".md",
    ".csv",
    ".tsv",
    ".log",
    ".docx",
    ".xlsx",
    ".pptx",
    ".odt",
    ".ods",
    ".odp",
    // Pictures.
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".bmp",
    ".heic",
    ".heif",
    ".avif",
    // Audio and video.
    ".mp3",
    ".wav",
    ".flac",
    ".ogg",
    ".oga",
    ".opus",
    ".m4a",
    ".aac",
    ".mp4",
    ".m4v",
    ".mov",
    ".mkv",
    ".webm",
    ".avi",
    // Archives, which open to show what is in them.
    ".zip",
    ".7z",
    ".rar",
    ".tar",
    ".gz",
    ".tgz",
    ".bz2",
    ".xz"
]);

/** The extension a remembered answer is filed under: lower case, with the dot. `""` for none. */
export function extensionOf(filename: string): string {
    return extname(filename).toLowerCase();
}

/**
 * How risky it is to open a file of this name: a program (no extension counts as one), a format
 * this app knows, or one it does not.
 */
export function openRisk(filename: string): OpenRisk {
    const extension = extensionOf(filename);
    if (extension === "" || programs.has(extension)) {
        return "program";
    }
    return known.has(extension) ? "known" : "unknown";
}

/** What the person answered: whether to open, and — for an unknown format only — to stop asking. */
export interface OpenAnswer {
    open: boolean;
    remember: boolean;
}

/**
 * The download list (ADR 0194): tracks each download into the Downloads folder, keeps the list on
 * disk, and opens, reveals, cancels and clears rows on the page's request.
 */
export class Downloads {
    private readonly entries: Stored[] = [];
    private readonly items = new Map<string, DownloadItemLike>();
    /** Paths promised to a download still being written, which `existsSync` cannot see yet. */
    private readonly claimed = new Set<string>();
    private timer: ReturnType<typeof setTimeout> | undefined;
    private readonly now: () => number;
    private readonly exists: (path: string) => boolean;
    /** Unknown extensions the person said to stop asking about. Never consulted for a `program`. */
    private readonly trusted = new Set<string>();

    constructor(private readonly options: DownloadsOptions) {
        this.now = options.now ?? Date.now;
        this.exists = options.exists ?? existsSync;
        this.load();
        this.loadTrusted();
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
                if (!(await this.mayOpen(entry.filename))) {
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

    private async mayOpen(filename: string): Promise<boolean> {
        const risk = openRisk(filename);
        if (risk === "known" || (risk === "unknown" && this.trusted.has(extensionOf(filename)))) {
            return true;
        }
        const answer = await this.options.confirmOpen(filename, risk);
        if (answer.open && answer.remember && risk === "unknown") {
            this.trusted.add(extensionOf(filename));
            this.saveTrusted();
        }
        return answer.open;
    }

    private loadTrusted(): void {
        try {
            const parsed = JSON.parse(readFileSync(this.options.trustFile, "utf8")) as { open?: unknown };
            for (const extension of Array.isArray(parsed.open) ? parsed.open : []) {
                // Checked again on the way in: a program's extension written into the file by hand, or
                // by an older build, still asks.
                if (typeof extension === "string" && openRisk(`file${extension}`) === "unknown") {
                    this.trusted.add(extension.toLowerCase());
                }
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                this.options.log.warn({ err: error }, "could not read which downloads open without asking");
            }
        }
    }

    private saveTrusted(): void {
        try {
            mkdirSync(dirname(this.options.trustFile), { recursive: true, mode: 0o700 });
            const temporary = `${this.options.trustFile}.tmp`;
            writePrivate(temporary, JSON.stringify({ open: [...this.trusted].sort() }));
            renameSync(temporary, this.options.trustFile);
        } catch (error) {
            this.options.log.warn({ err: error }, "could not write which downloads open without asking");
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
            mkdirSync(dirname(this.options.file), { recursive: true, mode: 0o700 });
            const temporary = `${this.options.file}.tmp`;
            writePrivate(temporary, JSON.stringify(this.entries));
            renameSync(temporary, this.options.file);
        } catch (error) {
            this.options.log.warn({ err: error }, "could not write the download list");
        }
    }
}

/**
 * A file only this account can read, as `session.json` is. The download list names files and folders
 * under the person's profile, which says what the account is called and what they have been reading.
 *
 * The mode is given on create and set again afterwards, because `writeFileSync` applies it only to a
 * file it makes, and a `.tmp` left behind by an older build keeps whatever mode it had.
 */
function writePrivate(path: string, data: string): void {
    writeFileSync(path, data, { mode: 0o600 });
    chmodSync(path, 0o600);
}

/**
 * A name that is a name and nothing else. Chromium has already taken the path out of what the server
 * suggested; this is the part Windows refuses on top of that, applied everywhere so a file downloaded
 * on Linux does not get a name its owner cannot copy to a Windows share.
 */
export function safeFilename(suggested: string): string {
    const cleaned = basename(suggested.replaceAll("\\", "/"))
        // Format characters — the bidirectional overrides and isolates, zero-width joiners and the
        // like — are invisible and change how the rest reads: `report\u202Efdp.exe` is drawn as
        // `reportexe.pdf` in the list and in the dialog that asks before opening it. Nothing with an
        // honest name needs one.
        .replace(/\p{Cf}/gu, "")
        // eslint-disable-next-line no-control-regex
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
        .replace(/[. ]+$/, "")
        .trim();
    return cleaned === "" || cleaned === "." || cleaned === ".." ? "download" : cleaned;
}
