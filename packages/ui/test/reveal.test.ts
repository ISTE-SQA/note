import { centreIn, flash, restartAnimations, revealIn, settles } from "../src/lib/reveal.js";
import { describe, expect, it, vi } from "vitest";

/**
 * Going to a place, and marking it once you are there.
 *
 * Stubs rather than a DOM: these functions touch six members between them — a rectangle, a
 * `scrollTop`, two listeners, `getAnimations` and an attribute — and a fake scroller whose geometry
 * is arithmetic makes the cases that matter *stateable*. "An embed above the target finished loading
 * three frames in" is one line here and is a browser test everywhere else.
 */

/** A scroller with a content height, standing in for a `ScrollArea` viewport. */
class FakeViewport {
    scrollTop = 0;
    readonly top = 100;
    readonly height = 500;
    maxScroll = 100_000;
    readonly listeners = new Map<string, Set<(event: unknown) => void>>();

    getBoundingClientRect(): { top: number; bottom: number; height: number } {
        return { top: this.top, bottom: this.top + this.height, height: this.height };
    }

    set(to: number): void {
        this.scrollTop = Math.max(0, Math.min(to, this.maxScroll));
    }

    addEventListener(name: string, handler: (event: unknown) => void): void {
        const set = this.listeners.get(name) ?? new Set();
        set.add(handler);
        this.listeners.set(name, set);
    }

    removeEventListener(name: string, handler: (event: unknown) => void): void {
        this.listeners.get(name)?.delete(handler);
    }

    /** What a reader taking over looks like from in here. */
    gesture(name: string): void {
        for (const handler of this.listeners.get(name) ?? []) {
            handler({});
        }
    }

    /** Frames drawn inside the scroller — a mail's original, each with a document of its own. */
    readonly frames: { contentDocument: FakeDocument }[] = [];

    querySelectorAll(): { contentDocument: FakeDocument }[] {
        return this.frames;
    }

    closest(): null {
        return null;
    }
}

/** A frame's document: somewhere a gesture can land that the scroller itself never hears. */
class FakeDocument {
    readonly listeners = new Map<string, Set<(event: unknown) => void>>();

    addEventListener(name: string, handler: (event: unknown) => void): void {
        const set = this.listeners.get(name) ?? new Set();
        set.add(handler);
        this.listeners.set(name, set);
    }

    removeEventListener(name: string, handler: (event: unknown) => void): void {
        this.listeners.get(name)?.delete(handler);
    }

    gesture(name: string): void {
        for (const handler of this.listeners.get(name) ?? []) {
            handler({});
        }
    }
}

/** A row at `offset` within that scroller's content. */
class FakeRow {
    constructor(
        private readonly viewport: FakeViewport,
        public offset: number,
        public height = 50
    ) {}

    getBoundingClientRect(): { top: number; bottom: number; height: number } {
        const top = this.viewport.top + this.offset - this.viewport.scrollTop;
        return { top, bottom: top + this.height, height: this.height };
    }
}

/** `scrollTop` is a plain property on a real element; the fake clamps, so it needs the accessor. */
function scroller(): FakeViewport {
    const viewport = new FakeViewport();
    return new Proxy(viewport, {
        set(target, key, value) {
            if (key === "scrollTop") {
                target.set(value as number);
                return true;
            }
            return Reflect.set(target, key, value);
        }
    });
}

const asViewport = (value: FakeViewport): HTMLElement => value as unknown as HTMLElement;
const asRow = (value: FakeRow): HTMLElement => value as unknown as HTMLElement;

describe("centring one scroller", () => {
    it("puts the row in the middle and says that it moved", () => {
        const viewport = scroller();
        const row = new FakeRow(viewport, 2000);

        expect(centreIn(asViewport(viewport), asRow(row))).toBe(true);
        // Centred: 2000 less half the difference between the pane and the row.
        expect(viewport.scrollTop).toBe(2000 - (500 - 50) / 2);
        expect(row.getBoundingClientRect().top - viewport.getBoundingClientRect().top).toBe(225);
    });

    it("reads a row taller than the pane from its top", () => {
        const viewport = scroller();
        const row = new FakeRow(viewport, 2000, 900);

        centreIn(asViewport(viewport), asRow(row));

        // Not negative half its height, which would open it halfway down its own first paragraph.
        expect(viewport.scrollTop).toBe(2000);
    });

    it("says it did not move when the row is already centred", () => {
        const viewport = scroller();
        const row = new FakeRow(viewport, 2000);
        centreIn(asViewport(viewport), asRow(row));

        expect(centreIn(asViewport(viewport), asRow(row))).toBe(false);
    });

    it("says it did not move when the scroller has run out of room", () => {
        const viewport = scroller();
        viewport.maxScroll = 0;
        const row = new FakeRow(viewport, 2000);

        // The clamp is what a real scroller does at the bottom of a transcript. Reporting the
        // *requested* delta as movement is a settling loop that never goes quiet.
        expect(centreIn(asViewport(viewport), asRow(row))).toBe(false);
    });

    it("leaves a visible row alone when asked for the nearest edge", () => {
        const viewport = scroller();
        const row = new FakeRow(viewport, 300);

        expect(centreIn(asViewport(viewport), asRow(row), "nearest")).toBe(false);
        expect(viewport.scrollTop).toBe(0);
    });

    it("brings a row below the fold up to the bottom edge, and no further", () => {
        const viewport = scroller();
        const row = new FakeRow(viewport, 800);

        expect(centreIn(asViewport(viewport), asRow(row), "nearest")).toBe(true);
        expect(viewport.scrollTop).toBe(800 + 50 - 500);
    });
});

