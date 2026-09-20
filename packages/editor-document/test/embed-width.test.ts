// @vitest-environment jsdom
import MarkdownView from "../src/render/MarkdownView.vue";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, h, nextTick, type App } from "vue";

/**
 * A width chosen in a document is a property of the document, so it has to survive the document being
 * *read* rather than edited — in a chat message quoting it, in a mail, in an export.
 *
 * The two ordinary properties were already carried over. The third is the one that crosses a shadow
 * boundary: a container that draws itself at its own size — a picture — is narrowed by narrowing the
 * card, and unless it is told so the card shrinks around a picture that has not moved. A reader on
 * the other end of a share would then see the layout that was meant everywhere except in the thing
 * the width was dragged onto.
 */

const id = "01a04e80-6675-7d95-ae73-0bd2ccc6d452";

let app: App | undefined;

afterEach(() => {
    app?.unmount();
    app = undefined;
    document.body.innerHTML = "";
});

function render(source: string): HTMLElement {
    const host = document.createElement("div");
    document.body.append(host);
    app = createApp(() => h(MarkdownView, { source, embed: async () => () => {} }));
    app.mount(host);
    return host;
}

async function settle(): Promise<void> {
    for (let turn = 0; turn < 4; turn += 1) {
        await nextTick();
    }
}

describe("an embed that was given a width", () => {
    it("carries it to the card and to whatever is mounted inside it", async () => {
        const host = render(`!embed[${id}]{mode=embed,width=45}`);
        await settle();
        const embed = host.querySelector<HTMLElement>(".note-embed")!;
        expect(embed.style.inlineSize).toBe("45%");
        expect(embed.style.maxInlineSize).toBe("45%");
        expect(embed.style.getPropertyValue("--note-embed-inline-size")).toBe("100%");
    });

    /**
     * And an embed nobody has resized says nothing at all, which is what leaves the type's own answer
     * (`ContainerTypeImpl.embedSize`) in force: a picture at its own size, a drawing at the measure.
     */
    it("says nothing when nobody chose one", async () => {
        const host = render(`!embed[${id}]{mode=embed}`);
        await settle();
        const embed = host.querySelector<HTMLElement>(".note-embed")!;
        expect(embed.getAttribute("style")).toBeNull();
    });
});
