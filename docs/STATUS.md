# Status

What actually exists, as opposed to what is planned. Update this at the end of every session.

**Current milestone:** M0, M1 and M2 complete. M3 (the document editor) is next.

## Done

### Milestone 0 — skeleton

- npm workspaces, TypeScript project references (`tsc -b`), prettier/eslint from mdeo-cloud's config,
  `.editorconfig`. There is no hosted CI on purpose — `npm run check` is the gate.
- `infra/docker-compose.yaml`: Postgres 17, Redis 8, rustfs, and LiteLLM behind the `ai` profile with
  a mock model so nothing requires a GPU or an API key.
- `packages/protocol`: error shape, auth DTOs, WebSocket envelope and close codes — all zod schemas,
  shared by both sides.
- `packages/server`: Fastify 5, zod type provider, one error handler, pino with redaction, helmet,
  CORS, cookies, per-route rate limiting, liveness and readiness probes, graceful shutdown.
- Drizzle schema and first migration: `user`, `identity`, `session`, `invite`.
- Auth end to end: argon2id (19 MiB, t=2, p=1) with rehash-on-login, HS256 access tokens, opaque
  refresh tokens in an httpOnly `SameSite=Strict` cookie scoped to `/api/auth`, rotation on every use
  and **family revocation on reuse**, invitation-only account creation, admin-gated invite issuing,
  TOTP verification (enrolment UI still to come).
- `npm run seed:admin` — the only way an empty installation gets its first account.
- WebSocket gateway: the single multiplexed socket, `system` channel, token-in-first-frame handshake
  with a 10s deadline, heartbeat, connection registry.
- `packages/client`: Vue 3.5, Vite 8, Tailwind 4, reka-ui via the shadcn-vue CLI, vue-router, login
  and invite-redemption views, an API client that keeps the access token in memory only and refreshes
  once for concurrent callers.

### Milestone 1 — containers, sync, the tree

- `packages/container-model`: fractional sibling ordering (via `fractional-indexing`) and pure tree
  helpers — forest building, ancestor walks, cycle detection — shared by the client and the server.
- Protocol: container and ACL DTOs, the `sync` and `presence` channels, and a binary frame format
  (3-byte header + raw payload) so CRDT updates do not pay base64 on every keystroke.
- Schema: `container`, `container_reference`, `acl_grant`, `crdt_update`, `crdt_snapshot`, `blob`.
- `AclService` — one recursive walk resolving inheritance, the `inheritAcl` break and ownership;
  `require()` is the single guard, used by REST and by WebSocket subscribe alike.
- `CrdtService` — the server is a full Loro peer: snapshot + append-only update log, debounced
  snapshots, compaction that drops subsumed updates, idle eviction, per-document locking.
- `ContainerService` — create, rename, move (cycle-checked inside the transaction), soft delete and
  restore of whole subtrees, keyset pagination, `hasChildren` for the sidebar's expander.
- `SyncHub` + a Redis fan-out bus — subscribe re-checks the ACL every time, updates relay to the
  other subscribers, presence is ephemeral and never persisted, an ACL change closes the
  subscriptions of whoever just lost access.
- Client: a flat container store that reconciles `containerChanged` frames and re-syncs the open part
  of the tree on reconnect; the sidebar tree with lazy expansion, context menu driven by
  `creatableIn`, inline rename, and drag-and-drop moves gated by the shared `wouldCreateCycle` check.

**Not done in M1:** the sharing dialog (the ACL API exists and is tested, the UI does not), the
`presence` channel has no consumer yet since nothing renders cursors, and the tree CRDT document
(ADR 0003).

### Milestone 2 — the plugin system

- `packages/plugin-api` — the entire surface a plugin may touch: `NotePlugin`, `ContainerTypeImpl`,
  `PluginContext`, `ContainerContext`, capabilities, the versioned shell event bus. No ambient global.
- `packages/plugin-sdk-server` — the client a plugin's **backend service** uses (D9): scoped-token
  auth, retries that distinguish retryable from safe-to-repeat, `Retry-After`, and an event stream
  over the platform socket.
