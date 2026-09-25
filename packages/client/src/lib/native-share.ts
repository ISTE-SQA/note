import { logger } from "@/lib/logger";

/**
 * What another app shared into this one — the Android share sheet's "Note" (2026-09-25).
 *
 * The app copies what it was given and holds it (`packages/desktop/src/android/share.ts`); this is the
 * shell's side of that: what is waiting, fetched as `File`s from the origin, and the word back when
 * it has been placed or dismissed so the app can delete its copy. Feature-detected, like every other
 * part of the bridge: a browser and an app older than this have no `shares`, and nothing here runs.
 */

export interface IncomingShare {
    id: string;
    text?: string;
    subject?: string;
    files: IncomingFile[];
}

export interface IncomingFile {
    name: string;
    type: string;
    size: number;
    url: string;
}

interface Bridge {
    shares?: () => Promise<IncomingShare[] | null>;
    shareDone?: (id: string) => Promise<void>;
    onShare?: (listener: () => void) => () => void;
}

const bridge = (): Bridge | undefined => (globalThis as { note?: Bridge }).note;

/** Whether this app can receive shares at all. */
export function canReceiveShares(): boolean {
    return typeof bridge()?.shares === "function";
}

/**
 * Hands each waiting share to `receive` once — those waiting when the shell booted, and each that
 * arrives while it is open. Returns the unsubscribe.
 */
export function watchIncomingShares(receive: (share: IncomingShare) => void): () => void {
    const native = bridge();
    if (!native?.shares) {
        return () => {};
    }
    const seen = new Set<string>();
    const poll = async (): Promise<void> => {
        try {
            for (const share of (await native.shares?.()) ?? []) {
                if (!seen.has(share.id)) {
                    seen.add(share.id);
                    receive(share);
                }
            }
        } catch (error) {
            logger.warn("could not read what was shared", error);
        }
    };
    void poll();
    return native.onShare?.(() => void poll()) ?? (() => {});
}

/** The app may delete its copy: the share was placed, or the person closed the dialog. */
export function finishIncomingShare(id: string): void {
    void bridge()
        ?.shareDone?.(id)
        ?.catch(() => undefined);
}

/** The shared files, read from the app's origin as `File`s the upload path takes like any other. */
export async function sharedFiles(share: IncomingShare): Promise<File[]> {
    return Promise.all(
        share.files.map(async (file) => {
            const response = await fetch(file.url, { cache: "no-store" });
            if (!response.ok) {
                throw new Error(`${file.name} is no longer there to read`);
            }
            return new File([await response.blob()], file.name, { type: file.type });
        })
    );
}

/**
 * The share as one piece of text: the subject, then the text, the way a mail client puts a shared
 * link under its page title. A text that already starts with the subject is not given it twice.
 */
export function sharedText(share: Pick<IncomingShare, "text" | "subject">): string {
    const text = share.text?.trim() ?? "";
    const subject = share.subject?.trim() ?? "";
    if (!subject || text.startsWith(subject)) {
        return text;
    }
    return text ? `${subject}\n\n${text}` : subject;
}
