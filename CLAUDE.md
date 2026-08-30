# CLAUDE.md — working agreement for the Note repo

This file is loaded automatically. Read it before doing anything else in this repo.

Specification: [`../Note.md`](../Note.md). Build order: [`../PLAN.md`](../PLAN.md).
Architecture decision records: [`docs/adr/`](docs/adr/).

---

## 0. Mode of work

**This project is vibe-coded.** The user does not review every diff and is frequently away from the
keyboard. That means:

- **You own the git history.** Commit yourself, without being asked, whenever a coherent unit of work is
  done — do not wait for permission and do not leave the tree dirty at the end of a session.
- **Keep working.** When a task finishes and the user is absent, continue with the next item in `PLAN.md`
  rather than stopping to ask. Only stop for genuinely blocking, irreversible, or scope-changing decisions.
- **Do not ask questions you can answer.** `Note.md` §1 (decisions D1–D16) settles the architecture.
  If something is unspecified and non-blocking, pick the obvious option, implement it, and record it —
  in `Note.md` if it is a spec-level decision, in an ADR if it is architectural, in the commit message otherwise.
- **Leave the repo runnable.** Never commit a state where `npm run typecheck` or `npm run lint:check` fails.
- **Report honestly.** If something is stubbed, broken, or skipped, say so in the summary and in `PLAN.md`.

## 1. Git conventions

- Branch: work on `main` directly. This is a solo, pre-release project; branching adds nothing.
- Commit format: `<area>: <imperative summary>` where area is a package or concern —
  `server:`, `client:`, `protocol:`, `infra:`, `docs:`, `chore:`. Keep the subject under 72 chars.
  Body: why, not what, when it is not obvious.
- Commit granularity: one milestone task per commit where possible. Scaffolding may be one large commit.
- Every commit ends with the `Co-Authored-By` trailer for the model that wrote it.
- Never `git push` unless the user asked — there is no remote configured yet.
- `package-lock.json` **is** committed (unlike mdeo-cloud), because the docker images build from it.

## 2. Repo layout

```
packages/protocol       shared wire types (REST DTOs, WS envelopes) — zero runtime deps beyond zod
packages/container-model pure container/tree logic shared by both sides — no I/O, no framework
packages/server         Fastify API, Drizzle/Postgres, CRDT service, WS gateway
packages/client         Vue 3 shell (Vite, Tailwind 4, reka-ui)
packages/plugins/*      first-party plugins, each independently buildable and servable
infra/                  docker compose, Dockerfiles, OpenTofu
docs/adr/               architecture decision records, numbered, never rewritten (superseded instead)
scripts/                repo-level dev tooling
```

New shared code goes in a package the moment it is needed twice. See `PLAN.md` ground rule 3.

## 3. Code conventions (inherited from mdeo-cloud)

- Prettier: 4 spaces, 120 columns, no trailing comma, double quotes. 2 spaces in md/yaml/json.
- ESLint: `no-console` is an **error** outside the CLI — use the pino logger on the server and the
  client's logger util in the browser.
- `import type` is enforced (`consistent-type-imports`).
- TypeScript: `strict`, `NodeNext` modules, project references. Every package builds with `tsc -b`.
- Server files use `.js` extensions in relative imports (NodeNext ESM). The client uses the `@/` alias.
- Vue: `<script setup lang="ts">`, composition API only. Components in `PascalCase.vue`.
- **Always the reka-ui `ScrollArea`**, never a native scrolling div. `@/components/ui/scroll-area` in
  the shell, `@note/ui/scroll-area` in a plugin — the shadow root is not an exception, and five plugins
  once restated the scrollbar in CSS on the belief that it was. The utilities the component needs are
  compiled into the sheet the shell adopts into every root. What genuinely cannot be the component is a
  `<textarea>`, pdf.js and a CodeMirror **composer** — a box sized by a drag, with the conversation
  above it as the only other scroller; those fall back to the bar in `@note/ui/base.css`. A document's
  editor is not among them: it is mounted with `note-outer-scroll` and scrolls in a `ScrollArea` like
  everything else, keeping its virtualisation, its caret-follow and `reveal`.
- **Reach for `@note/ui` before hand-rolling a popup.** `Popover`, `DropdownMenu`, `Dialog` and the
  rest work inside a plugin's shadow root: `ContainerHost` wraps every plugin in reka's
  `ConfigProvider` with `teleportTo` pointed at the mount element (ADR 0026), so a portalled menu
  lands inside the root and the adopted sheet reaches it. Eight panels across two plugins once
  rebuilt collision-aware placement, click-outside and an Escape stack by hand on the belief that
  they could not. For a popup anchored to a _place_ rather than an element — a menu at the pointer —
  pass `anchorAt(rect)` from `@note/ui/lib/anchor` to `PopoverAnchor`'s `reference`.
- **Where a rule lives is decided by who can match it.** A rule only one template can match goes in
  that component's `<style scoped>`; a rule two components share, or one reaching DOM we did not
  render, goes in the plugin's `style.css`. `v-html` output and third-party trees (vue-flow, pdf.js,
  rendered wikitext) get no scope id, so they are permanently the stylesheet's. Scoped blocks do
  reach a plugin's shadow root — plugins build with `cssCodeSplit: false`, so an SFC's CSS is in the
  one sheet the shell adopts — and a parent's scope id lands on a child component's root element,
  which is how a grid can place a component it does not style.
