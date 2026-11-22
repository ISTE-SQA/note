/**
 * What the desktop app downloaded, as its main process reports it to the shell (ADR 0194).
 *
 * The list lives in the main process — it outlives the window, and it is shared by every window — and
 * the shell is its view: filled once, replaced whenever the app says it changed, and acted on by id.
 * **The page never sees a path**: plugin code runs in the page (D4), and a full path says what the
 * account on this machine is called.
 *
 * The main process is older than the shell as often as not (ADR 0002), so the shell checks every
 * field of what arrives rather than trusting these types.
 */

/** Every state a download can be in, for a reader that checks what the app sent. */
export const downloadStates = ["progressing", "completed", "cancelled", "interrupted"] as const;

/** See {@link downloadStates}. */
export type DownloadState = (typeof downloadStates)[number];

/** One row, as the shell draws it. */
export interface DownloadEntry {
    id: string;
    /** The file's name on disk, which is not always the name the server suggested. */
    filename: string;
    state: DownloadState;
    receivedBytes: number;
    /** `0` when the server did not say how big it is. */
    totalBytes: number;
    startedAt: number;
    /** A finished download whose file has since been moved or deleted. Only ever set on `completed`. */
    missing?: boolean;
}

/** What the shell can ask of the list, by a download's id. `list` changes nothing and answers the rows. */
export type DownloadCommand =
    | { action: "list" }
    | { action: "open"; id: string }
    | { action: "reveal"; id: string }
    | { action: "cancel"; id: string }
    | { action: "clear"; id: string }
    | { action: "clearAll" };
