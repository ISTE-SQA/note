# Status

What actually exists, as opposed to what is planned. Update this at the end of every session.

**Current milestone:** M0 and M1 complete. M2 (the plugin system) not started.

## Done

### Milestone 0 — skeleton

- npm workspaces, TypeScript project references (`tsc -b`), prettier/eslint from mdeo-cloud's config,
  `.editorconfig`, CI on push and pull request.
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
  with a 10s deadline, heartbeat, connection registry. `sync` / `presence` / `notify` / `agent` are
  declared in the protocol but not implemented.
- `packages/client`: Vue 3.5, Vite 8, Tailwind 4, reka-ui via the shadcn-vue CLI, vue-router, login
  and invite-redemption views, a shell with a connection indicator and a theme toggle, an API client
  that keeps the access token in memory only and refreshes once for concurrent callers.
- 30 tests: config validation, token signing/verification/expiry/tampering, password hashing, and an
  integration suite covering the whole auth flow against a real Postgres.

### Milestone 1 — containers, sync, the tree (backend)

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
- 23 more tests, including CRDT convergence under reordered updates and live sync over a real socket.

- Client: a flat container store (`containersById` + a parent → ordered-ids index) that reconciles
  `containerChanged` frames and re-syncs the open part of the tree on reconnect; the sidebar tree with
  lazy expansion, chevron-expands / row-opens, context menu driven by `creatableIn`, inline rename,
  and drag-and-drop moves gated by the shared `wouldCreateCycle` check.
- 3 more end-to-end tests: expansion really is lazy, create/rename/delete through the context menu,
  and a change made in one browser appearing live in another.

**Not yet done in M1:** the sharing dialog (the ACL API exists and is tested, the UI does not), the
`presence` channel has no consumer yet since nothing renders cursors, and the tree CRDT document (see
the deviation below).

## Deviations from the spec

| What                                                     | Why                                                                                                                                                       |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vite 8, not Vite 7 (`Note.md` §2.2)                      | vitest 4 pulls Vite 8; two copies in one tree break plugin types outright. Aligned everything on 8.                                                       |
| `otplib` v13's functional API, wrapped in `auth/totp.ts` | v13 dropped the `authenticator` singleton the spec's shape implied.                                                                                       |
| No Google Font                                           | The shadcn-vue CLI adds an `@import` from fonts.googleapis.com. That is exactly the kind of external origin D4's CSP exists to forbid, so it was removed. |

## Not started, in the order PLAN.md wants them

M1 containers/sync/tree · M2 plugin system · M3 document editor · M4 files/search/export ·
M5 shell completeness · M6 agent · M7 diagrams · M8 integrations · M9 deployment/desktop.

## Things the next session should know

- `.env` exists locally with `SEED_ADMIN_PASSWORD` set; it is gitignored. The seeded account is
  `admin@note.local`.
- The integration test writes to whatever `DATABASE_URL` points at, namespacing rows by a
  `test-<timestamp>` email prefix and deleting them afterwards. It is safe against the dev database.
- `vitest.config.ts` sets `fileParallelism: false` on purpose — the suites share one database.
- The two ADRs `PLAN.md` asks for (document editor core; Tauri vs Electron) are **not** written yet.
  The editor one blocks M3 and should be done before M1 finishes.
- Nothing enforces ACLs yet because there is nothing to enforce them on. `requirePermission` must land
  with the container model in M1, as the single guard — not as scattered checks.
