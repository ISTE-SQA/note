import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

/**
 * The one place in the product where a design token is written twice.
 *
 * `public/theme.js` runs before the first paint, before any stylesheet exists, and paints the ground
 * colour so that a reload is not a white rectangle for as long as the CSS takes to arrive. It cannot
 * read `--background` — that property is declared by the stylesheet it is racing — so it carries the
 * two values as literals. This is what notices when somebody changes the token and not the script:
 * without it the failure is a flash on every load, in one theme, that nothing else tests.
 */
const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");

const script = read("../public/theme.js");
const css = read("../src/index.css");

/** The value of `--background` inside a block, e.g. `:root {` or `.dark {`. */
function background(selector: string): string {
    const block = new RegExp(`\\${selector}\\s*\\{([\\s\\S]*?)\\n\\}`).exec(css);
    expect(block, `${selector} must declare a block in index.css`).toBeTruthy();
    const declared = /--background:\s*([^;]+);/.exec(block![1]);
    expect(declared, `${selector} must declare --background`).toBeTruthy();
    return declared![1].trim();
}

describe("the pre-paint theme script", () => {
    test("paints the same ground colour the stylesheet does", () => {
        expect(script).toContain(background(":root"));
        expect(script).toContain(background(".dark"));
    });

    test("sets the colour scheme as well, so native widgets are not light either", () => {
        expect(script).toMatch(/colorScheme\s*=/);
    });

    test("hands both properties back once the stylesheet is applied", () => {
        // Left in place they would outrank the sheet for the life of the page, and the theme toggle
        // would stop changing the background of the document it is toggling.
        const main = read("../src/main.ts");
        expect(main).toContain('removeProperty("background-color")');
        expect(main).toContain('removeProperty("color-scheme")');
    });
});
