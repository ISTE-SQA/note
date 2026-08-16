/* global document, localStorage, matchMedia */

// Applied before first paint so a reload never flashes the light theme at someone who chose dark.
// The real preference lives in the settings dialog; this only mirrors it.
//
// It is a separate file rather than an inline script because `script-src 'self'` (Note.md §2.4.2)
// admits no inline script, and the alternatives — a hash to keep in sync by hand, or a nonce that a
// static bundle has nobody to mint it — are both worse than one same-origin request the browser
// caches. See `csp.ts`.
// The class alone is not enough, and this is the flash people actually see. `.dark` only decides which
// custom properties win *once the stylesheet is there*, and in dev the stylesheet arrives with the
// module graph — so the first paint is a document with no CSS at all, which the browser paints white.
// Measured at 165ms of full-viewport white on every reload, and around 1.3s on a throttled machine;
// most of that rectangle is whichever container is open, which is why it reads as the pane flashing.
//
// So the ground colour is painted here, before the first paint, from a literal. It cannot be
// `var(--background)`: that property is declared by the stylesheet this is racing. The two values below
// mirror `--background` in `src/index.css` — light `oklch(1 0 0)`, dark `oklch(0.13 0.028 261.692)` —
// and are the one place in the product where a token is written twice. `color-scheme` goes with it so
// the scrollbars and form controls of the empty document are not light either.
(() => {
    const stored = localStorage.getItem("note.theme");
    const dark = stored === "dark" || (stored !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
    const root = document.documentElement;
    root.classList.toggle("dark", dark);
    // Set through the CSSOM rather than as a `style` attribute in the markup: `style-src` admits no
    // inline style, and a property set from script is not an inline style.
    root.style.colorScheme = dark ? "dark" : "light";
    root.style.backgroundColor = dark ? "oklch(0.13 0.028 261.692)" : "oklch(1 0 0)";
})();
