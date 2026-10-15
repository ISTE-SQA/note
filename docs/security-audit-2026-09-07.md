# Security audit — 2026-09-07

A whole-repo review of Note at commit `10d185b8`, covering the server (auth, authorization, data
access, plugins, agent, workflows), the browser client and plugin front-ends, the Electron desktop
app, the deployment (docker compose, OpenTofu, the live `note-prod` k3d cluster) and the dependency
tree. Every finding below was traced through the code path named; nothing rests on a comment alone.
Nothing was modified.

**Headline.** No critical finding. One high: any JavaScript running in the desktop renderer can
repoint the app at an attacker's instance and, because desktop updates are neither code-signed nor
independently verified, obtain silent native code execution. Fourteen mediums, most of them
authority-boundary gaps between the intended model (ADRs 0010, 0112, 0116, 0117, 0123) and one code
path that does not enforce it. The foundations — password hashing, token handling, cookies, CORS,
the ACL core, sharing, WebSocket authorization, blob handling, secrets sealing, CSP, the Electron
web preferences and the loopback origin — are sound.

## What was fixed, the same day

Nine of these were taken the day the audit landed. Each is marked below where it appears, and the
reasoning lives in the code rather than here.

| Fixed                                                                     | Left open, and why                                                       |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| H1 (the confirmation and the plaintext refusal; **not** the code signing) | M9, M10, M11, M13 and every Low, which are decisions rather than defects |
| M2, M3, M4, M5, M6                                                        | M8's network separation and Postgres TLS, excluded on purpose            |
| M8's missing Redis password                                               | M12's Chromium sandbox, which does not work on this box                  |
| M12's pod hardening                                                       | M14's `lodash-es` and `nanoid`, which have no fixed release              |
| M14's Electron and nodemailer upgrades                                    |                                                                          |

Two of those need saying plainly.

**H1 is half fixed.** The desktop app now asks, in a window the page cannot draw, before it moves to
another server, and refuses plaintext to anything but loopback. The builds are still unsigned, so a
compromised or hostile _instance_ can still ship a binary to every desktop that trusts it. That half
was deferred deliberately; the audit's judgement of it stands.

**M12's sandbox does not close.** Every pod now runs non-root, read-only, with all capabilities
dropped and a `RuntimeDefault` seccomp profile. Chromium's own sandbox was tested rather than
assumed and cannot be turned on here: with the securityContext above it dies with `No usable
sandbox!`, and it dies the same way with seccomp unconfined, because this host sets
`kernel.apparmor_restrict_unprivileged_userns=1`. A second thing turned up while testing it, and it
outlives this box: Playwright passes `--no-sandbox` itself unless `chromiumSandbox: true` is given,
which the render service never gives, so `RENDER_NO_SANDBOX=false` would not have enabled the sandbox
even where the kernel allowed it.

**The Electron upgrade is not runtime-verified.** It typechecks against the app's whole use of the
API and takes the advisory count from five high to two, but no Electron builds a window on this
machine — 44 and the 38 it replaced both segfault under headless Ozone, and the desktop suite was
already red for that reason before any of this. Smoke-test the app on a real desktop before
publishing an installer from it.

## High

### H1. A compromised renderer can switch the desktop app to an attacker's server and get silent code execution

**Fixed 2026-09-07, apart from the code signing.** A native confirmation before a server change, and plaintext refused to anything but loopback.

- `packages/desktop/preload.cjs:34` exposes `configure(url)` on `window.note` to the whole page,
  including every plugin bundle (plugins are same-origin JS by design, ADR 0004).
- `packages/desktop/src/main.ts:586-649`: the `note:configure` handler accepts any `http(s)://` URL,
  probes `/api/health`, then calls `setServerUrl` and loads the new shell. There is no native
  confirmation dialog and no sender check.
- `packages/desktop/src/updater.ts:179-195, 267-280`: the update feed is derived from the configured
  server; `autoDownload` and `autoInstallOnAppQuit` are on.
- `packages/desktop/electron-builder.yml` has no `publisherName` or signing config, so
  `electron-updater` skips the code-signature check (`NsisUpdater.js:85-99`). Linux AppImages have no
  signature check at all; the only integrity check is the sha512 in the channel file the same server
  serves.

