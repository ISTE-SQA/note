// @vitest-environment jsdom
import { adaptDocument, parseComputedColour } from "../src/lib/dark";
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

    it("never touches a picture: those pixels are the sender's, not a colour to flip", () => {
        const adapted = page("", '<img id="shot" src="data:," style="background-color: #ffffff">');
        adaptDocument(adapted);
        expect(adapted.getElementById("shot")!.style.backgroundColor).toBe("rgb(255, 255, 255)");
    });
});
