import { completionStatus } from "@codemirror/autocomplete";
import { insertNewlineAndIndent } from "@codemirror/commands";
import { Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";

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
 * - **A slash menu wins — but only an open one.** With the completion list showing, Return picks the
 *   highlighted command, so typing `/embed` and pressing Return does not post the word "/embed" to the
 *   room. `completionStatus` has **three** answers and only one of them is that: `"active"` is a list
 *   on screen, `"pending"` is a source still thinking with nothing drawn yet, and the first version of
 *   this treated them alike. Every source runs on every keystroke, so `"pending"` is what the status is
 *   for a moment after each letter — and a message typed at speed and sent with no pause simply did not
 *   go. Measured, with the same text and the same room: nothing at all sent when Return followed the
 *   last letter immediately, sent when it came 100ms later. It looks exactly like a flaky server, and
 *   the only reason it was ever found is that a probe types faster than a person.
 * - **Two precedences, and they are not the same one.** CodeMirror's default keymap binds Return to a
 *   newline, and the default keymap is part of the editor's own setup rather than of the composer's
 *   list of extensions — so both of these have to sit above it. But they sit on opposite sides of the
 *   **block-embed** keymap (`embed-select.ts`), which binds Return *and* Shift-Return to "open a line
 *   under this card" whenever a card is selected, at `Prec.high`, ahead of this file because
 *   `setup.ts` assembles it first.
 *
 *   `Enter` is therefore `Prec.highest`: a message box with a card in it is still a message box, and
 *   Return in one posts the message. It did not — a container dropped into the composer leaves its
 *   card selected, so Return opened a line under it and the message sat there. Reported 2026-09-16.
 *
 *   `Shift-Enter` stays at `Prec.high`, **below** the embed keymap on purpose. There the card's own
 *   answer is the right one: a new line under the card rather than at the parked caret, which is a
 *   position chosen so the DOM can hold it and not one anybody is looking at (reported 2026-09-04).
 *
 * **The text goes with the keystroke.** A composer is bound to a CRDT and the editor's changes reach
 * that document *asynchronously* — so a message typed quickly and sent immediately was, at the moment
 * Enter arrived, an empty document as far as anybody asking the CRDT was concerned. The composer asked
 * the CRDT, decided there was nothing to send, and did nothing at all: no message, no error, the text
 * still sitting in the box. Measured, on a room and a keyboard with no pause between the last letter
 * and Return: nothing sent at 0ms, sent at 100ms. It is exactly the sort of failure that looks like a
 * flaky server. `view.state` is the authority at the instant the key is pressed, so that is what is
 * handed over.
 *
 * **Not on the phone** (2026-09-25). A phone's keyboard has one key where a desk has two: there is no
 * Shift-Return to reach for, so a composer that sent on Return was a composer in which nobody could
 * start a second line — and a thumb that meant "new line" posted half a message. On the phone shell
 * Return is a line break like on a page, the keyboard is asked to label it as one (`enterkeyhint`),
 * and the send button is the only way out, which is what every chat app on a phone does. Asked at
 * the keystroke rather than when the editor is built: the shell becomes the phone's and stops being
 * it as a browser window is resized, and the composer outlives that.
 */
export function sendOnEnter(send: (text: string) => void): Extension {
    return [
        EditorView.contentAttributes.of(() => ({ enterkeyhint: phoneShell() ? "enter" : "send" })),
        Prec.highest(
            keymap.of([
                {
                    key: "Enter",
                    run: (view) => {
                        if (completionStatus(view.state) === "active" || phoneShell()) {
                            return false;
                        }
                        send(view.state.doc.toString());
                        return true;
                    }
                }
            ])
        ),
        Prec.high(keymap.of([{ key: "Shift-Enter", run: insertNewlineAndIndent }]))
    ];
}

/**
 * Whether the shell is the phone's (ADR 0210). The shell marks `<html>` with `data-phone` while it is;
 * a composer is in a plugin's shadow root, but the document it is in is the shell's.
 */
function phoneShell(): boolean {
    return typeof document !== "undefined" && document.documentElement.hasAttribute("data-phone");
}

/**
 * ↑ in an **empty** box means "what I just said" — the other convention every chat client shares.
 *
 * Only when there is nothing in the box, which is what makes it safe to take a key that otherwise
 * moves the caret: in a box with anything at all in it, ↑ is the line above and this hands the key
 * straight back. So the gesture cannot interrupt somebody writing, and needs no modifier to say so.
 *
 * `recall` answers whether it found anything to recall. It returning `false` — nothing of mine is
 * within the server's editing window, or there is no last message — leaves the key unhandled, which
 * in an empty document does nothing visible. That is the right nothing: a box that flashed or beeped
 * would be a box telling you off for trying.
 */
export function editOnUp(recall: () => boolean): Extension {
    return Prec.high(
        keymap.of([
            {
                key: "ArrowUp",
                run: (view) => {
                    // `"active"` only, for the reason `sendOnEnter` gives at length: `"pending"` is
                    // the status for a moment after every keystroke, and this key has to work then.
                    if (completionStatus(view.state) === "active" || view.state.doc.length > 0) {
                        return false;
                    }
                    return recall();
                }
            }
        ])
    );
}
