// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSheetDim } from "../src/lib/sheet-dim";

/**
 * The dim behind a phone's menu panel is the popper wrapper's `::before`, so a tap on it targets the
 * wrapper. reka-ui 2.10.5 counts that as inside the menu; this listener is what closes the panel now.
 */

let uninstall: () => void;
let wrapper: HTMLElement;
let sheet: HTMLElement;
let row: HTMLElement;
let escapes: ReturnType<typeof vi.fn<() => void>>;

beforeEach(() => {
    // The click guard a dim tap arms lasts 600ms; a test that arms one and sends no click must not
    // leave it eating the next test's click.
    vi.useFakeTimers();
    document.documentElement.setAttribute("data-phone", "");
    row = document.body.appendChild(document.createElement("button"));
    wrapper = document.body.appendChild(document.createElement("div"));
    wrapper.setAttribute("data-reka-popper-content-wrapper", "");
    sheet = wrapper.appendChild(document.createElement("div"));
    sheet.className = "note-phone-sheet";
    sheet.appendChild(document.createElement("button")).textContent = "Rename";
    escapes = vi.fn<() => void>();
    sheet.addEventListener("keydown", (event) => event.key === "Escape" && escapes());
    uninstall = installSheetDim();
});

afterEach(() => {
    vi.runAllTimers();
    vi.useRealTimers();
    uninstall();
    document.body.innerHTML = "";
    document.documentElement.removeAttribute("data-phone");
});

const press = (target: Element): void =>
    void target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true }));

describe("a tap on a phone panel's dim", () => {
    it("closes the panel with an Escape", () => {
        press(wrapper);
        expect(escapes).toHaveBeenCalledTimes(1);
    });

    it("leaves a tap on the panel itself, and on anything else, alone", () => {
        press(sheet.querySelector("button")!);
        press(sheet);
        press(row);
        expect(escapes).not.toHaveBeenCalled();
    });

    it("swallows the click the same tap sends, so the row behind the panel is not tapped too", () => {
        const clicked = vi.fn();
        row.addEventListener("click", clicked);
        press(wrapper);
        row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        expect(clicked).not.toHaveBeenCalled();
        // Only the one: the next tap is an ordinary tap.
        row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        expect(clicked).toHaveBeenCalledTimes(1);
    });

    it("does nothing outside the phone layout, where a menu has no dim", () => {
        document.documentElement.removeAttribute("data-phone");
        press(wrapper);
        expect(escapes).not.toHaveBeenCalled();
    });

    it("ignores a popper that is not a phone panel", () => {
        sheet.className = "";
        press(wrapper);
        expect(escapes).not.toHaveBeenCalled();
    });
});
