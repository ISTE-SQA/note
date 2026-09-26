# 0107 — The platform has a declared surface, two backends implement it, and a double may model the network but not the platform

- **Status:** accepted
- **Date:** 2026-09-01
- **Revised:** 2026-09-01
- **Absorbs:** 0108
- **Related:** [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md), [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md), [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)

## Context

The local origin ([0002](0002-the-desktop-app-is-electron-around-a-local-origin.md)) put a layer between the shell and the platform and gave it two
backends: the real server and `LocalOrigin`. The layer is **HTTP**. What it never had was a
**declared surface**: both backends implemented "whatever, by convention", and the offline backend's
whole logic was "does the store happen to hold this exact URL string? otherwise 503".

That made three different things one response, byte for byte: a route with no offline answer that
should have one, a route that has one but this URL was never copied, and a route that can never be
answered offline. **Missing functionality was indistinguishable from working correctly.** And the URL
is the copy's cache key ([0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)), built twice — in `packages/client/src/lib/api.ts` and in
some forty places in the desktop main process — so `?after=a+b` against `?after=a%20b`, or a
different parameter order, was not an error but a miss.

Three bugs shipped this way, each with its owning suite green, because the test double was written by
the same hand as the code from the same belief:

| The double said                   | The platform said                                       | What the user saw                                |
| --------------------------------- | ------------------------------------------------------- | ------------------------------------------------ |
| `/children` answers with no query | the shell sends `?limit=200`, plugin views `?limit=500` | a directory offline: "cannot load its contents"  |
| `updatedAt` never changes         | it changes on every write                               | nothing — the test passed with the guard removed |
| `GET /:id/crdt` answers `200`     | `401 Invalid service token`                             | every never-opened document, blank               |

**The desktop app is the primary deployment**; the website is a supported alternative. A route with
no offline answer is a hole in the main product, not a degraded fallback.

## Options

- **Better doubles.** Done three times; each fix local and correct, none made the fourth less likely.
- **A typed facade replacing HTTP**, method per endpoint. Rejected, and not because of the browser:
  `<img src>`, range requests, blob streaming and the `/api/ws` upgrade must stay URLs, so a facade
  leaves two seams where there is one. And the copy lives in the main process, the shell in the
  renderer: a facade would cross `preload.cjs`, where **every bridge field is optional for ever**
  because the cached shell is always newer than the installed app. A hundred methods across that
  boundary is a compatibility matrix wearing a type. HTTP is already the version-tolerant contract —
  an old app proxies a route it has never heard of.
- **Delete every double** and run the desktop suite against a real app. Loses what doubles are for: a
  429 storm, a hanging socket, a body over the 64 MB ceiling — conditions a real server will not
  produce on demand.

## Decision

**The routes are declared once, in `@note/protocol`, and the offline backend's answer for every one of
them is exhaustive.**

- **The catalogue** (`packages/protocol/src/routes.ts`): per route, `method`, `pattern` as the server
  registers it, and `actor` — which credential the platform accepts (`public`, `user`, `admin`,
  `userOrService`, `service`, `renderService`, `releaseToken`). **`url(name, params, query)` is the
  only place a path or query string is assembled**, on either side of the wire; `match(method,
pathname)` maps a request back to its name. `api.ts`, the walk, the courier and the plugin views all
  build URLs with it, so the copy's key and the shell's request are one thing.
- **The offline map** (`packages/desktop/src/store/offline.ts`) is
  `Record<RouteName, OfflineAnswer>`, and an answer is where the reply comes from with no server:
  `copy` (the stored response for that URL), `model` (rows in the local database, any paging or
  filter), `app` (answered by the app itself — search, the socket), `outbox` (queued, [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md))
  or `server` (needs the server, on purpose). **Adding a route stops the desktop package compiling
  until somebody decides which.** `needsServer` is a good answer; each group carries its reasoning.
- **A 503 says which of the reasons it is** (`whyUnavailable`): not copied yet, queued, the app could
  not answer, or this needs the server.
- **HTTP remains the transport.** Nothing about the wire changed, so no cached shell or installed app
  was affected.
- **The server still registers its own routes.** Generating Fastify registrations from the catalogue
  was declined; instead `packages/server/test/routes.integration.test.ts` asserts that the catalogue
  and the registrations are the same set, with the same methods and the same guards.

**A test double may model the network — rates, timeouts, sizes, refusals — and may not model the
platform.** Each suite makes the claim it can make:

| Suite                    | Far end               | Answers                                          |
| ------------------------ | --------------------- | ------------------------------------------------ |
| `packages/desktop/test/` | a double              | what this code does when the network does X      |
| `packages/server/test/`  | a real `buildApp`     | whether the platform answers what this code asks |
| `e2e-offline/`           | the running dev stack | whether the shell can read what the copy holds   |

## Consequences

- "Not implemented offline" is a state the product can have on purpose, written down where it can be
  read — the first complete answer to what this app does with no server.
- Nobody can key the copy under a URL the shell will not send: there is no second place to write one.
- `@note/protocol` holds something that is not a wire type. It stays the right home: both sides
  depend on it, it has no runtime dependency beyond zod, and a path is as much protocol as a body.
- Request and response schemas are not in the catalogue yet; many live in the route file that uses
  them. Adding them is additive.
- Plugin services' doubles fake the typed `PluginServiceClient`, so they cannot get a URL wrong but
  can be wrong about behaviour; the same rule and remedy (`buildApp` in a plugin's own suite) apply.
- Whether `npm run check` runs `e2e-offline/` stays open: it needs a running stack.
- To reverse: the catalogue is deletable in favour of local construction, at the cost of the guarantee.

## History

- 2026-09-01 — Path construction moves into `@note/protocol`; contract tests against a real `buildApp`; a double may model the network, not the platform (was ADR 0107).
- 2026-09-01 — Reframed the same day: the defect is an undeclared surface, and the desktop is the primary deployment; catalogue with `actor`, exhaustive offline map, stage 4 replaced by a catalogue-matches-registrations test (was ADR 0108).