Scenario: an XSS, or any plugin, calls `window.note.configure("https://attacker.example")`. The
attacker runs a Note-shaped server; the health probe passes; the attacker's shell loads with the full
`window.note` bridge; within 45 s the updater fetches the attacker's `latest.yml` and installs the
attacker's binary on quit. The refresh cookie is correctly dropped on server change, so this is not
credential theft. It is workstation compromise plus persistence. The same gap means a compromised
instance, its database, its object store, or a MITM on an `http://` instance can ship a binary to every
desktop (this half is ADR 0101/0104's accepted model; the missing signer pin is not).

Fix: a native `dialog.showMessageBox` in the main process before changing a configured server; refuse
`http:` outside loopback; code-sign Windows builds and set `publisherName`; longer term sign channel
files with an offline key the app pins.

## Medium

### M1. Projection tickets are guessable and not bound to the plugin they were issued to

`packages/server/src/containers/text.ts:486-487` mints `pt_<counter>_<first 8 hex of container id>`.
`projectForService` (`text.ts:250-268`) looks the ticket up, checks the **walk's user's** `view`
permission on **any** container id, and only logs `pluginId`. Route: `containers/routes.ts:216-219`.
Any plugin service with any token can poll `GET /api/containers/<target>/text?ticket=pt_<n>_<prefix>`
during another plugin's projection and read text of containers outside its declared types, with the
reader's authority (an index walk carries the owner's). Fix: `randomBytes(16)` tickets, store the
issuing `pluginId`, refuse a redeem from another service.

### M2. Plugin services fetch payload-named attachments with their type-wide authority (confused deputy)

**Fixed 2026-09-07.** An attachment is read only when the sender owns it or it sits inside the container being sent from.

`packages/plugins/mail/service/main.ts:156-185` (`readAttachments`) and `:512-544` (`send`);
`packages/plugins/rocketchat/service/main.ts:383-430`. The RPC route ACL-checks only
`body.containerId` (`plugins/routes.ts:285-289`). The service resolves the account from the envelope
(correct) but then reads every `attachmentIds[]` entry with its own token, which
`acl.resolveService` (`acl.ts:252-268`) answers `edit` for any container of a declared type, any
owner. User A mails B's attachment to themselves by naming its id. Needs the id; STATUS.md notes
ancestor ids leak. The same class was already fixed in `loadImages`. Fix: accept an attachment only if
its parent chain reaches `envelope.containerId`.

### M3. Disabling an account or changing its password leaves personal access tokens alive

**Fixed 2026-09-07.** `verify()` refuses a disabled account, and a password change revokes the account's tokens.

`packages/server/src/tokens/service.ts:170-194` re-reads `role` per request but never `disabledAt`;
`auth/service.ts:490-497` (`logoutAll`), `:255-259`, `:400-404` touch sessions only. A stolen
`releases:write` token keeps publishing desktop releases for up to 365 days after the account is
disabled. Fix: check `disabledAt` in `verify()`; revoke PATs in `logoutAll`/`changePassword`.

### M4. Passkey registration needs no password re-authentication

**Fixed 2026-09-07.** The registration challenge costs the password, the way TOTP enrolment does.

`auth/routes.ts:481-514` (`requireUser` only), `passkeys.ts:125-183`. TOTP enrolment re-asks the
password for exactly this reason (`service.ts:270-279`); a passkey is stronger (login skips TOTP) and
survives a password change. Anyone holding a live access token plants a durable, TOTP-bypassing
credential in two requests. Fix: `requirePassword` on registration; list passkeys in the sign-out-others
flow.

### M5. Mail HTML links reach `shell.openExternal` with any URL scheme

**Fixed 2026-09-07.** A scheme allowlist in the sanitiser, and another in the window that opens what is clicked.

`packages/plugins/mail/src/lib/html.ts:92-97` strips only `javascript:`; `MailHtmlView.vue:404`
allows popups; `packages/desktop/src/window.ts:124-133` hands any URL to `openExternal`. A mail with
`file://`, `ms-msdt:`, `search-ms:` or a custom scheme is one click from the OS handler in the desktop
app. Document and chat links are safe (`editor-model/src/urls.ts:19-36` allowlists). Fix: allow only
`http(s):`/`mailto:` in both `window.ts` handlers and in the mail sanitiser.

### M6. A compromised renderer can redirect the stored VPN password to an arbitrary gateway

**Fixed 2026-09-07.** A gateway change forgets the stored password unless a new one comes with it.

**Moot since 2026-10-15:** the built-in VPN was removed (ADR 0048); there is no stored password or gateway any more.

`preload.cjs:75` (`vpn(settings)`), `main.ts:551-568` (`saveVpn` accepts `gateway`, keeps the stored
password), `vpn/tunnel.ts:341-352`. The page never sees the password but chooses where it is sent;
the attacker's gateway only needs a valid TLS certificate. Fix: drop the stored password when the
gateway changes, or confirm natively.

