# 0004 — How plugin code shares the shell's runtime

- **Status:** accepted
- **Date:** 2026-08-11

## Context

`Note.md` D4 puts plugins in the same page as the shell: same-origin ES modules, isolated by a shadow
root and a strict CSP rather than by an iframe. §2.3 types the frontend contract as

```ts
render(mode: "full" | "embed" | "sidebar"): Component;
```

— a **Vue component**, which the platform mounts. That only works if the component and the renderer
that mounts it come from the same Vue instance. Two copies of Vue in one page do not interoperate: a
compiled SFC render function calls the vnode helpers it was bundled with, and the other runtime's
renderer cannot patch the result. It fails at mount, not at build, and the error is unhelpful.

So a plugin must not bundle Vue. The browser, however, cannot resolve a bare `import ... from "vue"`
in a dynamically imported module — that needs an import map, and an inline `<script type="importmap">`
needs either `'unsafe-inline'` or a nonce in `script-src`, which is the exact hole D4's CSP exists to
close. (An external import map is not universally supported, and would be one more moving part in the
security-critical path.)

## Options

1. **Bundle Vue into every plugin, and let each plugin mount itself** into a host element instead of
   returning a component. Honest about non-Vue plugins (Excalidraw is React, Monaco is vanilla), but
   it discards the typed component contract in §2.3, duplicates ~60 kB per plugin, and gives every
   plugin its own reactivity system — so a `Ref` handed over in `ContainerContext` is inert.
2. **Import map** mapping `vue` to a shell-served URL. Standard, and undone by needing a CSP hole.
3. **Runtime global.** The shell publishes its own module namespaces on `globalThis.__noteRuntime`
   before importing any plugin; the plugin build rewrites `import ... from "vue"` to a generated shim
   that re-exports from that global.

## Decision

Option 3, implemented once in `scripts/vite-note-plugin.mjs` and used by every plugin package.

The shim's export list is read from the real package at build time (`Object.keys(await import("vue"))`)
rather than hand-maintained, so a Vue release that adds an export cannot silently break the one plugin
that uses it. The same mechanism covers `loro-crdt`: the shell owns the single WASM instance, and two
copies would disagree about peer identity, which is worse than a mount failure because it corrupts
data rather than throwing.

A plugin loaded outside the shell throws a specific error rather than a `TypeError` on `undefined`.

## Consequences

- One Vue instance, one reactivity system. `Ref`s in `PluginContext` are live across the boundary, and
  the §2.3 contract stands as written.
- Plugin bundles carry only their own code. This matters for the D7 service-worker story: what is
  cached is the plugin, not a copy of the framework.
- **Plugins are versioned against the shell's Vue.** There is no adapter layer, so a major Vue upgrade
  is a coordinated rebuild of all plugins. Acceptable while every plugin is first-party; a third-party
  ecosystem would need `__noteRuntime` to carry a version and the loader to refuse a mismatch. The
  version field is already there, unused.
- **A non-Vue plugin wraps its own framework in one Vue component.** React or vanilla plugins bundle
  what they need and expose it through a single component that mounts on `onMounted` into the element
  Vue gives it — the boundary is one component deep and the shadow root makes it safe.
- The runtime global is _not_ a plugin API. It is an implementation detail of the build; a plugin that
  reads `globalThis.__noteRuntime` directly is reaching around the contract in `@note/plugin-api`.
