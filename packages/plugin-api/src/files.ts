/**
 * A dropped file's contents as text, for a type whose `importFile` reads source — a page, a diagram.
 *
 * Three things every such type would otherwise get wrong on its own:
 *
 * - **Line endings are made `\n`.** A file saved on Windows has `\r\n` on every line, and an editor
 *   that counts a `\r\n` as one character puts every offset after the first line in the wrong place
 *   (the paste in `editor-document/clipboard.ts` crashed on exactly that).
 * - **A byte-order mark is dropped.** Notepad writes one, and it would be the first character of the
 *   page — invisible, and in front of the heading.
 * - **Something that is not text is refused**, by the NUL bytes no text file has. `file.text()`
 *   decodes anything, so a `.txt` that is really a binary would become a page of replacement
 *   characters; throwing instead lets the shell keep it as the file it is.
 */
export async function readTextFile(file: Blob): Promise<string> {
    const text = await file.text();
    if (text.includes("\u0000")) {
        throw new Error("This file is not text.");
    }
    return text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
}
