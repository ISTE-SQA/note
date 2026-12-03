# 0233 — A plugin serves its own bundle, and the platform keeps a copy

- **Status:** accepted
- **Date:** 2026-12-03
- **Related:** [0004](0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md), [0038](0038-a-plugins-dependencies-are-its-backends.md), [0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md), [0105](0105-a-bundle-is-a-list-its-build-writes.md), [0129](0129-the-images-come-from-the-projects-registry.md)

## Context

The platform installs a plugin from a URL: it reads `<url>/plugin.json`, and from then on proxies the
bundle's files through `/api/plugins/:id/assets/*`. That model is per plugin. A third-party plugin
would serve its own bundle and run its own backend.

The first-party plugins were not deployed that way. One nginx image, `note-plugin-origin`, held every
plugin's `dist/` at `/<name>/`, and `scripts/serve-plugins.mjs` did the same in development. A plugin
with a backend was therefore two deployables in two places: its bundle in the shared origin, and its
service in an image of its own whose URL was baked into `plugin.json` at build time
(`*_SERVICE_URL` build arguments). The shared origin had already drifted from the build once: `chat`,
`hylimo` and `workflow` were built and never served.

The proxy also fetched every file from the origin on every request, and kept nothing. A plugin's
screens were as available as whatever served its bundle. With one static nginx that was tolerable. It
rules out serving a bundle from a plugin's backend, which runs one replica with `Recreate` (two
pollers would write the same mirror) and is down for the length of every upgrade.

## Decision

**Every plugin serves its own bundle, and the platform keeps its own copy of every bundle it has
adopted.**

1. **The copy.** `PluginBundleCopy` (`packages/server/src/plugins/bundle-copy.ts`) stores each file a
   manifest names (`frontend.entry`, `css`, `files`) in object storage under
   `plugin-assets/<id>/<path>`. It is filled **before** a build is adopted, by `install`, by the sweep,
   and by `plugins:sync`, so the registry never names a file the copy lacks. The asset proxy serves
   from the copy and falls back to the origin. The origin only has to be up when a build is adopted,
   which it is, because adopting means its manifest was just read from it.
   - Content-hashed files already in the store are skipped. The few unhashed ones (Excalidraw's
     fonts) are fetched again on each fill.
   - Each process checks each `(plugin, version)` once. An installation that predates the copy, or
     whose fill failed, is filled by the next sweep.
   - On adoption the copy is pruned to the new build and the one before it, so a browser that
     loaded the previous entry can still import its lazy chunks. Uninstalling removes the copy.
   - Every failure falls back to the origin. The copy can make a plugin more available, never less.
2. **A plugin with a backend serves its bundle from the backend.** `serveRpc` answers
   `GET /plugin.json` and the files under the plugin's `dist/`, unauthenticated, beside `/rpc` and
   `/health`. The service image carries `dist/`.
3. **A backend's `baseUrl` defaults to the URL the plugin was installed from.** A manifest that is
   served by its own backend has no other address to name, so the build no longer bakes one in.
   An explicit `baseUrl` still wins.
4. **A service without a token serves its bundle and waits.** Installing needs `plugin.json`, the
   token needs an installed plugin, and the service used to exit without a token. It now serves its
   bundle and `/health` until a token appears, read from the environment or from
   `NOTE_SERVICE_TOKEN_FILE`. In the cluster the token is a mounted Secret key, so it arrives without
   a restart.
5. **A frontend-only plugin is a static image of its own** (`plugin-static`, nginx, `--build-arg
PLUGIN=<name>`), with its own Deployment and Service. `note-plugin-origin` is gone.
6. **`plugins:sync` moves the first-party installations.** It installs from one URL per plugin, and
   re-points an installation still registered at the old origin URL. Only the CLI may do that. The
   install route still refuses an id that is installed from another URL.
7. **Development.** Plugin services serve their own bundles. `scripts/serve-plugins.mjs` serves only
   the frontend-only plugins and the two fixtures.

## Consequences

- One plugin is one image, one Deployment and one URL. Its frontend and backend come from one build.
- Four more small Deployments (one per frontend-only plugin), and one less. Each requests 32 MiB.
- The bundles take about 200 MB of object storage per instance, two generations at most.
- Disabling a plugin backend in the chart (`pluginServices.<name>.enabled: false`) now also stops it
  being served. The sync installs only what is enabled. An installation that exists keeps working from
  the copy.
- The proxy's reactive re-read on a 404 still exists, for an installation the copy does not hold.
  With the copy filled it rarely fires.