### M7. Outbound host allowlists default open; the mail service has none

`plugin-sdk-server/src/outbound.ts:404-423` returns early on an empty list; mediawiki
(`mediawiki.ts:203,257`) and rocketchat (`rocketchat.ts:24,171`) default `*_ALLOWED_HOSTS` to `""`;
`mail/service/imap.ts:203-213, 548-555` connect to whatever the config names with no allowlist at
all. Any approved user can point an account at an internal address (port probing via error text,
SMTP through an internal relay, MediaWiki mirroring internal HTTP content into readable containers).
Fix: mandatory allowlist outside development; add `MAIL_ALLOWED_HOSTS`.

### M8. Flat in-cluster network, unauthenticated Redis, plaintext Postgres, automounted SA tokens

**Partly fixed 2026-09-07.** Redis has a password. The network separation and Postgres TLS were excluded on purpose.

Live `note-prod`: no NetworkPolicy; `infra/tofu/data-services.tf:140` Redis without `--requirepass`;
`db/index.ts:22-28` no `ssl`; every pod runs as SA `default` with the token mounted;
`env.tf:46` trusts the whole pod CIDR as proxy. The eight plugin-service pods are the least-trusted
workloads (they dial arbitrary IMAP/HTTP servers). One compromised service can enqueue BullMQ jobs,
publish bus events and spoof client IPs. Fix: default-deny NetworkPolicy with explicit allows;
Redis password from a Secret; `sslmode=require`; `automount_service_account_token = false`.

### M9. An `edit` grantee can purge the owner's content, bypassing the trash

`containers/trash.ts:137-146` (`purge` at `edit`), `:156-174` (`empty` purges every row the caller
deleted, anywhere). ADR 0123 chose `edit` deliberately, but purge is the one write that removes the
safety net that made delete-at-`edit` (ADR 0117) acceptable. Fix: ownership for `purge`; `empty`
skips rows the caller does not own.

### M10. Workflow run outputs are readable at `view`; triggered runs act as the owner

`workflows/routes.ts:76-139` gates `GET /runs` on `view` and returns every node's `outputs`;
`runner.ts:565-586` puts the full projected text of whatever the owner's run read into them. The
owner-authority half (`subscriptions.ts:96`) is known and accepted (ADR 0117, STATUS.md); the read
side is not named there. Fix: gate `/runs` on `edit` or the run's `userId`, or redact outputs.

### M11. Orphaned in-cluster registry on the host, and a tofu config that cannot plan

Live: `service/note-registry NodePort 30500` bound `0.0.0.0` via the k3d LB, no longer declared
(`registry.tf` is now a pull Secret only) but still in `terraform.tfstate`; `terraform.tfvars` carries
stale keys and lacks `gitlab_*`/`image_tag`. Auth is still enforced on `/v2/`. Fix: delete the
deployment, service and htpasswd Secret; `tofu state rm`; bring tfvars up to the example.

### M12. No pod `securityContext`; the render service runs Chromium with `--no-sandbox`

**Partly fixed 2026-09-07.** Every pod is hardened; the Chromium sandbox cannot be turned on here, and the reason is above.

`workloads.tf`, `plugin-services.tf`, `jobs.tf`, `backup.tf` set no `security_context`;
`workloads.tf:366` `RENDER_NO_SANDBOX=true` → `render-service/src/renderer.ts:158`. That Chromium
renders user-authored documents while holding `RENDER_SERVICE_TOKEN`. Images do set `USER`; nothing is
privileged or hostPath. Fix: `runAsNonRoot`, read-only root, drop all caps, `RuntimeDefault` seccomp
everywhere; keep Chromium's sandbox (needs `unshare`, not privileges).

### M13. LLM API key and every prompt travel over plaintext HTTP by default

`infra/tofu/variables.tf:409` defaults `llm_base_url` to `http://dgx...:4000`; `.env.example` too.
Fix: TLS on the gateway or an empty default.

### M14. Dependency advisories

**Partly fixed 2026-09-07.** Electron 44.2.0 and nodemailer 10; `lodash-es` and `nanoid` have no fixed release to take.

