// @vitest-environment jsdom
import MarkdownView from "../src/render/MarkdownView.vue";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";

/**
 * An embed is drawn from a source that may still be being written.
 *
 * The agent's answers are rendered token by token, so `!embed[019ff…]{mode=link}` exists for a moment
 * as `!embed[019ff…]` — a complete embed with no options, which means the whole container rather than
 * a chip. Mounting once and never looking again left that first reading on screen for good: the same
 * answer was a full-width card while it streamed and a chip after a reload, which is one document
 * rendered two ways.
 */

const id = "01a04e80-6675-7d95-ae73-0bd2ccc6d452";

/** What the shell was asked to draw, in order, and what it was asked to take down again. */
interface Drawn {
    modes: string[];
    disposed: number;
}

let app: App | undefined;

afterEach(() => {
    app?.unmount();
    app = undefined;
    document.body.innerHTML = "";
});

/** Mounts rendered markdown over a source that can change, as a streaming answer's does. */
function show(source: { value: string }): Drawn {
    const drawn: Drawn = { modes: [], disposed: 0 };
    const embed = (containerId: string, element: HTMLElement, options?: { mode?: string }) => {
        drawn.modes.push(options?.mode ?? "embed");
        element.textContent = `${containerId} as ${options?.mode}`;
        return Promise.resolve(() => {
            drawn.disposed += 1;
        });
    };
    const host = document.createElement("div");
    document.body.append(host);
    app = createApp(() => h(MarkdownView, { source: source.value, embed }));
    app.mount(host);
    return drawn;
}

/** A render, the promise inside `EmbedHost`, and the render that promise causes. */
async function settle(): Promise<void> {
    for (let turn = 0; turn < 4; turn += 1) {
        await nextTick();
    }
}

describe("an embed whose source is still arriving", () => {
    it("is redrawn when the mode it was missing turns up", async () => {
        const source = ref(`Created it: !embed[${id}]`);
        const drawn = show(source);
        await settle();
        expect(drawn.modes).toEqual(["embed"]);

        source.value = `Created it: !embed[${id}]{mode=link}`;
        await settle();

        expect(drawn.modes).toEqual(["embed", "reference"]);
        expect(drawn.disposed).toBe(1);
        expect(document.body.textContent).toContain(`${id} as reference`);
    });

    it("is redrawn into an element the last drawing has not claimed", async () => {
        // What the shell does: a shadow root on the element it was handed, which cannot be taken off
        // again. What the chat does for a reference: an app mounted into the light DOM of the same
        // element — invisible under a root with no slot, if it is the same element.
        const source = ref(`Created it: !embed[${id}]`);
        const claimed: HTMLElement[] = [];
        const embed = (containerId: string, element: HTMLElement, options?: { mode?: string }) => {
            claimed.push(element);
            if (options?.mode === "reference") {
                element.textContent = "a chip";
            } else {
                element.attachShadow({ mode: "open" }).append(document.createElement("div"));
            }
            return Promise.resolve(() => undefined);
        };
        const mount = document.createElement("div");
        document.body.append(mount);
        app = createApp(() => h(MarkdownView, { source: source.value, embed }));
        app.mount(mount);
        await settle();

        source.value = `Created it: !embed[${id}]{mode=link}`;
        await settle();

        const [first, second] = claimed;
        expect(claimed).toHaveLength(2);
        expect(second).not.toBe(first);
        expect(second?.shadowRoot).toBeNull();
        expect(second?.isConnected).toBe(true);
        expect(mount.textContent).toContain("a chip");
    });

    it("is left alone while the text around it goes on being written", async () => {
        const source = ref(`Created it: !embed[${id}]{mode=link}`);
        const drawn = show(source);
        await settle();

        source.value = `${source.value}\n\nIt has three steps:`;
        await settle();

        expect(drawn.modes).toEqual(["reference"]);
        expect(drawn.disposed).toBe(0);
    });
});