describe("holding it there while the page settles", () => {
    it("re-centres when something above the target loads and pushes it down", async () => {
        const viewport = scroller();
        const row = new FakeRow(viewport, 2000);

        let frames = 0;
        const settled = revealIn(
            asViewport(viewport),
            () => {
                frames += 1;
                // Three frames in, six embedded containers above this one finish mounting. This is
                // the whole bug: the scroll has already happened, and the target is now 800px lower.
                if (frames === 3) {
                    row.offset += 800;
                }
                return asRow(row);
            },
            { within: 1000, quiet: 60, atLeast: 0 }
        );

        expect(await settled).toBe(true);
        expect(viewport.scrollTop).toBe(2800 - 225);
        expect(row.getBoundingClientRect().top - viewport.getBoundingClientRect().top).toBe(225);
    });

    it("waits for a row that has not been drawn yet", async () => {
        const viewport = scroller();
        const row = new FakeRow(viewport, 1200);
        let frames = 0;

        const settled = await revealIn(
            asViewport(viewport),
            () => {
                frames += 1;
                // A transcript that has to widen its window before the row exists at all.
                return frames < 5 ? undefined : asRow(row);
            },
            { within: 1000, quiet: 60, atLeast: 0 }
        );

        expect(settled).toBe(true);
        expect(viewport.scrollTop).toBe(1200 - 225);
    });

    it("gives up on a row that never arrives, rather than spinning until the deadline is the answer", async () => {
        const viewport = scroller();

        const settled = await revealIn(asViewport(viewport), () => undefined, { within: 120, quiet: 40, atLeast: 0 });

        expect(settled).toBe(false);
        expect(viewport.scrollTop).toBe(0);
    });

    it("stops correcting once the reader scrolls for themselves", async () => {
        const viewport = scroller();
        const row = new FakeRow(viewport, 2000);
        let frames = 0;

        const settled = revealIn(
            asViewport(viewport),
            () => {
                frames += 1;
                if (frames === 2) {
                    // A wheel: they have decided where they want to be.
                    viewport.gesture("wheel");
                }
                if (frames >= 2) {
                    row.offset += 400;
                }
                return asRow(row);
            },
            { within: 1000, quiet: 60, atLeast: 0 }
        );

        // Still an arrival — the row was found and shown, and they scrolled on from there.
        expect(await settled).toBe(true);
        // But not chased: the target moved after the wheel and was left where the reader put it.
        expect(row.getBoundingClientRect().top - viewport.getBoundingClientRect().top).not.toBe(225);
    });

    it("hears the reader scrolling over a frame inside the scroller", async () => {
        const viewport = scroller();
        const row = new FakeRow(viewport, 2000);
        const mail = new FakeDocument();
        let frames = 0;

        const settled = revealIn(
            asViewport(viewport),
            () => {
                frames += 1;
                if (frames === 2) {
                    // Mounted while the thread draws, the way a mail's original arrives.
                    viewport.frames.push({ contentDocument: mail });
                }
                if (frames === 4) {
                    // A wheel over the mail's body: dispatched in the frame's document, and chained
                    // out to scroll the viewport. The viewport's own listeners never see it.
                    mail.gesture("wheel");
                }
                if (frames >= 4) {
                    row.offset += 400;
                }
                return asRow(row);
            },
            { within: 1000, quiet: 60, atLeast: 0 }
        );

        expect(await settled).toBe(true);
        // Left where the reader put it, rather than pulled back every frame for the next ten seconds.
        expect(row.getBoundingClientRect().top - viewport.getBoundingClientRect().top).not.toBe(225);
        for (const [, handlers] of mail.listeners) {
            expect(handlers.size).toBe(0);
        }
    });

    it("keeps watching through a page that has not started loading yet", async () => {
        const viewport = scroller();
        const row = new FakeRow(viewport, 2000);

        /**
         * Nothing at all for the first stretch — the embeds' data is still in flight — and then
         * everything mounts at once. Driven by the clock rather than by frames, because a loop that
         * has already given up stops calling `find` and would never trigger a frame-counted burst:
         * the bug would go unnoticed by the test written to catch it.
         */
        const burst = new Promise<void>((resolve) =>
            setTimeout(() => {
                row.offset += 900;
                resolve();
            }, 300)
        );

        const settled = await revealIn(asViewport(viewport), () => asRow(row), {
            within: 3000,
            quiet: 60,
            atLeast: 800
        });
        await burst;

        expect(settled).toBe(true);
        // Stillness alone reads the first 300ms as "arrived", which is how a real document ended up
        // 248px off centre with nothing left watching it.
        expect(row.getBoundingClientRect().top - viewport.getBoundingClientRect().top).toBe(225);
    });

    it("hands the scroller over when a second reveal starts, instead of fighting it", async () => {
        const viewport = scroller();
        const first = new FakeRow(viewport, 1000);
        const second = new FakeRow(viewport, 5000);

        // Both aimed at the same scroller, the way spam-clicking a result list aims them.
        const older = revealIn(asViewport(viewport), () => asRow(first), { within: 3000, quiet: 60, atLeast: 800 });
        const newer = revealIn(asViewport(viewport), () => asRow(second), { within: 3000, quiet: 60, atLeast: 0 });

        expect(await older).toBe(true);
        expect(await newer).toBe(true);
        // The second one wins outright. Two live loops would each undo the other every frame.
        expect(second.getBoundingClientRect().top - viewport.getBoundingClientRect().top).toBe(225);
    });

    it("takes its listeners off again, however it ended", async () => {
        const viewport = scroller();

        await revealIn(asViewport(viewport), () => undefined, { within: 80, quiet: 40, atLeast: 0 });

        for (const [, handlers] of viewport.listeners) {
            expect(handlers.size).toBe(0);
        }
    });
});