| Package           | Installed                               | Status                                                                                                                                                                                                                                     |
| ----------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| electron          | 38.8.6                                  | ~20 advisories below 40.10.2, including context-isolation bypass and spoofable code-sign check. Flagged dev by npm but it is the shipped runtime. Fix line is 44.x.                                                                        |
| nodemailer        | 7.0.13 (mail plugin)                    | Six advisories. `imap.ts:36-58` checks each against this file's use and none apply as written (raw is a self-composed Buffer, no `List-*`, no OAuth2). The safety rests on that comment; `nodemailer@10` became installable on 2026-09-06. |
| lodash-es, nanoid | via `@excalidraw/mermaid-to-excalidraw` | Prototype pollution; bundled into the excalidraw browser plugin.                                                                                                                                                                           |
| extract-zip       | 2.0.1                                   | Build-time only, via electron.                                                                                                                                                                                                             |

## Low

- **L1. An `edit` grantee's delete destroys the owner's credentials.** `containers/service.ts:807-862`
  (`remove` → `forgetSecrets`). ADR 0117 lets a grantee delete a shared account; ADR 0123 destroys
  secrets at trash time. Restore brings the account back needing re-authentication.
- **L2. Peer tree-document deletes bypass the `derived` refusal, `deleted_by` and secret destruction.**
  `containers/tree.ts:296-312` (`reconcile` → `markSubtree`).
- **L3. Search snippets are indexed at the owner's authority.** `text.ts:208-212`; a `view` grantee's
  snippet may include text of a container the owner can read and they cannot. Only plugin
  compositions; unverified that any installed plugin composes.
- **L4. TOTP codes replay within the tolerance window.** `auth/totp.ts:20-28`; no last-used step is
  stored (RFC 6238 §5.2).
- **L5. The global rate limiter is sidestepped by varying the Authorization header.**
  `http/app.ts:305-315` keys on `ip:sha256(header)`, so a fresh bogus bearer per request is a fresh
  bucket. Affects only unauthenticated paths (401 floods, `logout` cookie lookups). Store is in-memory
  per process.
- **L6. The login limiter's per-account half never fires.** `auth/routes.ts:80-83`: runs at `onRequest`
  before body parsing, so the key is always `ip:`. Stricter than intended for a shared NAT.
- **L7. The dev `RENDER_SERVICE_TOKEN` is not refused outside development.** `config.ts:122`;
  `AUTH_SECRET` has the guard, this does not. Tofu generates a random one, so k8s is unaffected.
- **L8. TOTP secrets stored in plaintext** while a `SecretBox` exists. `db/schema.ts:68-69`,
  `service.ts:276`.
- **L9. Literature identifier lookups follow redirects without re-checking.**
  `literature/service/sources.ts:336-345` uses `redirect: "follow"`; a DOI target is
  registrant-controlled. `fromUrl`/`downloadPdf` use `followSafely` correctly.
- **L10. Plugin RPC route is an existence and type oracle.** `plugins/routes.ts:267-269` answers 404/403
  before `acl.require`. Already noted in STATUS.md.
- **L11. Idempotency memo answered before authorization, not bound to plugin/container/action.**
  `plugins/idempotency.ts:123-139`, `routes.ts:260-266`. Same user only; survives a revoked grant for
  7 days.
- **L12. `serveRpc` dispatches on a plain object.** `plugin-sdk-server/src/rpc.ts:105`: `constructor`,
  `toString`, `__proto__` pass the action regex and reach the handler lookup.
- **L13. Launch secret sent to any 127.0.0.1 port; `will-navigate` allows any local port.**
  `desktop/src/window.ts:112-117, 128-133`.
- **L14. DevTools enabled in production desktop builds.** `window.ts:104, 199-205`.
- **L15. Shell source maps shipped and served.** `client/vite.config.ts:96`; `nginx-client.conf:31`.
- **L16. No HSTS or Permissions-Policy on the shell.** `nginx-client.conf:13-15`; helmet covers `/api`
  only.
- **L17. Local tofu state holds every secret in plaintext, mode 0644.** `infra/tofu/terraform.tfstate`.
  Correctly gitignored and never committed (verified against history).
- **L18. Unpinned images at trust boundaries; provider lock not committed.** `rustfs/rustfs:latest`
  (`variables.tf:333`), `redis:8-alpine`, base images by tag; `.terraform.lock.hcl` ignored.
- **L19. CI runs no tests or dependency audit; cleanup token over-scoped.** `.gitlab-ci.yml`.
- **L20. Plugin service tokens never expire by default.** `config.ts:304`; the broadest credential in
  the system, type-wide across all users (ADR 0010 by design).
- **L21. A plaintext API key sits in the workspace root.** `/home/devbox/workspace/key` (outside the
  repo, 25 bytes, `sk-` prefixed). Not tracked by git.

