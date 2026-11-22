import type { HitLocation } from "@note/plugin-api";

/**
 * Where a mail is, out of the location the shell worked out for the row (ADR 0059).
 *
 * **The account and the mailbox, and not the thread between them.** A message hangs off a thread whose
 * title is its subject, so a faithful breadcrumb would print the subject in the muted line and then
 * again, in full, underneath it. What somebody says about where a mail is, is which account and which
 * folder.
 *
 * The shell's own subtractions have already happened: this is "Personal / INBOX" in the palette and
 * "INBOX" in the account's panel. `showing` is the third one and is this plugin's to make — **the
 * mailbox open in the view right now**. An account is one container holding every folder, so the shell
 * sees a search of the whole account whether the reader has INBOX open or nothing; only the client
 * knows which, and naming the open folder on every row is the same mistake one level down.
 *
 * An upstream hit (ADR 0062) has a synthetic entry for its mailbox, which is deliberate — the row
 * wants a *name*, and where the folder is not a container here that is still the true one.
 */
export function placeOfHit(location: HitLocation, showing?: string): string {
    return location.entries
        .filter((entry) => entry.type === "mail-account" || entry.type === "mail-folder")
        .filter((entry) => entry.id !== showing)
        .map((entry) => entry.title)
        .join(" / ");
}
