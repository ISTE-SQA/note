# 0233 — A plugin serves its own bundle, signed, and the platform keeps a copy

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

Moving the bundle into the backend also moves **who decides what code runs in every user's page**.
Plugin code runs in the shell's page, with the user's authority. The shared origin was a static nginx
that took no input from anywhere. A plugin backend is the most exposed process in a deployment: it
dials arbitrary IMAP and HTTP servers and parses what comes back. A backend that is compromised could
serve a changed `plugin.json` and changed code, the sweep would adopt it within seconds, and the
platform would serve it to everybody. The read-only filesystem does not prevent that, because the
process controls what its own listener answers.

## Decision

**Every plugin serves its own bundle, the platform keeps its own copy of every bundle it has
adopted, and a signed plugin's installation is pinned to its publisher's key.**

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
   - For an unsigned plugin, a file the copy lacks is fetched from the origin. A signed plugin is
     served from the copy and nowhere else (decision 8).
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
8. **A publisher signs its bundle, and installing pins the key.** One rule for every plugin, whoever
   wrote it. Rejected: a list of expected first-party builds baked into the server image (a second
   place that knows the build, and a rule for Note's plugins only), and adopting only at deploy time
   (it shortens the window and does not close it).
   - **Signing.** The shared plugin build (`scripts/lib/plugin-signing.mjs`) writes `plugin.sig.json`:
     the exact signed statement (the plugin's id, the SHA-256 of the exact `plugin.json` bytes and of
     every file the manifest lists, and when it was signed), the publisher's Ed25519 public key, and
     the signature. The statement travels as the string that was signed, so nothing is re-serialised.
   - **Pinning.** Installing records the signature, and with it the key
     (`plugin.signature`, migration `0013`). An installer may name the key it expects; `plugins:sync`
     names `PLUGIN_PUBLISHER_KEY`, which the chart sets to Note's release key (`pluginPublisherKey`).
     Otherwise the presented key is pinned and its fingerprint shown on the admin page.
   - **Updates.** The sweep adopts a build only if it is signed by the pinned key and not signed
     earlier than the build held, so an older signed build cannot be replayed. A signed installation
     never becomes unsigned. A signature that is present and does not verify is refused, never read as
     "unsigned". Changing the key is an administrator installing the plugin again.
   - **Bytes.** The copy checks every file against the SHA-256 the publisher signed before storing it,
     and records that hash as object metadata, so a later check is a `HEAD`. A build whose files do not
     all match is not adopted. The proxy serves a signed plugin from the copy and nowhere else.
   - **Unsigned plugins** install and update unchecked, as before, and the admin page says so. An
     unsigned installation pins the key of the first signed build it adopts.
   - **Where the key is.** Note's private key is the `PLUGIN_SIGNING_KEY` secret of the GitHub `release`
     environment, which only `v*` tags may use. `scripts/release-images.sh` passes it to the image
     build as a BuildKit secret (`RUN --mount=type=secret`), the one BuildKit feature the Dockerfile
     uses, so it never reaches a layer; `--require-signed`, which the release workflow passes, refuses to
     build without it and checks every plugin image for a signature. A build without the key produces
     unsigned plugins, loudly, which `plugins:sync` then refuses. Development signs with a key made on
     first use in `~/.config/note/plugin-signing-dev.pem`, so a checkout runs the production code path.

### The key signs, and nothing else sees it

The build runs with `NOTE_PLUGIN_SIGNING=deferred`, and the key is mounted only in a separate
`--network=none` step that runs `plugin-signing.mjs` over the finished dists; a signed build without the key
fails there (security review 2026-12-14, L3).

## Consequences

- A compromised plugin backend cannot change the code or the manifest users get: without the
  private key it can only serve something that is refused, and users keep the last verified copy.
  What it can still do is what its service token allows, as before.
- The key is now something to keep. If it leaks, a release that ships a new public key and an
  upgrade re-pin every installation; until then, the leaked key can sign builds the platform accepts.

- One plugin is one image, one Deployment and one URL. Its frontend and backend come from one build.
- Four more small Deployments (one per frontend-only plugin), and one less. Each requests 32 MiB.
- The bundles take about 200 MB of object storage per instance, two generations at most.
- Disabling a plugin backend in the chart (`pluginServices.<name>.enabled: false`) now also stops it
  being served. The sync installs only what is enabled. An installation that exists keeps working from
  the copy.
- The proxy's reactive re-read on a 404 still exists, for an installation the copy does not hold.
  With the copy filled it rarely fires.
- Rolling back to an older release is a re-install by `plugins:sync`, which may go back in time; the
  sweep alone refuses the older builds.

## History

- 2026-12-15 — The key is mounted only in an offline signing step (security review 2026-12-14, L3).
