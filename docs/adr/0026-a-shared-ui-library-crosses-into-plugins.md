# 0026 — A shared UI library crosses into plugins

- **Status:** superseded by [0004](0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-15

## Context

Every plugin writes its own CSS. That was a deliberate reading of D4/§2.4: the shadow root is the
namespace, the design tokens cross it by inheritance, and a plugin that depended on the shell's
utility classes would break the moment the shell restyled. The header of
`packages/plugins/directory/src/style.css` states it plainly, and it has held for eleven plugins.

What it has also produced is **5,244 lines of hand-written CSS** re-deriving the same handful of
decisions from the same tokens — calendar 1283, mail 963, rocketchat 852 — including roughly 85
button rules and 55 input rules across the tree. The result drifts. The visible symptom is the one
native `<select>` in `LiteratureView.vue`, which is a plain HTML control with a border and a radius
painted on and does not look like anything else in the product. The invisible symptom is worse:
plugins hand-roll _menus_ (`.calendar-menu`, `.note-table-menu`), and a hand-rolled menu is wrong
about focus, escape, arrow keys and roving tabindex in ways no screenshot shows.

The isolation argument that justified this is weaker than it looks. ADR 0004 already concedes that
plugins are versioned against the shell — "a major Vue upgrade is a coordinated rebuild of all
plugins" — because they share its Vue instance through `globalThis.__noteRuntime`. A plugin that
also shares its components is not taking on a new _kind_ of coupling, only more of one it already
has. For a third-party ecosystem a versioned `@note/ui` is a better contract than a bag of custom
properties and a wish.

The mdeo-cloud repo solved the sibling problem — Tailwind for code that does not live in the app —
with a per-package Tailwind entry and `important: ".editor-model"` to scope the output. That
mechanism transfers, and Note needs less of it, because a shadow root scopes better than a selector.

## Options

1. **Keep hand-written CSS per plugin.** Maximum isolation, and the status quo. Rejected: the drift
   is the actual complaint, and it compounds with every plugin.
2. **Adopt the shell's whole compiled stylesheet into every plugin root.** One line in
   `ContainerHost`, and `shellStylesheet()` already does exactly this for embed chrome. Rejected: it
   hands every plugin every class the shell has, including ones that are internal layout details, and
   makes the coupling total and undocumented rather than partial and versioned.
3. **A shared `@note/ui` package plus Tailwind in plugin builds.** Plugins import components rather
   than copying CSS; the shared sheet is compiled once and adopted into every root.

## Decision

Option 3, with two constraints that are part of the decision rather than caveats on it.

**Shared, never mandatory.** `@note/ui` is available to a plugin, not imposed on it. Every plugin
keeps its own `style.css` and its own `cssCodeSplit: false` bundle, and keeps bundling whatever
libraries it needs — Excalidraw's React tree is the standing proof that a plugin must be able to be
completely unlike the others. The shared sheet is adopted **before** the plugin's own, so a plugin
can always override it, and a plugin that imports nothing from `@note/ui` is unaffected.

**A fallback ladder per component.** Where reka-ui does not survive the shadow boundary, the answer
is, in order: use it as-is → monkey-patch the offending assumption → hand-write the primitive in
`@note/ui`. The import site is the same in all three cases, so which rung a component sits on is
invisible to plugins and revisable without touching them.

Mechanically this rests on three things the repo already has:

- `ContainerHost` adopts constructed `CSSStyleSheet` objects **by reference**, so one shared sheet
  serves all eleven roots at no marginal cost and Tailwind's fixed floor is paid once, not per plugin.
  The shell gets that sheet by importing `@note/ui/styles.css?inline` — its own Tailwind compiles the
  package's entry and returns the finished CSS as a string. A `dist/` in `@note/ui` was tried first and
  rejected: it has to be built before the client, so it is missing in a fresh clone and stale after an
  edit. Measured at ~38 kB minified, ~7 kB gzipped.
- `scripts/vite-note-plugin.mjs` already externalises shared runtime modules through
  `globalThis.__noteRuntime`. `reka-ui` and `@note/ui` join `vue` and `loro-crdt` there, so the page
  holds one copy of the component code rather than eleven.
- Tailwind 4 is shadow-DOM native without help. Verified against the repo's own v4.3.3: the theme
  layer compiles to `:root, :host` and preflight to `html, :host`. The `important:` scoping selector
  mdeo-cloud needs is unnecessary here — the shadow root already is the scope.

## Evidence

A spike reproduced `ContainerHost`'s mount path exactly — same base sheet, same constructed sheets
adopted by reference, same `.note-plugin-root` with the theme class mirrored onto it — and mounted
the real shadcn-vue `Select`, `DropdownMenu` and `Dialog` inside it. **17 assertions, all passing**,
including the two cases expected to fail:

- Portalled content lands inside the shadow root and is styled by the adopted sheet, once the tree is
  wrapped in `<ConfigProvider :teleport-to>`. Without it reka-ui's Portal defaults to `"body"`, which
  is outside the root and therefore somewhere the sheet does not reach. `ctx.root` is the target.
- A `Select` nested in a `Dialog` opens, selects, and dismisses one layer at a time. `isLayerExist()`
  does use a document-scoped `querySelectorAll` that cannot pierce a shadow boundary, but the layer
  ordering that matters is kept in a JS `Set` (`context.layersRoot`), which is root-agnostic.
- Outside clicks dismiss correctly **from the light DOM**, across the boundary. `event.target` really
  does retarget to the host there — the spike asserts it — but reka-ui fails safe: the capture-phase
  handler on the layer never fires, so it dismisses rather than wrongly suppressing.
- `getActiveElement()` already walks `shadowRoot.activeElement`, so `Dialog`'s focus trap works. Only
  `ComboboxInput` reads `document.activeElement` raw; `Combobox` is therefore the first candidate for
  rung two of the ladder.

One finding that is a test artifact and not a defect: an open modal layer sets `pointer-events: none`
outside itself, so Playwright's actionability check refuses an outside click. `page.mouse.click()`
reproduces what a user does. This is reka-ui's behaviour in the light DOM too, and any e2e test
written against these components will need the same treatment.

## Consequences

- Plugins may import components from `@note/ui`, and their look and keyboard behaviour stop drifting.
  The one native `<select>` and the two hand-rolled menus are the first things to go.
- **`@note/ui` becomes a versioned API surface.** Restyling it changes plugins, which is exactly the
  coupling `directory/style.css` warned about — accepted knowingly, because ADR 0004 already
  established that plugins rebuild with the shell.
- `src/components/ui/**` moves out of the client into the new package. It stays CLI-owned output
  under §3 of CLAUDE.md: still added with `npx shadcn-vue@latest add`, still never hand-edited.
- The shell imports all of `@note/ui` eagerly to publish it on `__noteRuntime`, so the shell bundle
  grows even for a session that opens no plugin. Measured against the alternative — eleven bundled
  copies — this is the cheaper end.
- **Bespoke layout CSS stays hand-written.** Calendar's grid, RocketChat's message list and Mail's
  thread layout are not utility-shaped, and rewriting them in Tailwind would make them worse. The
  migration targets controls and menus, which is roughly a fifth of the 5,244 lines and effectively
  all of the benefit.
- Plugin builds gain `@tailwindcss/vite`, importing `tailwindcss/utilities` only — preflight and the
  theme arrive in the shared adopted sheet, so a plugin's own stylesheet carries just its utilities.
