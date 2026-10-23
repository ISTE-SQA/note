import type { RenderMode } from "@note/protocol";

/** What a file container draws, decided from its type and name (`FileView`'s `kind`). */
export type FileKind = "image" | "video" | "pdf" | "office" | "text" | "other";

/**
 * Whether a file nobody has vouched for (§3.4) is drawn anyway, rather than described.
 *
 * The flag exists to stop a file rendering itself the moment it is on screen — a mail attachment that
 * runs a decoder over a stranger's bytes because a message was opened. Two kinds are exempt, each
 * because being drawn does not do that:
 *
 * - **A picture opened in its own pane.** Opening it is the asking; answering with a panel that says
 *   "show it anyway" is one click between a person and a photograph they chose to look at.
 * - **A video, wherever it is drawn** (ADR 0226). Its player does nothing until its button is pressed
 *   — {@link videoPreload} keeps it from reading so much as the file's header first — so the button
 *   *is* the asking, and the panel in front of it was a second button in front of the first. That
 *   panel was what a video embedded in a page looked like whenever its bytes were not vouched for,
 *   and the flag belongs to the bytes: the same clip arriving first through a chat or a mail, which
 *   mark what they mirror unsafe, made every later paste of it into a page a card instead of a player.
 *
 * - **A text file opened in its own pane.** Opening it is the asking, as for a picture, and drawing
 *   it runs nothing over the bytes but a UTF-8 decoder and this product's own markdown parser and
 *   grammars, which build elements and never pass markup through (`TextViewer`).
 *
 * A PDF and an Office file still wait to be asked, because opening one means running a document
 * format's interpreter over the bytes. A sidebar row draws nothing at all.
 */
export function drawsUnvouched(kind: FileKind, mode: RenderMode): boolean {
    if (kind === "video") {
        return mode === "full" || mode === "embed";
    }
    return (kind === "image" || kind === "text") && mode === "full";
}

/**
 * How much of a video its player may read before anybody presses play.
 *
 * `metadata` — the header, and in practice the first frame — for a file somebody vouched for, and for
 * one opened in its own pane, where opening it was the asking. `none` for a file nobody vouched for
 * drawn anywhere else: the player then fetches and decodes nothing until its button is pressed, which
 * is what lets {@link drawsUnvouched} draw it at all. Its still is left out for the same reason, so it
 * is a dark frame with a play button until then.
 */
export function videoPreload(vouched: boolean, mode: RenderMode): "metadata" | "none" {
    return vouched || mode === "full" ? "metadata" : "none";
}
