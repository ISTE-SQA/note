/* global document, localStorage, matchMedia */

// Applied before first paint so a reload never flashes the light theme at someone who chose dark.
// The real preference lives in the settings dialog; this only mirrors it.
//
// It is a separate file rather than an inline script because `script-src 'self'` (Note.md §2.4.2)
// admits no inline script, and the alternatives — a hash to keep in sync by hand, or a nonce that a
// static bundle has nobody to mint it — are both worse than one same-origin request the browser
// caches. See `csp.ts`.
(() => {
    const stored = localStorage.getItem("note.theme");
    const dark = stored === "dark" || (stored !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.classList.toggle("dark", dark);
})();
