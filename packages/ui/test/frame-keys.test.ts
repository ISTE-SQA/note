// @vitest-environment jsdom
import { forwardable, forwardFrameKeys } from "../src/lib/frame-keys.js";
import { describe, expect, it } from "vitest";

/**
 * Which keys pressed inside a mail's frame the shell is offered, and what happens to the original.
 *
 * jsdom cannot make a trusted event — `isTrusted` is unforgeable on a real one, which is the point of
 * the check — so a real keypress is stood in for by a plain object handed straight to the listener.
 */

type Press = Partial<Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">> & {
    isTrusted?: boolean;
    type?: "keydown" | "keyup";
};

function press(init: Press): KeyboardEvent & { prevented: boolean } {
    const event = {
        type: "keydown",
        key: "",
        code: "",
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        repeat: false,
        location: 0,
        isComposing: false,
        isTrusted: true,
        prevented: false,
        ...init,
        preventDefault() {
            event.prevented = true;
        }
    };
    return event as unknown as KeyboardEvent & { prevented: boolean };
}

/** A frame document that hands its listeners back, so a press can be delivered to them directly. */
function frame(): { doc: Document; deliver: (event: KeyboardEvent) => void } {
    const listeners = new Map<string, EventListener>();
    const doc = {
        addEventListener: (type: string, listener: EventListener) => listeners.set(type, listener),
        removeEventListener: (type: string) => listeners.delete(type)
    } as unknown as Document;
    return { doc, deliver: (event) => listeners.get(event.type)?.(event) };
}

describe("forwardable", () => {
    it("offers a chord with Ctrl, Meta or Alt", () => {
        expect(forwardable(press({ key: "f", code: "KeyF", ctrlKey: true }))).toBe(true);
        expect(forwardable(press({ key: "k", code: "KeyK", metaKey: true }))).toBe(true);
        expect(forwardable(press({ key: "w", code: "KeyW", altKey: true }))).toBe(true);
        expect(forwardable(press({ key: "F", code: "KeyF", ctrlKey: true, shiftKey: true }))).toBe(true);
    });

    it("offers a bare modifier, which is half of a double-tap", () => {
        expect(forwardable(press({ key: "Shift", code: "ShiftLeft", shiftKey: true }))).toBe(true);
        expect(forwardable(press({ key: "Shift", code: "ShiftLeft", type: "keyup" }))).toBe(true);
    });

    it("keeps everything a reader moves through the mail with", () => {
        for (const key of ["a", "Enter", " ", "Tab", "ArrowDown", "Escape", "Delete", "PageDown"]) {
            expect(forwardable(press({ key }))).toBe(false);
            expect(forwardable(press({ key, shiftKey: true }))).toBe(false);
        }
    });

    it("never takes copy or select-all from the selection in the frame", () => {
        expect(forwardable(press({ key: "c", code: "KeyC", ctrlKey: true }))).toBe(false);
        expect(forwardable(press({ key: "a", code: "KeyA", ctrlKey: true }))).toBe(false);
        expect(forwardable(press({ key: "c", code: "KeyC", metaKey: true }))).toBe(false);
        expect(forwardable(press({ key: "Insert", code: "Insert", ctrlKey: true }))).toBe(false);
    });

    it("refuses a key no keyboard pressed, whatever it is", () => {
        expect(forwardable(press({ key: "f", code: "KeyF", ctrlKey: true, isTrusted: false }))).toBe(false);
        expect(forwardable(new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true }))).toBe(false);
    });
});

describe("forwardFrameKeys", () => {
    it("offers the key to the window and cancels the original when it is claimed", () => {
        const { doc, deliver } = frame();
        const heard: KeyboardEvent[] = [];
        const claim = (event: Event): void => {
            heard.push(event as KeyboardEvent);
            event.preventDefault();
        };
        window.addEventListener("keydown", claim, true);
        forwardFrameKeys(doc);

        const original = press({ key: "f", code: "KeyF", ctrlKey: true });
        deliver(original);
        window.removeEventListener("keydown", claim, true);

        expect(heard).toHaveLength(1);
        expect(heard[0]).toMatchObject({ key: "f", code: "KeyF", ctrlKey: true, shiftKey: false });
        expect(original.prevented).toBe(true);
    });

    it("leaves the original alone when nobody wants it", () => {
        const { doc, deliver } = frame();
        let heard = 0;
        const listen = (): void => void heard++;
        window.addEventListener("keydown", listen, true);
        forwardFrameKeys(doc);

        const original = press({ key: "p", code: "KeyP", ctrlKey: true });
        deliver(original);
        window.removeEventListener("keydown", listen, true);

        expect(heard).toBe(1);
        expect(original.prevented).toBe(false);
    });

    it("reaches the window and nothing on the way to it", () => {
        const { doc, deliver } = frame();
        let documentHeard = 0;
        const listen = (): void => void documentHeard++;
        document.addEventListener("keydown", listen, true);
        forwardFrameKeys(doc);

        deliver(press({ key: "f", code: "KeyF", ctrlKey: true }));
        document.removeEventListener("keydown", listen, true);

        expect(documentHeard).toBe(0);
    });

    it("forwards nothing once disposed", () => {
        const { doc, deliver } = frame();
        let heard = 0;
        const listen = (): void => void heard++;
        window.addEventListener("keydown", listen, true);
        forwardFrameKeys(doc)();

        deliver(press({ key: "f", code: "KeyF", ctrlKey: true }));
        window.removeEventListener("keydown", listen, true);

        expect(heard).toBe(0);
    });
});
