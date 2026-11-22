import { swallowNextClick } from "./click-through.js";

/**
 * A tap on the dim behind a phone's menu panel closes the panel, and does nothing else.
 *
 * The dim is the `::before` of reka's popper **wrapper** (`base.css`), so a tap on it is a pointerdown
 * whose target is the wrapper itself. That used to be outside the menu as far as reka's dismissable
 * layer was concerned, and the menu closed on its own. **reka-ui 2.10.5 stopped counting it**: it
 * added `layerElement.contains(target)` to `isLayerExist` (2.10.3 had no such line), and the layer's
 * element *is* the wrapper — the layer renders `asChild` around the popper — so after the 2026-09-28
 * dependency update (2.10.3 to 2.10.5) a tap on
 * the dim did nothing at all: "tapping on top of a bottom panel no longer closes it".
 *
 * So the dim answers for itself: one capture listener on the document, which sees a tap whose target is
 * a wrapper holding a `note-phone-sheet` — a tap on the panel targets the panel or something in it, so
 * this is the dim and only the dim — and closes the panel the way `sheet-drag.ts` does, with an Escape
 * that every panel already answers. The click the same tap sends a moment later is swallowed, as
 * `noClickThrough` does, so it cannot land on the row the panel was covering once the panel has gone.
 *
 * Pointer events are composed, so a panel inside a plugin's shadow root is found through
 * `composedPath()` from here as well. Only on a phone: a pointer menu has no dim.
 */

const WRAPPER = "[data-reka-popper-content-wrapper]";

/**
 * Installs the capture listener described above on `root`: on a phone, a tap on the dim closes the sheet
 * with an Escape and swallows the click that follows. Returns the function that removes it.
 */
export function installSheetDim(root: Document = document): () => void {
    const down = (event: PointerEvent): void => {
        if (!root.documentElement.hasAttribute("data-phone")) {
            return;
        }
        const target = event.composedPath()[0];
        if (!(target instanceof HTMLElement) || !target.matches(WRAPPER)) {
            return;
        }
        const sheet = [...target.children].find((child) => child.matches(".note-phone-sheet"));
        if (!sheet) {
            return;
        }
        swallowNextClick();
        sheet.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true, cancelable: true })
        );
    };
    root.addEventListener("pointerdown", down, true);
    return () => root.removeEventListener("pointerdown", down, true);
}
