// @vitest-environment jsdom
import { activeTooltip, dismissTooltip, installTips } from "@/state/tooltip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The delegated tooltip of ADR 0018: `data-tip` anywhere in the product is the shell's label, and a
 * `title` the pointer lands on is borrowed so the browser draws nothing.
 *
 * The two things worth a test are the two that are easy to get wrong and invisible until somebody
 * hovers: that the listener sees *into* a shadow root — a plugin's button arrives here retargeted to
 * its host, and only `composedPath()` still knows which button it was — and that a borrowed `title` is
 * given back, because an attribute quietly deleted from somebody else's DOM is a bug that outlives the
 * pointer.
 */

let uninstall: () => void;

beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = "";
    uninstall = installTips();
});

afterEach(() => {
    uninstall();
    dismissTooltip();
    vi.useRealTimers();
});

/** A pointer arriving on `target`. `composed`, as a real one is: it has shadow boundaries to cross. */
function hover(target: Element): void {
    target.dispatchEvent(new MouseEvent("pointerover", { bubbles: true, composed: true }));
}

/** A key, as `lib/gesture` sees it: what the user did last decides whether a focus may open a label. */
function press(key: string): void {
    document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, composed: true }));
}

/**
 * The focus arriving on `target`, which is what a closing dialog does to the button that opened it —
 * and Chrome calls that focus `:focus-visible`, because the Escape that closed the dialog was a key.
 *
 * jsdom does not: its `:focus-visible` is false for exactly the case this is about, so a test that
 * trusted it would pass with or without the guard. The browser's answer is stubbed in, which is what
 * makes these tests about the rule in `lib/gesture` rather than about nwsapi.
 */
function focus(target: HTMLElement): void {
    const matches = target.matches.bind(target);
    target.matches = ((selector: string): boolean =>
        selector === ":focus-visible" ? true : matches(selector)) as typeof target.matches;
    target.focus();
    target.dispatchEvent(new FocusEvent("focusin", { bubbles: true, composed: true }));
}

/** The pause before a label appears, plus a frame. */
function waitForOpen(): void {
    vi.advanceTimersByTime(400);
}

describe("data-tip", () => {
    it("labels an element the pointer is on, after the pause", () => {
        document.body.innerHTML = `<button data-tip="Close">x</button>`;
        const button = document.querySelector("button")!;

        hover(button);
        expect(activeTooltip.value).toBeUndefined();

        waitForOpen();
        expect(activeTooltip.value?.label).toBe("Close");
    });

    it("does not label what a finger taps: a touch has no hover", () => {
        document.body.innerHTML = `<button data-tip="Close">x</button>`;
        const tap = new MouseEvent("pointerover", { bubbles: true, composed: true });
        // jsdom has no PointerEvent; the field is all the listener reads.
        Object.defineProperty(tap, "pointerType", { value: "touch" });

        document.querySelector("button")!.dispatchEvent(tap);
        waitForOpen();

        expect(activeTooltip.value).toBeUndefined();
    });

    it("takes the label away when the pointer moves to something else", () => {
        document.body.innerHTML = `<button data-tip="Close">x</button><span>elsewhere</span>`;
        hover(document.querySelector("button")!);
        waitForOpen();
        expect(activeTooltip.value?.label).toBe("Close");

        hover(document.querySelector("span")!);
        expect(activeTooltip.value).toBeUndefined();
    });

    it("reads the tip of the nearest ancestor that has one", () => {
        document.body.innerHTML = `<button data-tip="Send the message"><svg><path></path></svg></button>`;
        hover(document.querySelector("path")!);
        waitForOpen();
        expect(activeTooltip.value?.label).toBe("Send the message");
    });

    it("sees a button inside a plugin's shadow root", () => {
        // The event that leaves an open shadow root is retargeted to the host, so `event.target` out
        // here is the host `div` and only the composed path still names the button.
        const host = document.createElement("div");
        document.body.append(host);
        const shadow = host.attachShadow({ mode: "open" });
        shadow.innerHTML = `<button data-tip="Check now" data-tip-side="bottom">refresh</button>`;

        hover(shadow.querySelector("button")!);
        waitForOpen();
        expect(activeTooltip.value?.label).toBe("Check now");
        expect(activeTooltip.value?.side).toBe("bottom");
    });
});

describe("a focus", () => {
    it("labels the control the keyboard walked onto, at once", () => {
        document.body.innerHTML = `<button data-tip="Close">x</button>`;
        press("Tab");
        focus(document.querySelector("button")!);

        // No pause: the label is the answer to "what did I just land on".
        expect(activeTooltip.value?.label).toBe("Close");
    });

    it("labels nothing when it arrives on its own", () => {
        // Every overlay in the product gives the focus back to the control that opened it as it
        // closes, and Escape is the ordinary way to close one. The label that used to open here had
        // nothing left that would take it away — no pointer to leave, no blur coming — so it sat over
        // the sidebar until the next click somewhere else.
        document.body.innerHTML = `<button data-tip="Settings and account">x</button>`;
        press("Escape");
        focus(document.querySelector("button")!);

        waitForOpen();
        expect(activeTooltip.value).toBeUndefined();
    });

    it("labels nothing on the button that was just clicked", () => {
        document.body.innerHTML = `<button data-tip="Close">x</button>`;
        document.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, composed: true }));
        focus(document.querySelector("button")!);

        waitForOpen();
        expect(activeTooltip.value).toBeUndefined();
    });
});

describe("a borrowed title", () => {
    it("is drawn as the shell's label, and the browser's is suppressed while it is", () => {
        document.body.innerHTML = `<a href="#" title="Anything — on the wiki, not mirrored here">Anything</a>`;
        const link = document.querySelector("a")!;

        hover(link);
        // Held from the first moment the pointer is on it: a native tooltip appears about a second
        // later, so removing the attribute when the label opens would be too late.
        expect(link.hasAttribute("title")).toBe(false);

        waitForOpen();
        expect(activeTooltip.value?.label).toBe("Anything — on the wiki, not mirrored here");
    });

    it("is given back, with nothing of ours left behind", () => {
        document.body.innerHTML = `<a href="#" title="On the wiki">Anything</a><span>elsewhere</span>`;
        const link = document.querySelector("a")!;

        hover(link);
        hover(document.querySelector("span")!);

        expect(link.getAttribute("title")).toBe("On the wiki");
        expect(link.dataset.tip).toBeUndefined();
    });

    it("leaves a frame's name alone, which is not a tooltip", () => {
        document.body.innerHTML = `<iframe title="Message, as it was sent"></iframe>`;
        const frame = document.querySelector("iframe")!;

        hover(frame);
        waitForOpen();
        expect(frame.getAttribute("title")).toBe("Message, as it was sent");
        expect(activeTooltip.value).toBeUndefined();
    });

    it("keeps an explicit tip when the same element also carries a title", () => {
        document.body.innerHTML = `<button data-tip="Ours" title="Theirs">x</button>`;
        const button = document.querySelector("button")!;

        hover(button);
        waitForOpen();
        expect(activeTooltip.value?.label).toBe("Ours");
        expect(button.hasAttribute("title")).toBe(false);

        hover(document.body);
        expect(button.getAttribute("title")).toBe("Theirs");
        expect(button.dataset.tip).toBe("Ours");
    });
});