/** A CSS animation, and a transition that must be left alone. */
type Played = { cancel: () => void; play: () => void };

function animated(): { element: HTMLElement; animation: Played; transition: Played } {
    const animation = { animationName: "chat-landed", cancel: vi.fn(), play: vi.fn() };
    const transition = { transitionProperty: "opacity", cancel: vi.fn(), play: vi.fn() };
    const element = {
        getAnimations: () => [animation, transition],
        setAttribute: vi.fn(),
        removeAttribute: vi.fn()
    };
    return { element: element as unknown as HTMLElement, animation, transition };
}

describe("re-lighting a mark", () => {
    it("rewinds a running animation, so the same result can be clicked twice", () => {
        const { element, animation } = animated();

        restartAnimations(element);

        // Cancel *and* play: cancelling alone leaves it idle, and the reader sees the mark vanish
        // rather than start again.
        expect(animation.cancel).toHaveBeenCalledTimes(1);
        expect(animation.play).toHaveBeenCalledTimes(1);
    });

    it("leaves transitions alone", () => {
        const { element, transition } = animated();

        restartAnimations(element);

        expect(transition.cancel).not.toHaveBeenCalled();
    });

    it("survives an element that cannot animate", () => {
        expect(() => restartAnimations({} as unknown as HTMLElement)).not.toThrow();
    });

    it("marks, rewinds, and takes the mark off after its time", async () => {
        vi.useFakeTimers();
        try {
            const { element, animation } = animated();

            flash(element, { ms: 100 });

            expect(element.setAttribute).toHaveBeenCalledWith("data-found", "");
            expect(animation.play).toHaveBeenCalledTimes(1);
            vi.advanceTimersByTime(100);
            expect(element.removeAttribute).toHaveBeenCalledWith("data-found");
        } finally {
            vi.useRealTimers();
        }
    });

    it("gives a re-marked element the full time again, instead of what was left of the last one", () => {
        vi.useFakeTimers();
        try {
            const { element } = animated();

            flash(element, { ms: 100 });
            vi.advanceTimersByTime(90);
            // Clicked again, 10ms before the first mark would have been taken off.
            flash(element, { ms: 100 });
            vi.advanceTimersByTime(20);

            // The old timer used to survive and strip the new mark here, so the second click was
            // answered with a shorter mark than the first.
            expect(element.removeAttribute).not.toHaveBeenCalled();
            vi.advanceTimersByTime(90);
            expect(element.removeAttribute).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });
});

/**
 * The wait that stands between "not yet" and "cannot".
 *
 * This exists because a `reveal` is asked its question *before* the view it belongs to has been laid
 * out (ADR 0087), and a view that answers from an unmeasured pane says "I cannot show that" about
 * something it is a frame away from showing — whereupon the shell opens the bare container the
 * capture rule exists to prevent. The cases below are the two halves of that: late is not the same as
 * absent, and absent still has to end.
 */
describe("waiting for state that arrives with the view", () => {
    it("answers as soon as the value is there", async () => {
        let width = 0;
        setTimeout(() => (width = 640), 120);

        const measured = await settles(() => (width > 0 ? width : undefined), 5000);

        expect(measured).toBe(640);
    });

    it("gives up, so a pane that never gets a width still falls back", async () => {
        const started = Date.now();

        const measured = await settles(() => undefined, 150);

        expect(measured).toBeUndefined();
        expect(Date.now() - started).toBeLessThan(1000);
    });

    /**
     * `false` is an answer, not a "not yet" — only `undefined` means keep asking. A caller waiting on
     * a boolean has to map its own "not yet" to `undefined`, and this is what says so out loud.
     */
    it("takes false for an answer", async () => {
        let asked = 0;

        const answer = await settles(() => {
            asked += 1;
            return false;
        }, 5000);

        expect(answer).toBe(false);
        expect(asked).toBe(1);
    });
});
