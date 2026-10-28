# Every deployable in this repository is built from this one file, as a stage each — twelve images:
# the API server, the shell, the plugin origin, the export renderer, and one per plugin backend, of
# which there are eight. The alternative, a Dockerfile per package, would rebuild `npm ci` and
# `tsc -b` once per image, and this is a workspace with project references where nothing can be built
# alone anyway.
#
# Runtime dependencies are still installed per deployable, with `npm ci --workspace`, so sharing the
# build does not mean sharing the tree that ships.
#
# It uses no BuildKit-only syntax — no `# syntax=` directive, no `RUN --mount=type=cache`. The
# release images are built by kaniko (`.gitlab-ci.yml`, and ADR 0129: the runner is unprivileged, so
# no builder that has to mount anything works there), and a cache mount is a parse error to it rather
# than a slower build.
#
# Debian rather than Alpine throughout, for one reason: `@node-rs/argon2` resolves a prebuilt native
# binding per libc. A musl builder feeding a glibc runtime is the kind of mistake that only shows up
# at the first login attempt. It is also the distribution Playwright supports for Chromium, which
# matters now that the renderer installs its browser onto this base rather than starting from
# Playwright's own image.

ARG NODE_IMAGE=node:24-bookworm-slim


# ---------------------------------------------------------------------------------------------
# deps — the full dependency tree, dev included, because the build needs tsc, vite and vue-tsc.
# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS manifests
WORKDIR /app

# Only the manifests, so this layer survives every source edit. `package-lock.json` is committed
# precisely so this is reproducible (CLAUDE.md §1).
#
# **Every** workspace, and that word is load-bearing. `npm ci` treats a workspace whose directory is
# absent as one that does not exist: it succeeds, quietly installs a smaller tree, and leaves no
# symlink in `node_modules/@note/`. What that produces is not a build error but an image that starts
# and then throws on its first import — which is exactly what happened when `@note/search-sql`, a
# runtime dependency of the server, was missing from this list. Adding a package anywhere under
# `packages/` means adding a line here.
COPY package.json package-lock.json ./
COPY packages/client/package.json                 packages/client/
COPY packages/compression/package.json            packages/compression/
COPY packages/container-model/package.json        packages/container-model/
COPY packages/desktop/package.json                packages/desktop/
COPY packages/editor-document/package.json        packages/editor-document/
COPY packages/editor-model/package.json           packages/editor-model/
COPY packages/plugin-api/package.json             packages/plugin-api/
COPY packages/plugin-sdk-server/package.json      packages/plugin-sdk-server/
COPY packages/protocol/package.json               packages/protocol/
COPY packages/render-service/package.json         packages/render-service/
COPY packages/search-sql/package.json             packages/search-sql/
COPY packages/server/package.json                 packages/server/
COPY packages/ui/package.json                     packages/ui/
COPY packages/plugins/calendar/package.json       packages/plugins/calendar/
COPY packages/plugins/chat/package.json           packages/plugins/chat/
COPY packages/plugins/directory/package.json      packages/plugins/directory/
COPY packages/plugins/disposable/package.json     packages/plugins/disposable/
COPY packages/plugins/document/package.json       packages/plugins/document/
COPY packages/plugins/excalidraw/package.json     packages/plugins/excalidraw/
COPY packages/plugins/file/package.json           packages/plugins/file/
COPY packages/plugins/hylimo/package.json         packages/plugins/hylimo/
COPY packages/plugins/literature/package.json     packages/plugins/literature/
COPY packages/plugins/mail/package.json           packages/plugins/mail/
COPY packages/plugins/mediawiki/package.json      packages/plugins/mediawiki/
COPY packages/plugins/probe/package.json          packages/plugins/probe/
COPY packages/plugins/rocketchat/package.json     packages/plugins/rocketchat/
COPY packages/plugins/table/package.json          packages/plugins/table/
COPY packages/plugins/workflow/package.json       packages/plugins/workflow/

# Two binary downloads, skipped, for the same reason in both cases: nothing in any image here runs
# them, and each is hundreds of megabytes into a layer that is thrown away.
#
# PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD — the render service's runtime image is Playwright's own and
# already carries the browsers.
#
# ELECTRON_SKIP_BINARY_DOWNLOAD — `@note/desktop` is here because `tsconfig.build.json` references
# it, so `npm run build` below builds it and needs Electron's type declarations. Those ship inside
# the npm package; the runtime it would otherwise fetch is a desktop binary, and nothing in a
# cluster has a screen to draw on.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    ELECTRON_SKIP_BINARY_DOWNLOAD=1


