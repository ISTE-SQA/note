import { logger } from "@/lib/logger";
import { computed, ref, type Ref } from "vue";

/**
 * What the desktop app downloaded, as the shell's own state (ADR 0194).
 *
 * The list lives in the main process — it outlives the window, and it is shared by every window — and
 * this is the window's view of it: filled once, replaced whenever the app says it changed, and acted
 * on by id. The page never holds a path.
 *
 * A browser has its own downloads UI and needs none of this, so there it follows nothing.
 */

export type DownloadState = "progressing" | "completed" | "cancelled" | "interrupted";

export interface DownloadEntry {
    id: string;
    filename: string;
    state: DownloadState;
    receivedBytes: number;
    /** `0` when the size is not known. */
    totalBytes: number;
    startedAt: number;
    /** A finished download whose file has been moved or deleted since. */
    missing?: boolean;
}

export type DownloadCommand = { action: "open" | "reveal" | "cancel" | "clear"; id: string } | { action: "clearAll" };

/** Where the list comes from: the desktop app's bridge, or a test's stand-in. */
export interface DownloadsSource {
    list(): Promise<unknown>;
    act(command: DownloadCommand): Promise<unknown>;
    onChanged(listener: (entries: unknown) => void): () => void;
    onStarted(listener: (id: string) => void): () => void;
}

interface Bridge {
    desktop?: boolean;
    downloads?: (command?: DownloadCommand) => Promise<unknown>;
    onDownloadsChanged?: (listener: (entries: unknown) => void) => () => void;
    onDownloadStarted?: (listener: (id: string) => void) => () => void;
}

export const downloads: Ref<DownloadEntry[]> = ref([]);

/** Whether the popup is open. The store's, because a download starting opens it from outside. */
export const downloadsOpen = ref(false);

/**
 * The download that opened the popup by starting, while that is why it is open. The popup gives it a
 * moment's highlight, and closes itself again if nobody reaches for it — a person who clicked a link
 * wanted to see that something happened, not to have a panel parked over their work.
 */
export const justStarted: Ref<string | undefined> = ref(undefined);

/** The downloads still running, for the button's badge and {@link overallProgress}. */
export const inProgress = computed(() => downloads.value.filter((entry) => entry.state === "progressing"));

/**
 * All the running downloads as one fraction, for the ring around the button, or `undefined` when one
 * of them does not know its size — a ring that jumps backwards when a second download starts is
 * worse than a spinner.
 */
export const overallProgress = computed(() => {
    const running = inProgress.value;
    if (running.length === 0 || running.some((entry) => entry.totalBytes <= 0)) {
        return undefined;
    }
    const total = running.reduce((sum, entry) => sum + entry.totalBytes, 0);
    const received = running.reduce((sum, entry) => sum + Math.min(entry.receivedBytes, entry.totalBytes), 0);
    return received / total;
});

let source: DownloadsSource | undefined;

function bridgeSource(bridge: Bridge): DownloadsSource | undefined {
    const call = bridge.downloads;
    if (bridge.desktop !== true || typeof call !== "function") {
        return undefined;
    }
    return {
        list: () => call(),
        act: (command) => call(command),
        onChanged: (listener) => bridge.onDownloadsChanged?.(listener) ?? (() => {}),
        onStarted: (listener) => bridge.onDownloadStarted?.(listener) ?? (() => {})
    };
}

/** The source this shell should read, or `undefined` for none: a browser, or an app that predates downloads. */
function pickSource(): DownloadsSource | undefined {
    return bridgeSource((globalThis as { note?: Bridge }).note ?? {});
}

/**
 * The entries an answer holds, dropping whatever is not one.
 *
 * The main process is older than the shell as often as not (ADR 0002), so every field is checked
 * rather than trusted: a missing size is "unknown", never `NaN` bytes.
 */
export function readEntries(value: unknown): DownloadEntry[] {
    if (!Array.isArray(value)) {
        return [];
    }
    const states: DownloadState[] = ["progressing", "completed", "cancelled", "interrupted"];
    const number = (candidate: unknown): number =>
        typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0 ? candidate : 0;
    return value.flatMap((raw): DownloadEntry[] => {
        const entry = raw as Partial<DownloadEntry> | null;
        if (!entry || typeof entry.id !== "string" || typeof entry.filename !== "string") {
            return [];
        }
        return [
            {
                id: entry.id,
                filename: entry.filename,
                state: states.includes(entry.state as DownloadState) ? (entry.state as DownloadState) : "interrupted",
                receivedBytes: number(entry.receivedBytes),
                totalBytes: number(entry.totalBytes),
                startedAt: number(entry.startedAt),
                ...(entry.missing === true && { missing: true })
            }
        ];
    });
}

/** Starts following the list. Returns the unsubscribe; safe to call where there is nothing to follow. */
export function watchDownloads(from: DownloadsSource | undefined = pickSource()): () => void {
    source = from;
    if (!from) {
        return () => {};
    }
    void from
        .list()
        .then((entries) => (downloads.value = readEntries(entries)))
        .catch((error: unknown) => logger.warn("could not list the downloads", error));

    const stopChanged = from.onChanged((entries) => {
        downloads.value = readEntries(entries);
        // The last row went — cleared from another window, say. Nothing to hold a popup open over.
        if (downloads.value.length === 0) {
            downloadsOpen.value = false;
        }
    });
    const stopStarted = from.onStarted((id) => {
        // Listed first: the app says a download started before its coalesced list says so, and the
        // popup has no button to open from while the list is still empty.
        void from
            .list()
            .then((entries) => {
                downloads.value = readEntries(entries);
                if (downloads.value.some((entry) => entry.id === id)) {
                    justStarted.value = id;
                    downloadsOpen.value = true;
                }
            })
            .catch((error: unknown) => logger.warn("could not list the downloads", error));
    });
    return () => {
        stopChanged();
        stopStarted();
        if (source === from) {
            source = undefined;
        }
    };
}

async function act(command: DownloadCommand): Promise<void> {
    if (!source) {
        return;
    }
    try {
        downloads.value = readEntries(await source.act(command));
        if (downloads.value.length === 0) {
            downloadsOpen.value = false;
        }
    } catch (error) {
        logger.warn("the desktop app could not do that to a download", error);
    }
}

/** Asks the desktop app to open a finished download. A no-op in a browser; failures are logged, not thrown. */
export const openDownload = (id: string): Promise<void> => act({ action: "open", id });
/** Asks the desktop app to show a download in the file manager. Same failure contract as {@link openDownload}. */
export const revealDownload = (id: string): Promise<void> => act({ action: "reveal", id });
/** Asks the desktop app to cancel a running download. Same failure contract as {@link openDownload}. */
export const cancelDownload = (id: string): Promise<void> => act({ action: "cancel", id });
/** Removes one entry from the desktop app's list; the file stays. Closes the popup if the list empties. */
export const clearDownload = (id: string): Promise<void> => act({ action: "clear", id });
/** Clears the whole list in the desktop app, which closes the popup. Files on disk are untouched. */
export const clearAllDownloads = (): Promise<void> => act({ action: "clearAll" });
