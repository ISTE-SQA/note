import { completionStatus } from "@codemirror/autocomplete";
import { insertNewlineAndIndent } from "@codemirror/commands";
import { Prec, type Extension } from "@codemirror/state";
import { keymap } from "@codemirror/view";

/**
 * Enter sends; Shift-Enter starts a line.
 *
 * The convention every chat client shares, and the one thing a message box does differently from a
 * document: in a page the Return key is a paragraph, and in a conversation it is the message. The
 * editor is the same editor either way (`note-composer`), so this is an extension a composer adds
 * rather than a mode the editor has.
 *
 * Two details it would be wrong to leave out:
 *
 * - **A slash menu wins.** With the completion list open, Return picks the highlighted command —
 *   `completionStatus` is asked first and the key handed back, so typing `/embed` and pressing Return
 *   does not post the word "/embed" to the room.
 * - **`Prec.high`.** CodeMirror's default keymap binds Return to a newline, and the default keymap is
 *   part of the editor's own setup rather than of the composer's list of extensions.
 */
export function sendOnEnter(send: () => void): Extension {
    return Prec.high(
        keymap.of([
            {
                key: "Enter",
                run: (view) => {
                    if (completionStatus(view.state) !== null) {
                        return false;
                    }
                    send();
                    return true;
                }
            },
            { key: "Shift-Enter", run: insertNewlineAndIndent }
        ])
    );
}
