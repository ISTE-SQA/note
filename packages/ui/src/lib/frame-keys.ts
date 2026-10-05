/**
 * The shell's shortcuts, from inside a frame.
 *
 * A frame is a document of its own, so a key pressed while the focus is in one is that document's
 * event and never reaches the window the shell listens on (`keybindings.ts` in the client). Reading a
 * mail and pressing `Ctrl+F` therefore did nothing — nor `Mod+K`, `Alt+W`, or any other chord — for as
 * long as the caret was in the sender's HTML, which is most of the time somebody is reading one.
 *
 * So the keys are offered on. **Offered, and only some of them**, because a frame is the one place in
 * the product where the content is a stranger's, and VS Code's webviews show what goes wrong when the
 * host trusts what comes out of one: a script in the frame forged keystrokes, the host ran them as
 * the user's, and the user's shortcuts became the page's API. Three rules keep this from being that:
 *
 * 1. **Only `isTrusted` events.** A key that the browser did not produce from a real keyboard is never
 *    forwarded. The frames this is for carry no `allow-scripts` and cannot make one anyway; the check
 *    is what still holds if somebody adds the attribute.
 * 2. **Only shortcuts.** A chord with Ctrl, Alt or Meta held, or a bare modifier — the shell's
 *    double-tap Shift is a press and a release of one. Never a character, Enter, Space, Tab or an
 *    arrow: those are how the reader moves through the mail, and nothing global is bound to them.
 * 3. **Never the reader's own text chords.** Copy and select-all mean the selection in the frame, and
 *    no binding anywhere may take them from it.
 *
 * And the forwarded copy is dispatched **on the window**, not on the frame element: it reaches the
 * listeners that are there for global shortcuts and nothing on the way, so an ancestor in the plugin
 * that reacts to keys — a list that deletes on Delete — never hears a key from inside a mail. The
 * original is cancelled only when somebody claimed the copy, so the browser keeps every key the shell
 * does not want, including its own find-in-frame for a chord nothing is bound to.
 */

const MODIFIERS = new Set(["Control", "Shift", "Alt", "Meta", "AltGraph"]);

/** `KeyboardEvent.code`, so the rule holds on every layout: `Ctrl+C` is the C key wherever it is. */
const READER_CHORDS = new Set(["KeyC", "KeyA", "Insert"]);

/** Whether a key pressed inside a frame is one the shell may be offered. Exported for the tests. */
export function forwardable(event: KeyboardEvent): boolean {
    if (!event.isTrusted || event.isComposing) {
        return false;
    }
    if (MODIFIERS.has(event.key)) {
        return true;
    }
    if (!event.ctrlKey && !event.metaKey && !event.altKey) {
        return false;
    }
    return !((event.ctrlKey || event.metaKey) && !event.altKey && READER_CHORDS.has(event.code));
}

/**
 * Listens on a frame's document and offers its shortcuts to `host`. Call again for every new document
 * the frame loads — a `srcdoc` swap is a new document, and the listeners die with the old one. Returns
 * the disposer, for a frame that is torn down before its document is.
 */
export function forwardFrameKeys(frameDocument: Document, host: Window = window): () => void {
    const offer = (event: Event): void => {
        const key = event as KeyboardEvent;
        if (!forwardable(key)) {
            return;
        }
        const copy = new KeyboardEvent(key.type, {
            key: key.key,
            code: key.code,
            location: key.location,
            ctrlKey: key.ctrlKey,
            shiftKey: key.shiftKey,
            altKey: key.altKey,
            metaKey: key.metaKey,
            repeat: key.repeat,
            cancelable: true
        });
        if (!host.dispatchEvent(copy)) {
            key.preventDefault();
        }
    };
    frameDocument.addEventListener("keydown", offer, true);
    frameDocument.addEventListener("keyup", offer, true);
    return () => {
        frameDocument.removeEventListener("keydown", offer, true);
        frameDocument.removeEventListener("keyup", offer, true);
    };
}
