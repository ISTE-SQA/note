import uiCss from "@note/ui/styles.css?inline";

/**
 * The shared stylesheet adopted into every plugin shadow root (ADR 0026).
 *
 * This is the *whole* of `@note/ui` compiled ahead of time, not the shell's own output: it carries
 * Tailwind's preflight, the `@property` registrations, the theme and the utilities those components
 * use, and nothing about the shell's layout. The shell imports `@note/ui/styles.css?inline` so its
 * own Tailwind compiles the package's entry and hands back the finished CSS as a string — a `dist/`
 * in `@note/ui` was tried first and rejected, because it has to be built before the client and is
 * therefore missing in a fresh clone and stale after an edit.
 *
 * **One object, module-scoped, on purpose.** `adoptedStyleSheets` takes constructed sheets by
 * reference, so this serves every plugin root in the page at no marginal cost, and Tailwind's fixed
 * floor is paid once rather than once per plugin. It lives here rather than in `ContainerHost`
 * because the export route mounts plugins into a root of its own and has to adopt the *same* sheet:
 * a plugin's stylesheet is now utilities compiled against the assumption that this one is underneath
 * it, and a second copy would be a second set of `@property` registrations for no benefit.
 *
 * It is always adopted *before* a plugin's own sheet, which is what keeps the escape hatch open: a
 * plugin that wants to look nothing like this says so and wins on order, and a plugin that imports
 * nothing from `@note/ui` pays only the bytes, which it would have paid anyway.
 */
export const uiSheet = new CSSStyleSheet();
uiSheet.replaceSync(uiCss);
