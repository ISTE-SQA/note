// @vitest-environment jsdom
import { adaptDocument, parseComputedColour, undoAdaptation, type Adaptation } from "../src/lib/dark";
import { describe, expect, it } from "vitest";

/**
 * Which elements of a rendered mail the adaptation reaches.
 *
 * The regression here is the one that made a generated mail unreadable: a `<style>` block saying
 * `body { background: #FFFFFF; color: #000000 }` — which is how a mail states the page it was written
 * for — kept its white page while every element *on* that page had its text flipped to white, because
 * the walk started inside the body and never included it. White on white.
 */

/** Lightness, only to say "this got darker" without depending on the exact numbers. */
function lightness(value: string): number {
    const colour = parseComputedColour(value)!;
    return (colour.r + colour.g + colour.b) / 3;
}

function page(bodyStyle: string, inner = ""): Document {
    document.body.setAttribute("style", bodyStyle);
    document.body.innerHTML = inner;
    return document;
}

describe("adapting a rendered mail", () => {
    it("adapts the page itself, not only what is on it", () => {
        const adapted = page("background-color: #ffffff; color: #000000");
        expect(adaptDocument(adapted)).toBeGreaterThan(0);
        expect(lightness(adapted.body.style.backgroundColor)).toBeLessThan(80);
        expect(lightness(adapted.body.style.color)).toBeGreaterThan(150);
    });

    it("leaves a page that paints nothing alone", () => {
        const adapted = page("");
        adaptDocument(adapted);
        expect(adapted.body.style.backgroundColor).toBe("");
    });

    it("adapts the elements on it too", () => {
        const adapted = page("", '<div id="card" style="background-color: #f1f1f1"></div>');
        adaptDocument(adapted);
        const card = adapted.getElementById("card")!;
        expect(lightness(card.style.backgroundColor)).toBeLessThan(80);
    });

    it("leaves a subtree it is told nobody can see", () => {
        const adapted = page(
            "",
            '<div id="said" style="background-color: #ffffff"></div>' +
                '<div data-note-quoted hidden><p id="quoted" style="background-color: #ffffff"></p></div>'
        );
        adaptDocument(adapted, { except: "[data-note-quoted][hidden]" });
        expect(lightness(adapted.getElementById("said")!.style.backgroundColor)).toBeLessThan(80);
        expect(adapted.getElementById("quoted")!.style.backgroundColor).toBe("rgb(255, 255, 255)");
    });

    it("can be taken back, down to the sender's own inline values", () => {
        const adapted = page(
            "background-color: rgb(255, 255, 255)",
            '<p id="text" style="color: rgb(51, 51, 51)">x</p><div style="background-color: rgb(238, 238, 238)"></div>'
        );
        const styles = () =>
            [adapted.body, ...adapted.body.querySelectorAll<HTMLElement>("*")].map((element) => element.style.cssText);
        const before = styles();
        const record: Adaptation = [];
        expect(adaptDocument(adapted, { record })).toBeGreaterThan(0);
        undoAdaptation(record);
        expect(record).toHaveLength(0);
        expect(styles()).toEqual(before);
    });

    it("ends where adapting everything at once would, when the hidden part is added afterwards", () => {
        const markup =
            '<div id="said" style="background-color: #ffffff; color: #222222">x</div>' +
            '<div data-note-quoted><p id="quoted" style="background-color: #f4f4f4; color: #444444">y</p></div>';
        const once = page("background-color: #ffffff", markup);
        adaptDocument(once);
        const expected = [...once.body.querySelectorAll("*")].map((element) => element.getAttribute("style"));

        const later = page("background-color: #ffffff", markup);
        const section = later.querySelector("[data-note-quoted]")!;
        section.setAttribute("hidden", "");
        const record: Adaptation = [];
        adaptDocument(later, { except: "[data-note-quoted][hidden]", record });
        section.removeAttribute("hidden");
        undoAdaptation(record);
        adaptDocument(later, { except: "[data-note-quoted][hidden]", record });
        expect([...later.body.querySelectorAll("*")].map((element) => element.getAttribute("style"))).toEqual(expected);
    });

    it("never touches a picture: those pixels are the sender's, not a colour to flip", () => {
        const adapted = page("", '<img id="shot" src="data:," style="background-color: #ffffff">');
        adaptDocument(adapted);
        expect(adapted.getElementById("shot")!.style.backgroundColor).toBe("rgb(255, 255, 255)");
    });
});
