# 0004 — A plugin bundles its own code and borrows the shell's Vue, Loro and reka-ui

- **Status:** accepted
- **Date:** 2026-08-11
- **Revised:** 2026-12-03
- **Absorbs:** 0026, 0038
- **Related:** [0129](0129-the-images-come-from-the-projects-registry.md), [0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md), [0015](0015-a-drawing-is-an-id-keyed-map-and-a-stroke-in-flight-is-presence.md), [0052](0052-a-platform-type-can-have-a-plugins-face.md), [0085](0085-a-diagram-is-a-program-and-one-language-server-draws-every-one.md)

## Context

Plugins run in the same page as the shell: same-origin ES modules, isolated by a shadow root and a strict
CSP rather than an iframe (`Note.md` D4). The frontend contract (§2.3) is `render(mode)` returning a
**Vue component** the platform mounts. That only works if the component and the renderer come from the
same Vue: a render function compiled against one Vue produces vnodes the other cannot patch, and it fails
at mount with an unhelpful error. The browser cannot resolve a bare `import … from "vue"` in a dynamically
imported module without an import map, and an inline `<script type="importmap">` needs `'unsafe-inline'`
or a nonce in `script-src` — the hole the CSP exists to close.

Every plugin also wrote its own CSS from the shared tokens: over five thousand lines re-deriving buttons,
inputs and menus, which drifted, and hand-rolled menus that were wrong about focus, Escape and arrow keys.

And a plugin package is two programs sharing one `package.json`: `src/` is a browser bundle, `service/` a
Node process (run by `tsx` until §4). The service image is built with `npm ci --omit=dev --workspace=…`, which read
the single `dependencies` block and installed Vue, reka-ui and CodeMirror into a service that speaks IMAP.

## Options

- **Each plugin bundles Vue and mounts itself** into a host element: discards the typed contract, gives
  every plugin its own reactivity (a `Ref` in the context goes inert). Rejected.
- **An import map**: needs the CSP hole. Rejected.
- **Adopt the shell's whole stylesheet into every plugin root**: makes the coupling total and
  undocumented, including internal layout classes. Rejected.

## Decision

### 1. The shell's runtime is a global the build rewrites imports to

The shell publishes module namespaces on `globalThis.__noteRuntime` before importing any plugin
(`packages/client/src/lib/plugin-runtime.ts`, a module side effect imported at the top of
`state/plugins.ts`, so the ordering is static). `scripts/vite-note-plugin.mjs` rewrites a plugin's bare
imports of the **shared** modules to a generated shim that re-exports from that global. The shim's export
list is read from the real package at build time, not hand-maintained. The shared set:

- **`vue`** — one Vue instance, one reactivity system; `Ref`s in `PluginContext` are live across the
  boundary.
- **`loro-crdt`** — the shell owns the single WASM instance behind every `LoroDoc`; a second copy would
  disagree about peer identity and **corrupt a document** rather than fail to mount.
- **`reka-ui`** — it tracks open dismissable layers in a module-level `Set`; two copies would disagree
  about which layer is on top.

Anything else a plugin imports is bundled into the plugin. **`@note/ui` is not shared**: it ships Vue SFCs,
which the shim cannot introspect with `await import()` in Node, so each plugin bundles the small wrappers
it uses (the barrel in `packages/ui/src/index.ts` exists for a namespace that is not published yet). A
plugin loaded outside the shell throws a specific error rather than a `TypeError` on `undefined`.
`__noteRuntime` is a build detail, **not plugin API**: a plugin that reads it directly is reaching around
`@note/plugin-api`.

A non-Vue plugin (Excalidraw is React) bundles its framework and wraps it in one Vue component that mounts
into the element Vue gives it on `onMounted`.

### 2. A shared UI library, available and never mandatory

`@note/ui` (the shadcn-vue components, still added with `npx shadcn-vue@latest add` and never hand-edited,
per CLAUDE.md §3) is available to every plugin. It is **source-only** — resolved through `exports` to
`.ts` and `.vue`; a `dist/` was tried and is missing in a fresh clone and stale after an edit.

- The shell compiles `@note/ui/styles.css?inline` once (`lib/ui-stylesheet.ts`) and `ContainerHost`
  adopts that constructed sheet **by reference** into every plugin shadow root, **before** the plugin's
  own sheet, so a plugin can always override it and one that imports nothing is unaffected.
- Tailwind 4 is shadow-DOM native (the theme compiles to `:root, :host`, preflight to `html, :host`), so no
  `important:` scoping is needed. Plugin builds use `@tailwindcss/vite` with `tailwindcss/utilities` only;
  preflight and theme arrive in the shared sheet.
- **Portals must target the plugin root**: reka-ui's Portal defaults to `body`, outside the shadow root
  and the adopted sheet. Wrap in `<ConfigProvider :teleport-to>` with `ctx.root`, or use
  `packages/ui/src/lib/mount.ts`.