# ---------------------------------------------------------------------------------------------
# deps — the full dependency tree, dev included, because the build needs tsc, vite and vue-tsc.
# ---------------------------------------------------------------------------------------------
FROM manifests AS deps
RUN npm ci --no-audit --no-fund


# ---------------------------------------------------------------------------------------------
# build — tsc -b, then the plugin bundles, then the client.
# ---------------------------------------------------------------------------------------------
FROM deps AS build
WORKDIR /app

# A plugin manifest names its own backend's URL, and `vite build` bakes that value into the
# `plugin.json` it emits (see any `manifest.ts`). The platform reads it to route RPC, so it has to be
# the address the *server* will use — an in-cluster Service name, not anything the browser knows.
# These are build arguments and not runtime environment for that reason: by the time the plugin is
# installed, the manifest is already a stored artefact.
ARG MAIL_SERVICE_URL=http://note-svc-mail:4311
ARG ROCKETCHAT_SERVICE_URL=http://note-svc-rocketchat:4312
ARG MEDIAWIKI_SERVICE_URL=http://note-svc-mediawiki:4313
ARG LITERATURE_SERVICE_URL=http://note-svc-literature:4314
ARG TABLE_SERVICE_URL=http://note-svc-table:4315
ARG DRAWING_SERVICE_URL=http://note-svc-excalidraw:4316
ARG CALENDAR_SERVICE_URL=http://note-svc-calendar:4317
ARG HYLIMO_SERVICE_URL=http://note-svc-hylimo:4318
ENV MAIL_SERVICE_URL=${MAIL_SERVICE_URL} \
    ROCKETCHAT_SERVICE_URL=${ROCKETCHAT_SERVICE_URL} \
    MEDIAWIKI_SERVICE_URL=${MEDIAWIKI_SERVICE_URL} \
    LITERATURE_SERVICE_URL=${LITERATURE_SERVICE_URL} \
    TABLE_SERVICE_URL=${TABLE_SERVICE_URL} \
    DRAWING_SERVICE_URL=${DRAWING_SERVICE_URL} \
    CALENDAR_SERVICE_URL=${CALENDAR_SERVICE_URL} \
    HYLIMO_SERVICE_URL=${HYLIMO_SERVICE_URL}

COPY tsconfig.json tsconfig.build.json ./
COPY scripts/ scripts/
COPY packages/ packages/

# The repo's own build: project references first, then every plugin bundle, then the shell.
RUN npm run build

