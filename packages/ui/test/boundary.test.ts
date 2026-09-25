// @vitest-environment jsdom
import { paneBoundary } from "../src/lib/boundary.js";
import { describe, expect, it } from "vitest";

/**
 * Which box a plugin's popover is kept inside: the pane's plugin root, looked for out through every
 * embed's shadow root, because the pane is the thing that is `isolate` and the embeds are not.
 */

/** A plugin host the way `ContainerHost` builds one: a shadow root with a `.note-plugin-root` in it. */
function host(parent: Node): HTMLElement {
    const element = document.createElement("div");
    parent.appendChild(element);
    const root = document.createElement("div");
    root.className = "note-plugin-root";
    element.attachShadow({ mode: "open" }).append(root);
    return root;
}

describe("paneBoundary", () => {
    it("is the plugin root a popover portals into", () => {
        const pane = host(document.body);
        expect(paneBoundary(pane)).toBe(pane);
    });

    it("is the pane's root, not the embed's, for a popover opened in an embed", () => {
        const pane = host(document.body);
        const embed = host(pane.appendChild(document.createElement("section")));
        expect(paneBoundary(embed)).toBe(pane);
    });

    it("leaves the window to reka outside a plugin", () => {
        expect(paneBoundary(undefined)).toBeUndefined();
        expect(paneBoundary("body")).toBeUndefined();
        expect(paneBoundary(document.body)).toBeUndefined();
    });
});