- **A fallback ladder per component** where reka-ui does not survive the shadow boundary: use as-is →
  patch the assumption → hand-write the primitive in `@note/ui`. The import site is the same on every
  rung. `Combobox` is the known candidate: `ComboboxInput` reads `document.activeElement` raw.
- Every plugin keeps its own `style.css`. **Bespoke layout CSS stays hand-written** (calendar grid, chat
  message list); the library targets controls and menus.

### 3. A package whose output is a bundle has no runtime dependencies

**`dependencies` means what a Node process must resolve after the build.** A bundled package's imports are
`devDependencies`; what the shell supplies (`vue`, `reka-ui`) is a `peerDependency`. This applies to
`@note/client`, `@note/ui`, `@note/editor-document` and the frontend half of every plugin. A plugin's
`dependencies` are the reachable imports of `service/**` (plus the `src/` modules it imports); a plugin
with no `service/` declares none. It does not apply to `@note/editor-model`, `@note/protocol` or
`packages/server`.

**npm computes `dev` once over the whole workspace root**, and every workspace is a production dependency
of the root — so a frontend library in _any_ workspace's `dependencies` is unprunable from _every_ service
image. Fixing the plugins alone moved nothing until `@note/ui` and `@note/client` were fixed too. `npm ls
<pkg> --omit=dev` shows the path.

### 4. A plugin's backend is a bundle too, and its packages stay imports

`npm run build:services` (`scripts/build-services.mjs`) bundles every `service/main.ts` with esbuild into
`lib/service.js` beside it, and the service image runs that with `node`. Only the plugin's own modules —
`service/` and the `src/` files it imports — go into the bundle; every bare specifier is left an import
(`packages: "external"`), so §3 still decides what the image installs and `check-runtime-deps.mjs` still
checks what the bundle will load. `lib/`, not `dist/`, because `dist/` is the frontend bundle, which the
service serves whole ([0233](0233-a-plugin-serves-its-own-bundle-signed-and-the-platform-keeps-a-copy.md)).
Development keeps `tsx watch`, for the reload; it applies the same esbuild transform.

Until 2026-10-28 the image ran the TypeScript with a tsx installed globally, because `--omit=dev` drops it.
That copy was pinned by hand, drifted two minors behind the lockfile, and in `v1.0.46` generated invalid
code for a JSON-main package that plain `node` loads fine — a failure no build could see, because nothing
was compiled before the pod started.

The deployment names no `command` and the image's `CMD` is the only statement of what runs, so a rollback
to an image from before this change still starts.

## Consequences

- **Plugins are versioned against the shell's Vue, Loro and reka-ui.** A major upgrade of any of them is a
  coordinated rebuild of every plugin, and `@note/ui` is a versioned API surface: restyling it restyles
  plugins. `__noteRuntime` carries a `version`, unused; a third-party ecosystem would need the loader to
  refuse a mismatch.
- Plugin bundles carry their own code and not the framework, which keeps the offline copy of them small.
- An open reka-ui modal sets `pointer-events: none` outside itself, so Playwright's actionability check
  refuses an outside click; tests use `page.mouse.click()`.
- **A frontend dependency added to `dependencies` silently regrows every service image**, including ones
  that never use it. It is invisible in a diff and shows only as image size (mail went from 270 MB to
  62 MB when this was fixed). Moving a package the other way when a service first imports it fails loudly
  at build time.
- **A service's module graph is checked at build time.** A relative import that does not resolve, or a
  `src/` module that pulls in a `.vue` file, fails `npm run build` rather than a pod. A missing _package_
  still shows only in the image, at `check-runtime-deps.mjs`, because packages are not bundled.
- Bundling every package as well would drop `npm ci --workspace` from the image entirely, and is not done:
  native bindings (`@napi-rs/*`) and `createRequire` lookups such as mail's `flowed.ts` would each need an
  exception, and the dependency rule in §3 would stop being checkable.
- Not built: sharing `@note/ui` and `@note/editor-document`/CodeMirror across plugins at runtime. Several
  plugins ship byte-identical copies of them; the shim cannot enumerate an SFC module's exports.

## History

- 2026-08-11 — `__noteRuntime` shares Vue and loro-crdt with plugins through build-time shims (was ADR 0004).
- 2026-08-15 — `@note/ui` and a shared Tailwind sheet adopted into plugin roots; `reka-ui` joins the shared runtime (was ADR 0026).
- 2026-08-19 — Bundled packages declare no runtime dependencies (was ADR 0038).
- 2026-10-28 — A plugin's backend is bundled by esbuild and run by `node`; the image's global tsx is gone.
- 2026-12-03 — A plugin's backend serves its own `dist/`; the shared plugin origin is gone (ADR 0233).