- **Never hand-write, generate or copy shadcn-vue components.** Install them with the official CLI:
  `npx shadcn-vue@latest add <name>` (run from `packages/client`). Re-add with `--overwrite` to update.
  `src/components/ui/**` is CLI-owned output — excluded from prettier and eslint, never hand-edited.
  If a primitive needs project-specific behaviour, wrap it in a component of ours outside `ui/`.

## 4. Non-negotiables from the spec

These are the ones that are easy to violate by accident:

1. **The platform is the only writer to Postgres and object storage.** Plugins call the API with a scoped
   service token. No plugin ever gets DB or S3 credentials.
2. **ACL enforcement lives in exactly one guard** (`requirePermission`). Every read, write, WS subscribe,
   search hit and presigned URL goes through it.
3. **No conflict-resolution UI, ever.** CRDT semantics decide. Mirrors of external systems are one-way
   last-write-wins, silently.
4. **Plugin code is same-origin and sandboxed by CSP** (`connect-src 'self'`) and mounted into a shadow
   root with adopted stylesheets. Plugins never talk to an external origin from the browser; all external
   traffic is server-side.
5. **The agent may draft mail and chat messages but must never send them**, and has no web search.
   Since ADR 0035 the rule is stated as **pull, never push**: it may fetch more of a system the user
   already connected (a wiki page, another page of a room's history) and may never put anything into
   one — no send, no react, no upstream edit, no invitation, not even marking a mail read. Every
   operation carries a risk class and the chat carries a mode; `docs/agent/operations.md` is the list,
   per container type, and is the file to update when a plugin gains an action. The operations live in
   `packages/server/src/agent/operations/` (there is no `tools.ts` any more) and a manifest that ships
   an unclassified capability or action fails `packages/server/test/manifests.test.ts`.
6. Every container type implements the full contract in `Note.md` §5 — including `toText()` — before it
   counts as done. Since ADR 0036 that means **server-side**: `GET /api/containers/:id/text` is the one
   door every reader goes through, and a type whose layout the platform does not own answers it from
   its plugin's service over `container.toText`. A browser-only `toText` is not a text projection.

## 5. Commands

```
npm install                  # workspaces
docker compose -f infra/docker-compose.yaml up -d    # postgres, redis, rustfs, litellm
npm run db:migrate           # apply Drizzle migrations
npm run seed:admin           # create the first admin account (interactive/env-driven)
npm run dev                  # server + client together
npm run typecheck            # tsc -b + vue-tsc
npm run lint:check           # eslint
npm test                     # vitest
npm run test:e2e             # playwright, against the real server + Vite
npm run test:desktop         # playwright, the Electron app against a running server
npm run desktop:package -- --linux   # build an installer for this machine
npm run desktop:build        # the Windows installer, in Docker (Wine); artefacts in dist/desktop
npm run desktop:publish      # upload dist/desktop to an instance (--endpoint, NOTE_TOKEN)
npm run deps:audit           # nothing in the lockfile is younger than the cooldown
npm run check                # everything above except test:desktop; the stand-in for CI
```

Environment: copy `.env.example` to `.env`. The server refuses to start with a missing or default
`AUTH_SECRET` outside development.

**Nothing enters the tree until it has been on the registry for two days.** `min-release-age=2` in
`.npmrc` is the enforcement — npm resolves as though today were two days ago, so a version published
since is not a candidate and cannot be installed by accident — and `npm run deps:audit`, which is
part of `check`, is the verification, because the field constrains resolution and not the lockfile.
Do not add `before` beside it: npm's rule is that an explicit date beats the relative window within
one source, which turns a rolling two days into a fixed one nobody is moving.

**It needs npm ≥ 11.10.0**, which is why `engines` names one. Older npm — including the 11.6.2 that
Node 24.11.1 bundles — prints `Unknown project config` and installs whatever was published minutes
ago, so the tree can be spotless while the control has never once been in force. `deps:audit` checks
the npm that is running it and fails on this, because it is the failure that is invisible otherwise.
`scripts/dependency-cooldown.mjs` has the reasoning.

**Desktop releases go through the instance** (ADR 0101). Build with `desktop:build` (Windows, in
Docker) or `desktop:package -- --linux`, then `desktop:publish --endpoint <url>` with `NOTE_TOKEN`
set to a personal access token carrying `releases:write` (ADR 0100) — Settings → Access tokens mints
one, and only an administrator may hold that scope. The app then updates itself from whichever
instance it is pointed at, and Settings → Desktop app lists the installers for every platform.

Raising `nativeContract` is three files in one commit: `packages/client/native-contract.ts`,
`packages/desktop/src/shell-source.ts` and `packages/desktop/preload.cjs`. The comment at the top of
the first one is the rule.

`npm run test:desktop` is **not** in `check` — it attaches to a server that is already running
(`NOTE_URL`, which `npm run dev` provides) rather than starting one, so it cannot follow `test:e2e`,
which owns and tears down its own stack. Run it by hand after anything that touches
`packages/desktop`, the preload, or `window.note` in the client. It rotted for eleven days once
because nobody did.

## 6. When you finish a chunk of work

**There is no CI.** This repository is private and hosted CI would cost real money for no benefit, so
`npm run check` is the gate instead — build, lint, format, unit tests, end-to-end tests. Run it before
every commit. Do not add a `.github/workflows` directory.

1. `npm run lint` (autofix), then `npm run format`, then `npm run check`.
2. Commit.
3. Update `PLAN.md` — tick off what is done, note deviations.
4. Update `Note.md` if a decision changed.
5. Write down anything the next session must know in `docs/STATUS.md`.