## Info: accepted by design, recorded so they stay decisions

- Plugin bundles are same-origin JS and can act as the user (CLAUDE.md §4.4, ADR 0004, ADR 0035).
  The desktop bridge is therefore reachable by every plugin, which is what makes H1 and M6 reachable.
- Desktop clients trust the instance for native code (ADR 0101/0104).
- Undeclared RPC actions cost `edit` and run with the owner's upstream credential: an `edit` grantee on
  a shared mail account sends mail as the owner (`mail/manifest.ts:323-351`, ADR 0117).
- Admin plugin `settings` go to every signed-in user (`registry.ts:131-157`); no schema field can be
  marked secret. Only `probe` declares a schema today.
- Agent prompt injection is design-bounded (no outbound tool, `ask` default, ACL per operation), but
  `remember` runs unasked in `auto` mode and is prepended to every future system prompt.
- External trigger delivery trusts the service's `userId` within the plugin boundary.
- `changes` returns hard-deleted ids to everyone (ADR 0125); `sharing` at `view` lists grantees'
  emails on unreadable ancestors (ADR 0116); `sort=title` orders by an unreadable target's title.
- Release `fileName` is unconstrained (admin-only, S3 keys are flat, Node rejects CRLF).
- Password is checked before the disabled flag (`service.ts:96-104`), an oracle for "still correct".
- No scheduler calls `pruneSessions` or the PAT `sweep`.

## Checked and sound

Argon2id with timing-equalised unknown users; 32-byte refresh tokens hashed at rest, rotated, family
revocation on reuse; HS256 access tokens with pinned issuer/audience and a 15-minute TTL; `AUTH_SECRET`
refused when short or the dev default outside development. Cookies `HttpOnly`, `SameSite=Strict`,
`Secure` from the origin scheme, path-scoped; CORS pinned to `PUBLIC_ORIGIN`; helmet on; `trustProxy`
is an address allowlist. Passkeys check origin and rpId, single-use challenges, counter tracking.
Invites hashed, single-use, admin-only. Admin routes uniformly behind `requireAdmin`.

ACL core parameterised throughout, 404 for unreadable, ownership wins; sharing is owner-only, levels
narrowed in schema and service, cross-owner moves refused both ways; create/update/move schemas are
strict allowlists. WebSocket authenticates in-band, re-checks `edit` on every update frame, revalidates
subtrees on ACL change, filters change frames per reader. CRDT write paths all check first. Blobs:
digest-keyed (no traversal), streamed verification, ACL on the named container, allowlisted inline
types, `nosniff`, `CSP: sandbox`. Search filters hits per reader; the three `sql.raw` uses are
constants. Secrets sealed with AAD, stripped from config on write, readable only by the owning plugin's
service. Plugin RPC uses the manifest's permission and lets the body only tighten it. No `eval`, no
`vm`, `execFile` with argv for OCR only. Agent acts as the user everywhere; approvals keyed and expiring.

Client: no `v-html` anywhere; markdown is AST-rendered with a `https?|mailto|tel|blob` allowlist and
`noopener noreferrer`; mail HTML is sandboxed without `allow-scripts`, remote images blocked, in-frame
CSP `default-src 'none'`; shell CSP has no `unsafe-inline` for scripts, `frame-ancestors 'none'`. Electron:
`contextIsolation`, `sandbox`, no `nodeIntegration`, no `webviewTag`; preload exposes IPC invokers only;
refresh cookie stripped from responses and stored via `safeStorage`; loopback origin bound to 127.0.0.1
with a per-launch secret on every request; tunnel takes credentials on stdin, TLS ≥1.2, destination
allowlist; offline shell cache keyed by server hash.

Infra: no secrets in git or its history; object-store and Postgres credentials generated; plugin
tokens mounted one per Deployment with a Role scoped to one Secret; images pulled by digest where
`pin_digests` applies; `/api/internal` blackholed at the gateway; lockfile v3 with integrity on every
entry, no git deps, no install scripts, two-day release cooldown enforced.

## Suggested order of work

1. H1: native confirmation on server change, refuse `http:`, code-sign and set `publisherName`.
2. M1, M2, M3, M4: four small server changes that close real authority gaps.
3. M5 and M6: two `window.ts`/`main.ts` guards.
4. M7 and M8: mandatory outbound allowlists; NetworkPolicy, Redis auth, Postgres TLS.
5. M14: Electron and nodemailer upgrades, now that the cooldown allows.
6. M9 to M13 and the Lows as ADR-sized decisions.