- Server: install-by-URL with manifest validation, refresh/upgrade, enable/disable, uninstall,
  per-plugin settings, and a derived registry version. The **asset proxy** at
  `/api/plugins/:id/assets/*` serves manifest-allowlisted paths from the plugin's own origin with
  immutable caching for content-hashed names.
- **Scoped service tokens**: `AclService` gained one type-scoped rule for a service principal, and the
  container routes accept either a user token or a service token through a single `requireActor`
  branch. A service-created container is owned by its parent's owner.
- Client: dynamic `import()` of the proxied entry, per-instance **shadow root** with adopted
  stylesheets, per-instance Vue app and error boundary with retry, live reaction to `pluginChanged`,
  the §2.5 capability registry, and the settings dialog with per-plugin forms generated from the
  manifest's JSON Schema.
- **CSP** (§2.4.2) enforced in development as well as production, `connect-src 'self'`, no
  `unsafe-eval`. A **service worker** caches plugin assets cache-first and nothing else.
- Two first-party plugins: `dev.note.directory` (real) and `dev.note.probe` (a test fixture that
  tries to reach an external origin and ships a hostile stylesheet).

**Not done in M2:** no first-party plugin has a backend service yet, so `plugin-sdk-server` is proven
by its own tests and by the server's integration tests rather than by a running service. Capability
`invoke` is implemented but unexercised — nothing declares a capability yet.

## Deviations from the spec

| What                                                     | Why                                                                                                                                                       |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vite 8, not Vite 7 (`Note.md` §2.2)                      | vitest 4 pulls Vite 8; two copies in one tree break plugin types outright. Aligned everything on 8.                                                       |
| `otplib` v13's functional API, wrapped in `auth/totp.ts` | v13 dropped the `authenticator` singleton the spec's shape implied.                                                                                       |
| No Google Font                                           | The shadcn-vue CLI adds an `@import` from fonts.googleapis.com. That is exactly the kind of external origin D4's CSP exists to forbid, so it was removed. |
| SQL-authoritative containment tree                       | ADR 0003. Must close before the offline work in M9.                                                                                                       |
| Plugins share the shell's Vue through a runtime global   | ADR 0004. §2.3 types `render()` as returning a Vue component, which only works with one Vue instance; an import map would need a CSP hole.                |

## Not started, in the order PLAN.md wants them

M3 document editor · M4 files/search/export · M5 shell completeness · M6 agent · M7 diagrams ·
M8 integrations · M9 deployment/desktop.

## Things the next session should know

- `.env` exists locally with `SEED_ADMIN_PASSWORD` set; it is gitignored. The seeded account is
  `admin@note.local`. `PLUGIN_BOOTSTRAP_URLS` installs the first-party plugins at boot.
- Plugins must be built (`npm run build:plugins`) before they can be installed; Playwright does this
  itself, `npm run dev` runs a watch build per plugin.
- The integration tests write to whatever `DATABASE_URL` points at, namespacing rows and deleting them
  afterwards. `vitest.config.ts` sets `fileParallelism: false` — the suites share one database.
- **`POST /api/plugins` upserts.** It is the upgrade path, and it deliberately does not reset a
  plugin's stored settings; uninstalling is how configuration is thrown away.
- **`Idempotency-Key` is sent by the SDK and ignored by the platform.** Until a store of completed
  mutations exists, the SDK does not retry `POST` on 5xx. Closing this is a server-side change.
- The two ADRs `PLAN.md` asks for are still unwritten: **document editor core** (blocks M3, write it
  first) and **Tauri vs Electron** (blocks M9).
- Client-side CRDT documents do not exist yet: `PluginContext.document()` rejects on purpose. It lands
  with the editor in M3, and that is also when `wasm-unsafe-eval` will have to join the CSP.
- `Note.md` and `PLAN.md` live in the parent directory, outside this repository, and are therefore not
  version-controlled with the code that implements them.
