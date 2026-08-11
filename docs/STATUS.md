# Status

What actually exists, as opposed to what is planned. Update this at the end of every session.

**Current milestone:** M0 complete. M1 (containers, sync, the tree) not started.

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
