import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ Menu: {} }));

const { macMenuTemplate } = await import("../src/menu.js");

/** The macOS menu bar: what a Mac's own shortcuts are delivered through. */
describe("the macOS menu", () => {
    const template = macMenuTemplate({ onNewWindow: () => {}, development: false });
    const items = template.flatMap((menu) => [menu, ...(Array.isArray(menu.submenu) ? menu.submenu : [])]);
    const roles = items.map((item) => item.role);

    it("carries quit, hide, copy and paste, which do nothing on a Mac without it", () => {
        expect(roles).toContain("appMenu");
        expect(roles).toContain("editMenu");
    });

    it("gives \u2318M to a new window and to nothing else", () => {
        const claimed = items.filter((item) => item.accelerator === "Command+M").map((item) => item.label);
        expect(claimed).toEqual(["New Window"]);
        // Both of these bring an accelerator of their own for it.
        expect(roles).not.toContain("minimize");
        expect(roles).not.toContain("windowMenu");
    });

    it("offers the developer tools only in a checkout", () => {
        expect(roles).not.toContain("toggleDevTools");
    });
});
