# 0038 — A package that compiles to a bundle has no runtime dependencies

- **Status:** superseded by [0004](0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-19

## Context

A plugin package is two programs. `src/` is a browser bundle that Vite compiles, hashes and hands to
the plugin origin; `service/` is a long-lived Node process that `tsx` runs from source. They share a
directory, a name and — until this ADR — one `dependencies` block.

That block is the only input to `npm ci --omit=dev --workspace=@note/plugin-<name>`, which is how
`infra/docker/Dockerfile` builds a service image without the rest of the repository in it. It worked
for the platform half — the mail image has no fastify and no drizzle-orm, because `--workspace`
selects a subtree — and not at all for the frontend half. The mail service, which speaks IMAP and
SMTP, installed **270 MB**: vue, reka-ui, `@vueuse/core`, `@lucide/vue`, the CodeMirror tree, vite
and typescript. The excalidraw service, which does nothing but hold a Loro document, installed 237 MB
including React.

`@note/ui` is the sharpest case. ADR 0026 rejected a `dist/` for it and made it source-only, resolved
through `exports` straight to `.ts` and `.vue`. Importing it from Node cannot work. It was a
production dependency of all eleven plugins anyway, and it is what dragged vue and reka-ui in.

## The part that is not obvious

Fixing the plugin packages alone moved almost nothing. **npm computes `dev` once, over the whole
workspace root**, and every workspace is itself a production dependency of that root. So
`@note/ui`'s own `dependencies` were production edges no matter who imported it and how, and
`@note/client` listing vue and reka-ui under `dependencies` — which looks unremarkable for an
application — kept them unprunable from _every other workspace's_ install.

`npm ls vue --omit=dev` says this out loud: before the change the only path it printed was
`note@0.1.0 → @note/ui → vue`, from the root, with no plugin in it.

## Decision

**A package whose output is a bundle declares no runtime dependencies. Its imports are
devDependencies, and what a consumer must supply is a peerDependency.**

`dependencies` means one thing here: _what a Node process must resolve after the build has finished_.
Nothing in this repository is published, so `--omit=dev` is the only consumer of the distinction, and
a build input is not a runtime dependency. After `vite build` a frontend import is inside the bundle,
or externalised to `globalThis.__noteRuntime` (ADR 0004), and in neither case resolved again.

This applies to `@note/client`, `@note/ui`, `@note/editor-document` and the frontend half of all
eleven plugins. It does not apply to `@note/editor-model`, whose `@lezer` parsers the mail service
really does run, or to `@note/protocol`, or to anything under `packages/server`.

For a plugin, the runtime set is the reachable import set of `service/**` plus the `src/` modules it
imports — mechanical, and how the split here was derived. The four plugins with no `service/`
therefore declare nothing. That reads oddly and is correct: there is no process to have them.

`@note/ui` keeps `vue` and `reka-ui` as peerDependencies, matching `@note/plugin-api` and
`@note/editor-document`, because those two are supplied by the shell rather than bundled.

## Consequences

Measured with `npm ci --omit=dev --workspace=<pkg>` against the real lockfile:

| Deployable                | Before | After |
| ------------------------- | -----: | ----: |
| `@note/plugin-mail`       | 270 MB | 62 MB |
| `@note/plugin-excalidraw` | 237 MB | 39 MB |
| `@note/plugin-table`      | 237 MB | 39 MB |

- The spec's line about a plugin service — that it holds no database credential "because there is
  nothing here for one to open" — is now true of the image in both directions: no platform code, and
  no shell code either.
- **A frontend dependency added to `dependencies` silently regrows every image**, including images
  for plugins that do not use it, because of the global `dev` computation above. That is the failure
  mode to watch for; it is invisible in a diff and shows up only as image size.
- Adding a plugin's first backend import of a package it already used in the browser needs the
  package moved between blocks. That failure is loud, local and at build time.
- `@note/client`'s `dependencies` block is gone entirely. Its image is nginx over `dist/`; there was
  never a `node_modules` in it.
- **The browser half is a separate, still-open question.** Sharing there is a runtime concern, not a
  packaging one, and ADR 0004 and ADR 0026 answer it for vue, loro-crdt and reka-ui. What they do not
  cover is measurable: of 20.2 MB of shipped plugin assets, 4.9 MB is a byte-identical copy of
  something another plugin also ships — `@note/editor-document` with CodeMirror in three plugins
  eagerly, `@codemirror/language-data`'s legacy modes in six lazily, `@note/ui`'s wrappers in all
  eleven. `@note/ui`'s barrel already exists to be published on `__noteRuntime` and is not;
  `scripts/vite-note-plugin.mjs` cannot shim it because it enumerates a module's exports by importing
  it in Node, which an SFC defeats. That is a solvable mechanical problem and deserves its own
  decision, including whether the shell should pay for CodeMirror on a session that opens no document.