# The plugin origin's document root, assembled here rather than by a COPY per plugin in the stage
# that serves it.
#
# The reason is that the list was wrong three plugins running: `chat`, `hylimo` and `workflow` were
# written, built, and known to `plugins:sync`, and the origin served none of them — which is not a
# build failure but an instance where the sidebar works and every container of those types 404s.
# A loop over what the build actually emitted cannot drift from it.
#
# `plugin.json` is what `PluginRegistry.install` fetches, so a bundle without one is useless to the
# platform; failing here beats discovering it from a 404 in an install job ten minutes later.
RUN set -eu; \
    for dist in packages/plugins/*/dist; do \
        name=$(basename "$(dirname "$dist")"); \
        if [ ! -f "$dist/plugin.json" ]; then \
            echo "plugin '$name' built no plugin.json — the origin would serve a manifest-less bundle" >&2; \
            exit 1; \
        fi; \
        mkdir -p /origin/"$name"; \
        cp -a "$dist/." /origin/"$name"/; \
        echo "origin: $name"; \
    done


# ---------------------------------------------------------------------------------------------
# Runtime dependencies, one scoped install per deployable.
#
# `--workspace` is what keeps a plugin backend from carrying the platform's dependencies. The mail
# service's tree has imapflow and nodemailer in it and has no fastify and no drizzle-orm, because
# the spec's claim about a plugin service — that it holds no database credential "because there is
# nothing here for one to open" — is worth being true of the image and not only of the environment.
#
# No `--include-workspace-root`: the root package.json has no runtime dependencies at all, only dev
# ones, so including it adds Playwright and the lint toolchain and nothing that runs.
#
# This only prunes what it does because of ADR 0004: a package whose output is a bundle declares no
# runtime dependencies, so vue, reka-ui, `@note/ui` and Excalidraw's React tree are devDependencies
# everywhere they appear. The mail service's tree went from 270 MB to 62 MB that way.
#
# npm computes `dev` once over the whole workspace root, and every workspace is a production
# dependency of that root — so a frontend package moved back into some *other* package's
# `dependencies` regrows every image here, including images for plugins that never import it. The
# symptom is image size and nothing else.
# ---------------------------------------------------------------------------------------------

# `packages/desktop` is removed before each install, and this is the concrete case the paragraph
# above describes rather than a hypothetical one. Electron's `@electric-sql/pglite` is a *production*
# dependency of the desktop app, npm computes `dev` once over the whole workspace, and `--omit=dev`
# therefore keeps it — so the API server's image gained 26 MB of an embedded Postgres it will never
# open, on the day `packages/desktop/package.json` was added to the manifests stage so that
# `tsc -b` could build the desktop project.
#
# It is removed here rather than left out of `manifests` because the two stages need different
# things: the *build* needs the manifest (the project is in `tsconfig.build.json`), and the runtime
# trees need it gone. npm treats an absent workspace directory as a workspace that does not exist,
# which is a trap everywhere else in this file and is exactly the behaviour wanted here.
#
# A native package ships one prebuilt binding per platform *and per libc*, and both `linux-x64-gnu`
# and `linux-x64-musl` match this machine, so npm installs both and the runtime loads one. Every
# image here is Debian, so the musl half is dead weight in all of them — 29 MB of it in
# `@napi-rs/canvas` alone, which is the largest single thing in the server image after pdfjs.
#
# Dropped here rather than in the runtime stages, which is the whole point: a `RUN rm` after the
# `COPY --from=*-deps` writes a whiteout and the bytes stay in the layer underneath. Measured — the
# image did not lose a byte until this moved up here.
#
# Only the musl copies. Deleting the whole of `@napi-rs/canvas` looks safe from `extract.ts`, which
# asks pdfjs for text with `disableFontFace` and `useSystemFonts: false` and never renders a page.
# It is not: pdfjs's legacy build takes `DOMMatrix` and `ImageData` from canvas at *module load*, so
# the import throws `ReferenceError: DOMMatrix is not defined` and every PDF in the instance silently
# stops being indexed.
FROM manifests AS pruned
RUN rm -rf packages/desktop

# Each runtime stage takes the whole of its `/app` from here, not `/app/node_modules`: npm does not
# promise a flat tree, and where it puts a package is not something this file can predict. `v1.0.23`
# shipped a server image with no `drizzle-orm` in it because npm had put it in
# `packages/server/node_modules`, and the runtime stages copied only the root. Nothing about drizzle
# conflicted: its *optional* peers include `@op-engineering/op-sqlite`, whose peer `react-native` wants
# `react@19`, and the root holds excalidraw's `react@18` — npm weighs a peer chain it will never
# install, finds a conflict at the root, and nests. That chain moves whenever any of those publish, so
# the next lockfile can put this package, or another, somewhere else again.
#
# Copying `/app` ships every `node_modules` the install wrote, wherever it is, and nothing else: this
# stage holds only the manifests and the install. The lockfile is dropped because nothing at runtime
# reads it. `check-runtime-deps.mjs` at the end of each runtime stage is the part that notices when an
# image still cannot resolve what its workspaces declare, and fails the build instead of the deploy.
FROM pruned AS server-deps
RUN npm ci --omit=dev --workspace=@note/server --no-audit --no-fund \
    && find node_modules -maxdepth 3 -type d -name '*-linux-*-musl' -prune -exec rm -rf {} + \
    && rm package-lock.json

FROM pruned AS render-deps
RUN npm ci --omit=dev --workspace=@note/render-service --no-audit --no-fund \
    && find node_modules -maxdepth 3 -type d -name '*-linux-*-musl' -prune -exec rm -rf {} + \
    && rm package-lock.json

FROM pruned AS plugin-deps
# Which plugin this image is for. Every plugin directory `<name>` is the package `@note/plugin-<name>`.
ARG PLUGIN
RUN npm ci --omit=dev --workspace=@note/plugin-${PLUGIN} --no-audit --no-fund \
    && find node_modules -maxdepth 3 -type d -name '*-linux-*-musl' -prune -exec rm -rf {} + \
    && rm package-lock.json


# ---------------------------------------------------------------------------------------------
# server — the API server, and the bootstrap jobs, which are the same binary run with a different
# command. No plugin service code: those are images of their own.
# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS server
WORKDIR /app
ENV NODE_ENV=production

# The install, whole: every `node_modules` npm wrote and every workspace's package.json, which the
# symlinks in node_modules/@note/* need at the same relative path for resolution to land.
COPY --from=server-deps /app ./

# What those manifests' entry points name. A workspace added to the server's dependencies needs a
# line here, and `check-runtime-deps.mjs` below fails the build until it has one.
COPY --from=build /app/packages/protocol/dist                packages/protocol/dist/
COPY --from=build /app/packages/container-model/dist         packages/container-model/dist/
COPY --from=build /app/packages/editor-model/dist            packages/editor-model/dist/
COPY --from=build /app/packages/search-sql/dist              packages/search-sql/dist/
COPY --from=build /app/packages/compression/dist             packages/compression/dist/
COPY --from=build /app/packages/server/dist                  packages/server/dist/

# Drizzle needs the migration SQL at runtime, not only at generate time.
COPY --from=build /app/packages/server/drizzle               packages/server/drizzle/


# The cluster-side bootstrap: the plugin sync and the service-token issuing run from here.
COPY infra/docker/bootstrap/ bootstrap/

COPY infra/docker/check-runtime-deps.mjs /opt/
RUN node --experimental-import-meta-resolve /opt/check-runtime-deps.mjs packages/server

USER node
EXPOSE 8080
CMD ["node", "packages/server/dist/index.js"]


# ---------------------------------------------------------------------------------------------
# plugin-service — one image per plugin backend, selected with `--build-arg PLUGIN=<name>`.
#
# A plugin's backend is never compiled: `npm run build` in a plugin runs `vite build`, which emits
# the browser bundle and the manifest and nothing else. The service is TypeScript executed by tsx,
# here exactly as in development, so tsx is a runtime dependency of this image rather than a tool.
#
# `src/` comes along because a service imports from it — the mail service's preview, the calendar's
# model, RocketChat's outbound formatting. Those files were written to be shared and import nothing
# beyond `@note/protocol`, so nothing Vue is dragged in by taking the directory whole; taking it
# whole means a service that starts importing one more of them still starts.
# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS plugin-service
ARG PLUGIN
WORKDIR /app
ENV NODE_ENV=production
# ARG does not survive into the running container, and the entrypoint needs the name.
ENV PLUGIN=${PLUGIN}

# tsx is a devDependency, so `npm ci --omit=dev` drops it and the service's interpreter has to be
# installed here instead — which means this version answers to nothing. The lockfile has resolved
# 4.23.15 for a long time, so development, the dev stack and `test:e2e` all run that; this line sat
# at 4.20.0, two minors below, and nothing compares the two. The gate never starts a service image,
# so the only place the gap can show is a deployed pod.
#
# It showed in `v1.0.46`. mailparser 3.12.4 arrived with an ESM build whose `tlds.cjs` requires a
# package whose main is a JSON *array*, and tsx 4.20.0 builds a named-exports facade for it that
# comes out as `0 && (module.exports = {0,1,...,1437})` — not JavaScript. The mail service
# crash-looped on a `SyntaxError` pointing at a file that is valid JSON, and only that service,
# because only it reaches a JSON-main package across an ESM bridge. Plain `node` loads it fine, so
# the stack names mailparser and tlds and never names the interpreter that is actually at fault.
#
# Keep this equal to the lockfile's `node_modules/tsx`, and raise both together.
RUN npm install -g tsx@4.23.15

COPY --from=plugin-deps /app ./

# Only the shared packages a service actually imports: the SDK it is written against, the wire types,
# and the editor model two of them use to project a container to text.
COPY --from=build /app/packages/protocol/dist                  packages/protocol/dist/
COPY --from=build /app/packages/editor-model/dist              packages/editor-model/dist/
COPY --from=build /app/packages/plugin-api/dist                packages/plugin-api/dist/
COPY --from=build /app/packages/plugin-sdk-server/dist         packages/plugin-sdk-server/dist/

COPY --from=build /app/packages/plugins/${PLUGIN}/service      packages/plugins/${PLUGIN}/service/
COPY --from=build /app/packages/plugins/${PLUGIN}/src          packages/plugins/${PLUGIN}/src/

COPY infra/docker/check-runtime-deps.mjs /opt/
RUN node --experimental-import-meta-resolve /opt/check-runtime-deps.mjs packages/plugins/${PLUGIN}

USER node
CMD ["sh", "-c", "exec tsx packages/plugins/$PLUGIN/service/main.ts"]


# ---------------------------------------------------------------------------------------------
# render — the same Node base as everything else, with Chromium installed onto it by Playwright.
#
# It used to be `FROM mcr.microsoft.com/playwright`, on the argument that a browser's shared
# libraries are not worth assembling by hand and the version has to match the `playwright` package
# exactly. The second half of that is still true and is what this does — `playwright install` is run
# *by the installed package*, so the build it fetches is by construction the one the package drives,
# which pinning an image tag only approximates. The first half was paid for in full and measured:
#
#     /ms-playwright   1.3 GB   chromium 390M · headless shell 262M · firefox 302M · webkit 293M
#
# Firefox and WebKit are 595 MB of browsers this service cannot launch — `renderer.ts` imports
# `chromium` and nothing else — and Playwright's image also carries an Ubuntu of its own with the
# system libraries for all three. That made the renderer 2.6 GB, sharing not one layer with the
# eleven other images, which is most of the deployment's disk on its own.
#
# On the shared Node base, with only Chromium and only Chromium's libraries, the same service is a
# fraction of that and the layers underneath it are the ones the API server and the eight plugin
# backends already pull.
#
# `--with-deps` is what makes this safe to do by hand: it is Playwright's own list of apt packages
# for this distribution, not a list maintained here.
# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS render
WORKDIR /app
ENV NODE_ENV=production

COPY --from=render-deps /app ./

# Out of $HOME and into a path of its own, because the process that installs the browser is root and
# the process that launches it is not. Playwright's own image uses this location for the same reason.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# Before the `COPY --from=build` lines, not after them. A cached RUN's key covers everything above it
# in the stage, and `build` changes on every release, so below those lines this — the largest layer in
# the file, Chromium and its apt packages — was rebuilt and pushed to the layer cache on every tag
# although it depends on nothing but the lockfile.
RUN npx playwright install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/* /root/.npm \
    && useradd --create-home --user-group pwuser \
    && chown -R pwuser:pwuser /ms-playwright

COPY --from=build /app/packages/protocol/dist               packages/protocol/dist/
COPY --from=build /app/packages/editor-model/dist           packages/editor-model/dist/
COPY --from=build /app/packages/render-service/dist         packages/render-service/dist/

COPY infra/docker/check-runtime-deps.mjs /opt/
RUN node --experimental-import-meta-resolve /opt/check-runtime-deps.mjs packages/render-service

USER pwuser
CMD ["node", "packages/render-service/dist/index.js"]


# ---------------------------------------------------------------------------------------------
# client — the shell, as static files.
# ---------------------------------------------------------------------------------------------
FROM nginxinc/nginx-unprivileged:1.29-alpine AS client
COPY infra/docker/nginx-client.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/packages/client/dist /usr/share/nginx/html
EXPOSE 8080


# ---------------------------------------------------------------------------------------------
# plugin-origin — every plugin bundle on an origin of its own, `/<name>/` each, exactly as
# `scripts/serve-plugins.mjs` lays them out in development. It is deliberately not reachable from
# outside the cluster: the browser only ever sees plugin assets through the platform's proxy (D4),
# so a route to this Service would create the cross-origin path the proxy exists to prevent.
#
# One COPY of the tree the build stage assembled, so that a plugin added to the repository is served
# by the next image without anything here being edited. What still has to be edited is the
# `firstParty` list in `packages/server/src/cli/sync-plugins.ts`: that list decides what gets
# *installed*, this stage decides what gets *served*, and the two are different questions.
# ---------------------------------------------------------------------------------------------
FROM nginxinc/nginx-unprivileged:1.29-alpine AS plugin-origin
COPY infra/docker/nginx-plugin-origin.conf /etc/nginx/conf.d/default.conf
COPY --from=build /origin /usr/share/nginx/html
EXPOSE 8080
