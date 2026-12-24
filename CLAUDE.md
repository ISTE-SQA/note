# CLAUDE.md — working agreement for the Note repo

This file is loaded automatically. Read it before doing anything else in this repo.

Architecture decision records: [`docs/adr/`](docs/adr/). They are where the design lives. The original
specification (`Note.md`) and build plan (`PLAN.md`) were retired once everything in them was built and
are gone. Older ADRs and `docs/STATUS.md` still cite them (`§7.7`, `D9`, `PLAN.md`), as history.

---

## 0. Mode of work

**This project is vibe-coded.** The user does not review every diff and is frequently away from the
keyboard. That means:

- **You own the git history.** Commit yourself, without being asked, whenever a coherent unit of work is
  done — do not wait for permission and do not leave the tree dirty at the end of a session.
- **Keep working.** When a task finishes and the user is absent, continue with what `docs/STATUS.md` lists as not done
  rather than stopping to ask. Only stop for genuinely blocking, irreversible, or scope-changing decisions.
- **Do not ask questions you can answer.** The ADRs settle the architecture.
  If something is unspecified and non-blocking, pick the obvious option, implement it, and record it —
  in an ADR if it is architectural, in the commit message otherwise.
- **Leave the repo runnable.** Never commit a state where `npm run typecheck` or `npm run lint:check` fails.
- **Report honestly.** If something is stubbed, broken, or skipped, say so in the summary and in `docs/STATUS.md`.

## 1. Git conventions

- Branch: work on `main` directly. This is a solo, pre-release project; branching adds nothing.
- Commit format: `<area>: <imperative summary>` where area is a package or concern —
  `server:`, `client:`, `protocol:`, `infra:`, `docs:`, `chore:`. Keep the subject under 72 chars.
  Body: why, not what, when it is not obvious.
- Commit granularity: one milestone task per commit where possible. Scaffolding may be one large commit.
- Every commit ends with the `Co-Authored-By` trailer for the model that wrote it.
- Never `git push` unless the user asked. The repository's home is `github.com/iste-sqa/note`, and
  pushing needs a token the session does not have, so a push is something the user sets up, not
  something a session can assume it has.
- `package-lock.json` **is** committed (unlike mdeo-cloud), because the docker images build from it.

## 2. Repo layout

```
packages/protocol       shared wire types (REST DTOs, WS envelopes) — zero runtime deps beyond zod
packages/container-model pure container/tree logic shared by both sides — no I/O, no framework
packages/server         Fastify API, Drizzle/Postgres, CRDT service, WS gateway
packages/client         Vue 3 shell (Vite, Tailwind 4, reka-ui)
packages/plugins/*      first-party plugins, each independently buildable and servable
infra/                  docker compose, Dockerfiles
charts/note/            the Helm chart that deploys a release (published with it, ADR 0129)
docs/adr/               architecture decision records, numbered, kept current (edited, with a History line)
scripts/                repo-level dev tooling
```

New shared code goes in a package the moment it is needed twice.

## 3. Code conventions (inherited from mdeo-cloud)

- Formatting: 4 spaces, 120 columns, no trailing comma, double quotes. 2 spaces in md/yaml.
  **`oxfmt` formats the code and `prettier` formats everything else** — see §5.
- Linting is `oxlint`: `no-console` is an **error** outside the CLI — use the pino logger on the
  server and the client's logger util in the browser. `// eslint-disable-next-line <rule>` still
  works; oxlint reads those comments.
- **A function is at most 50 lines**, blanks and comments not counted (`max-lines-per-function`, an
  error outside tests since 2026-11-22; it was 80 for an afternoon). Do not split for the number's
  sake: every extracted piece has a name a reader understands without its caller and a doc comment
  saying its contract; declarative bulk (an operation's schema, a route's options) becomes a named
  module constant. A route registrar is one `register…` per route group, called
  in order; a factory of closures shares an explicit state object with module-level steps. Every
  exported function, class and const-function has a doc comment saying its contract, not its signature.
- **A file is at most 600 lines**, blanks and comments not counted (`max-lines`, an error outside
  tests since 2026-11-22; oxlint counts a `.vue` file's `<script>` only). A file that outgrows it is
  split by responsibility into modules beside it — `mirror.ts` and `mirror/rooms.ts`, the original
  staying the entry point — never into `part1`/`helpers`. A class keeps its public members and hands
  concerns to collaborators or to module functions over an explicit state object. `db/schema.ts` is
  exempt (drizzle-kit reads one file); `emoji-data.ts` is generated.
- **No import cycles** (`import/no-cycle`). Type-only imports back into a parent module are fine — they
  are erased — but a value import that closes a loop is not: invert it (the client's embed mounter is
  handed to `state/plugins` by `main.ts`) or move the shared piece into a module both import.
- A module re-exports what moved out of it only when it is the public face many importers use
  (`@/lib/api`, `@/state/containers`, `@/state/layout`, `@/state/plugins`, desktop `core.ts`, a package
  entry) — tests mock those paths, and their side-effect listeners load through them. Otherwise
  importers name the module the symbol lives in.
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
  `ConfigProvider` with `teleportTo` pointed at the mount element (ADR 0004), so a portalled menu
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
- **A response schema is read in both directions.** `fastify-type-provider-zod` serialises a reply by
  **encoding** it through the route's response schema, so anything one-way in there is a 500 with no
  hint in the reply: zod throws `ZodEncodeError: Encountered unidirectional transform` and Fastify
  answers `internal`. A `.transform()` on a wire type is therefore a
  `z.codec(input, output, { decode, encode })` — tolerance and coercion live in `decode`, and `encode` is usually the identity. It took
  `GET /api/chats/:id` out for a day for every conversation whose nodes had a single step, while the
  service that assembles the transcript worked perfectly, so the route's own test is the only place
  it shows: a test that calls the service is testing the half that was never broken.
- **A growing value must never be the unit of a repeated write** (ADR 0110). A `LoroMap` key is a
  last-write-wins register: the op carries the **whole** value, because a plain value is opaque to Loro
  and it cannot know the new array shares its first twenty entries with the old one. The log is
  append-only and snapshots keep full history **on purpose** (ADR 0110 — truncating it would delete the
  ancestor an offline peer merges against), so a value of size `k·S` written once per round costs
  `Σ k·S` — quadratic — where one key per item costs `n·S`. Measured: a 24-round rail of 2 KB steps is
  602 KB as one array against 51 KB id-keyed, and a 20-second freehand stroke was 1198 KB against
  33 KB. It is worst where it is least visible, because the bytes go to **every open window on the
  path a person is waiting on**. Two knobs, and one of them always applies: **shrink the value** (key
  the map by id, or make the growing part a real Loro container that diffs), or **reduce the repeats**
  (write once when the gesture ends, not once per frame). A value that is written repeatedly and does
  not grow is fine — `workflow-document.ts` says so about its own nodes and is right.

  This is the invariant the storage model rests on, not a tuning knob. A document costs
  `2 × (bytes ever added) + ~18 bytes per op + (bytes ever replaced)`, and only the third term is
  unbounded — so **adding stays linear exactly as long as nothing that is semantically an addition is
  implemented as a rewrite**. Neither of the two faults that produced this rule looked like a rewrite
  at the call site: both read as "append a step" and "append a point".

- **Never hand-write, generate or copy shadcn-vue components.** Install them with the official CLI:
  `npx shadcn-vue@latest add <name>` (run from `packages/ui`, which is where `components.json` is).
  Re-add with `--overwrite` to update. `packages/ui/src/components/ui/**` is CLI-owned output —
  excluded from the formatter and the linter, never hand-edited.
  If a primitive needs project-specific behaviour, wrap it in a component of ours outside `ui/`.

## 4. Non-negotiables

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
   one — no send, no react, no upstream edit, no invitation, not even marking a mail read. The one
   exception is an app's form on RocketChat (ADR 0231): the assistant may run its command and press its
   controls, never the submit, after a person approves it in a chat; a workflow cannot. Every
   operation carries a risk class and the chat carries a mode; `docs/agent/operations.md` is the list,
   per container type, and is the file to update when a plugin gains an action. The operations live in
   `packages/server/src/agent/operations/` (there is no `tools.ts` any more) and a manifest that ships
   an unclassified capability or action fails `packages/server/test/manifests.test.ts`.
6. Every container type implements the full container contract — including `toText()` — before it
   counts as done. Since ADR 0036 that means **server-side**: `GET /api/containers/:id/text` is the one
   door every reader goes through, and a type whose layout the platform does not own answers it from
   its plugin's service over `container.toText`. A browser-only `toText` is not a text projection.

## 5. Commands

```
npm install                  # workspaces
docker compose -f infra/docker-compose.yaml up -d    # postgres, redis, rustfs, litellm
npm run db:migrate           # apply Drizzle migrations
npm run seed:admin           # create the first admin account (interactive/env-driven)
npm run seed:sharing         # a second person who shares with you, and vice versa (ADR 0112)
npm run demo                 # all of the above from a fresh clone, then plugins:sync and seed:demo
npm run seed:demo            # sample tables, workflows, drawings, calendar, library (README, "A minimal instance")
npm run dev                  # the whole stack; the client is built and served, not hot-reloaded
npm run dev -- --plugins=document,mail   # only those plugins rebuild; ~11 GB less (see below)
npm run dev -- --no-plugins  # no plugin rebuilds at all
npm run dev -- --dry-run     # say what would start, and start nothing
npm run typecheck            # tsc -b + vue-tsc
npm run lint:check           # oxlint — the whole repo in well under a second
npm run format:check         # oxfmt for the code, prettier for md/yaml/json/css
npm run dupes                # jscpd: duplicated code, literals ignored; the full report
npm run dupes:check          # fails on a clone not in .jscpd-baseline.json (part of `check`)
npm run unused               # knip: unused files, exports and dependencies, and unlisted ones (part of `check`)
npm test                     # vitest
npm run test:e2e             # playwright, against the real server and the built shell
npm run test:desktop         # playwright, the Electron app against a running server
npm run test:offline         # playwright, the local copy in a real browser (needs `npm run dev`)
npm run desktop:package -- --linux   # build an installer for this machine
npm run desktop:package -- --mac     # the macOS app, on a Mac only; zips in packages/desktop/out
npm run desktop:build        # the Windows installer, in Docker (Wine); artefacts in dist/desktop
npm run desktop:publish      # upload dist/desktop to an instance (--endpoint, NOTE_TOKEN)
npm run deps:audit           # nothing in the lockfile is younger than the cooldown
npm run check                # everything above except test:desktop; the stand-in for CI
```

Environment: copy `.env.example` to `.env`. The server refuses to start with a missing or default
`AUTH_SECRET` outside development.

### None of that runs on the Windows workstation — the gate is a container (2026-09-18)

`scripts/check-in-docker.sh` is how the gate runs — typecheck, lint, format, `dupes:check` and
`unused`, which is exactly `check.yml`'s static job — and `--test` adds the unit suites:

```
scripts/check-in-docker.sh           # typecheck, lint:check, format:check, in a container
scripts/check-in-docker.sh --test    # the above, then npm test
docker build -f infra/docker/Dockerfile.check --target check .    # the same thing, spelled out
```

**Do not run npm on the workstation this repository is worked on.** Its npm is **11.7.0** and
`engines` asks for 11.10.0, which has two consequences, both silent. `min-release-age` is not a
config that npm understands there — it prints `Unknown project config` and installs whatever was
published minutes ago — so the cooldown the `.npmrc` exists to enforce has never been in force in
that shell. And `npm install` **rewrites `package-lock.json`**, stripping the `libc` fields from the
optional platform packages, which is the file the sixteen images build from.

The desktop installer never needed it either: `npm run desktop:build` is a wrapper around one
`docker build -f infra/docker/Dockerfile.desktop --target artifacts`, and that command is the thing
to run.

What the container gate does **not** cover, and where those still live: `test:e2e`, `test:desktop`
and `test:offline` need a browser and a running stack, and `deps:audit` verifies a constraint on
_resolution_ that a `npm ci` from a committed lockfile never exercises. §6 is unchanged for them.

It did not cover `dupes:check` or `unused` either, until a commit that passed it failed CI on the
first of them (2026-12-18). A gate that is a subset of the real one is worse than no gate, because it
is trusted: both now run in the container, and the three lines it printed are five.

**`--test` cannot go green, and that is the container and not the tree** (2026-10-06). About thirty
`packages/server/test/*.integration.test.ts` files open a real Postgres — `createUser` is an
`insert into "user"` — and the check container runs no data services, so they fail
`ECONNREFUSED 127.0.0.1` every time. `npm test` is therefore a thing to run **against the compose
stack**, not in the gate; `scripts/check-in-docker.sh` with no flag is the gate, and the three lines
it prints are the three that mean anything. Read a `--test` run by **which** files failed rather than
by its exit code: anything outside the integration suites is real, and two such were found the day
this was written — a `calendar/test/ics.test.ts` case asserting `getHours()` on a zoned instant,
which passes only on a machine in Berlin, and `reservePort()` in `packages/desktop/test/harness/peers.ts`,
which binds port 0, **closes**, and returns the number, so one of 356 vitest workers can take it
before `FakeServer` binds (`EADDRINUSE`, still unfixed — the port has to survive an app relaunch, so
`listen(0)` at the use site is not the fix).

One thing this rests on: `.gitattributes` makes the working tree LF everywhere. Without it a Windows
checkout is CRLF on disk, `oxfmt --check` reports every file in the repository as unformatted, and
git shows a clean tree throughout — a gate failing for a reason nothing in the repository can see.

### The linter is oxlint and the formatter is oxfmt (2026-09-16)

ESLint took **two minutes sixteen seconds** over this repo and prettier another seventeen, so the two
gates that are supposed to be run before every commit cost two and a half minutes. `oxlint` does the
same 1,090 files in **0.04 s** and `oxfmt` in **1 s**. That is the whole of the reason; nothing about
the rules was unsatisfactory.

- Config is `.oxlintrc.json` and `.oxfmtrc.json`, both in ESLint/prettier's own shapes. The formatter
  was migrated with `oxfmt --migrate=prettier` and agrees with prettier on every file in the repo bar
  four, which it wraps as a leading-`|` union.
- **Prettier stays for md, yaml, json, css and html** — oxfmt is a JavaScript formatter, and
  `.oxfmtrc.json` has no per-glob overrides, so the 2-space markdown rule could not travel. That is
  the `prettier --write "**/*.{md,json,...}"` half of `npm run format`, and it costs about 5 s.
- `// eslint-disable-next-line <rule>` comments still work; oxlint reads them.
- **What was given up**: `no-restricted-syntax`, which oxlint has no equivalent for. It held the ban
  on `crypto.randomUUID`, `crypto.subtle` and `navigator.clipboard` in browser code. That ban is gone
  deliberately — this app is served over localhost or HTTPS and nothing else, so the three are
  ordinary APIs here (2026-09-16). eslint-plugin-vue's template rules are gone too; prettier never let
  them do anything anyway.
- Both tools are **pinned exactly**, not caretted. A formatter that changes its mind in a patch
  release rewrites the repo, and a linter that adds a `correctness` rule fails a commit nobody
  touched.

### Duplicated code is found by jscpd (2026-11-22)

`npm run dupes` runs jscpd 5 with `.jscpd.json`: TypeScript, JavaScript and Vue (scripts as TypeScript,
templates as HTML), tests, build output and the generated `emoji-data.ts` left out, at least 50 tokens,
**string and number literals treated as equal** — two copies that differ only in a message or a prefix
are one clone. `-- --reporters html` writes `.jscpd-report/` (ignored).

**`npm run dupes:check` is a gate, and a ratchet.** `.jscpd-baseline.json` fingerprints the 191 clones
left after the refactor of 2026-11-22 (1.2% of lines, from 361 and 2.2%) — nearly all of them judged
look-alikes: lists of different literals, barrel files, route-option blocks, template markup that
differs in its bindings. A clone not in it fails `check`. Fix it by sharing the code; if it really is a
look-alike, say why in the commit and run `npx jscpd --config .jscpd.json --baseline .jscpd-baseline.json
--update-baseline`. Removing a clone needs no update, but rerun it so the file shrinks with the code.

One blind spot, measured: `ignoreLiterals` does not reach the text of a **template literal**. The eight
plugin services' loggers differ only in `` `[calendar] ${message}` `` and are not reported, though the
same code written with `+` is. A clone hidden that way is still a clone.

### Unused code and undeclared dependencies are found by knip (2026-11-22)

`npm run unused` runs knip 6 with `knip.jsonc`, and `check` fails on anything it reports: a file
nothing reaches, an export nobody imports, a dependency no file uses, or an import of a package the
importing workspace does not declare. The last one matters because npm hoists everything into one
`node_modules`: an undeclared import works here and the dependency graph in the `package.json` files
stops being the architecture. Each workspace declares what its own files import — a bundled package
(the client, the plugin UIs) in `devDependencies` — and tooling the shared `scripts/` use is the
root's.

The config names what knip cannot find by itself: workers started by URL, the preload and Android
entry points, scripts run by hand, Vite `?worker&url` imports, pino's transport loaded by name. An
export kept on purpose under a second name carries `@alias` in its doc comment. An export used only by
tests counts as used — tests are knip entries.

TypeScript's `noUnusedLocals` and `noUnusedParameters` are on in every package, so an export that
loses its last importer and is dropped by `knip --fix` becomes a type error if nothing in its own file
uses it either: delete it then, with its comment.

### A schema change is folded into the baseline — until 1.0.0 is deployed

`packages/server/drizzle` is **one `.sql` file and one snapshot**, on purpose. A schema change is
generated, applied to the running instance with `npm run db:migrate` so the dev stack keeps working,
and then folded into `0000_init.sql` by hand; the dev ledger is rewritten and the result is proved by
migrating a throwaway database from the folded baseline and diffing `information_schema` against the
live one.

**The premise is that only the development instance on this box has ever run this schema**, so the
migration history is history nobody needs. A production instance ends that premise on the day it
applies, and folding then stops being tidy and becomes silent data loss.

**1.0.0 is that day.** The baseline was folded one last time for the release (ADR 0130 removed the
`comment` permission level from `permission_level`), and it is the schema every 1.0.0 instance
starts from. Fold nothing into it after a 1.0.0 instance exists anywhere: `0001_*.sql`, always.

Silent, and not loud, which is why it needs saying here rather than being left to whoever finds out.
`drizzle-orm`'s Postgres migrator compares the journal's `when` against `created_at` of the last row
in `drizzle.__drizzle_migrations` — **it records a hash and never compares one**
(`pg-core/dialect.js`, `Number(lastDbMigration.created_at) < migration.folderMillis`). So editing
`0000_init.sql` in place, with the journal's `when` unchanged, is a migration the database believes
it has already run. `npm run db:migrate` prints `Migrations applied.` and applies nothing; the
deployment's `note-migrate-*` Job goes green; the column is not there, and the first query naming it
is where you find out.

So, from 1.0.0 on: **add `0001_*.sql`, do not fold.** A new file with a `when` above the baseline's
is the only form the migrator will run. Folding is for a schema no database you cannot drop has ever
seen, which after a release is no schema at all.

### The stack costs about 4 GB, and it used to cost 22

**Nothing in the stack watches a bundle any more.** `scripts/builds.mjs` holds inotify watches and
spawns a one-shot `vite build` when something changes, which exits and gives its memory back:

```
                        before (2026-09-01)   after
  whole checkout        21.8 GB, 125 procs    3.9 GB, 64 procs
  build processes       15, resident, 16.2 GB the supervisor, 62 MB
  rebuild after a save  0.8 s                 1.0–1.8 s (3.2 s for hylimo, the worst)
```

That trade is the whole decision. A resident `vite build --watch` was 0.4 GB for a small plugin and
1.7 GB for `hylimo`, held for the life of the stack, to save **about a second** — every plugin in the
repo builds cold in under three and a half seconds, most in under two, because Vite's pre-bundling
and the workspace's `tsc -b` output are already on disk.

**Capping the heap does not work** and is not what fixed this, so do not reach for it:
`--max-old-space-size=512` took excalidraw's watcher from 1.78 GB to 1.70 GB, because Rolldown is
Rust and the module graph it holds is native allocation V8's ceiling does not govern.

Three things follow that are worth knowing:

- **A change to a shared package rebuilds everything that depends on it**, three at a time. The edges
  come from the package.json files, and _which_ directory of a shared package is watched comes from
  its `exports`: `@note/ui` and `@note/editor-document` publish `./src`, so they are watched at the
  source; `@note/protocol`, `@note/plugin-api`, `@note/editor-model` and `@note/container-model`
  publish `./dist`, so the signal for those is `tsc -b --watch` finishing.
- **`npm run dev -- --plugins=document` still exists**, and is now about noise rather than memory.
  An unselected plugin is still served — its service, or `scripts/serve-plugins.mjs` for a plugin with
  none (ADR 0233), reads its `dist` per request and does not care what is watching it — you just
  rebuild it by hand.
- **`--warm=shell-build`** brings one resident watcher back, for a session spent on the shell's CSS
  where the rebuild is the cost that matters. About a gigabyte, for a rebuild roughly twice as fast.

`npm run dev:doctor` reports what the checkout is holding whether or not anything is stray — which
was the gap that let the old cost run for a whole afternoon, because every watcher was live, owned,
and behaving exactly as told. A healthy stack is now a little over 3 GB; much more than that, with
nothing stray, means a second stack or a `--warm=` watcher nobody needs.

### 4242 is the real application, and there is no second one

`npm run dev` **does not run `vite dev`.** It builds the shell with `vite build` on every change and
serves the output with `vite preview`, so what answers on `CLIENT_PORT` (4242) is the shell as it is
actually shipped:
content-hashed assets, the real CSP, and `native-contract.json` beside `index.html`.

That is not a preference, it is what makes half a feature testable. **The desktop app cannot use a
development server.** `packages/desktop/src/shell-source.ts` detects a shell with `/@vite/client` in
it, serves it live, refuses to write it down, and _deletes_ any cache an earlier launch left — because
a Vite module graph is the server, and a cached `/src/main.ts` imports a dependency URL whose hash
died with the last restart. Pointed at `vite dev`, the app can therefore never cache a shell and never
go offline, and nothing on screen says so: ADRs 0002, 0041 and 0042 are all simply unreachable.
The same port is what `PUBLIC_ORIGIN`, the render service, `CLIENT_URL` and the e2e suite name, so
there is one address and one answer.

**The cost, stated plainly:** no hot module replacement. A client change is a rebuild — about two
seconds warm, eight from cold — and then a reload in the browser. The `[shell-build]` lines in the dev
log are that build; wait for `built in …` before reloading, or you are looking at the previous one.
The stack starts `[client]` only once `packages/client/dist/index.html` exists, so the first
`npm run dev` on a fresh clone waits one build before 4242 answers.

`npm run -w @note/client dev` still exists for a session of dense CSS work where the reload is the
cost that matters. It is on `CLIENT_DEV_PORT` (4243) so that starting one cannot take the address the
built shell is meant to answer at — **and nothing else knows about that port**: a desktop app, an
export or an e2e run pointed there is pointed at something that is not the product.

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

### Releasing the desktop app (ADR 0101)

**Work out which half you changed, before anything else.** `packages/client` and `packages/plugins/*`
are fetched from whichever server the app is pointed at and cached (ADR 0002), so a change there
reaches every installed app on its next launch — rebuild the client, and that is the whole of it.
`packages/desktop/src`, `preload.cjs` and everything else in the main process reach **nobody** until
an installer is built and published. A feature that spans both halves is therefore half-delivered by
default, and looks from outside like a feature that does not work: on 2026-08-31 a shell shipped a
settings panel for something the installed main process had never heard of, and the report was "I
waited forever and nothing appeared".

The rule that follows: a field added to an IPC answer is **optional for ever** — every app older than
it sends nothing — and the shell must render that absence as _this app cannot say_, never as zero and
never as silence.

Four steps, in this order:

1. **Bump `packages/desktop/package.json`**, in a commit of its own (`desktop: 1.0.1`). Without a new
   version there is nothing for electron-updater to offer, however good the build is.
2. **Build.** `npm run desktop:build` (Windows, in Docker with Wine) or
   `npm run desktop:package -- --linux`. For macOS, on a Mac: `npm run build`, then
   `npm run desktop:package -- --mac --arm64 --x64`, which writes to `packages/desktop/out`. Publish it
   only if it was signed with a Developer ID (ADR 0101); the build says when it was not. Minutes, and
   **run it alone**: a workspace build inside the container beside a test run outside it has OOM-killed
   this machine and taken the API with it.
3. **Publish.** `NOTE_TOKEN=<pat> npm run desktop:publish -- --endpoint <url> --dir dist/desktop`,
   with `--dry-run` first — `dist/desktop` accumulates, and that line names the artefact it picked
   beside the version it would give it. The token needs `releases:write` (ADR 0100), which only an
   administrator may hold: Settings → Access tokens mints one, and a session with no browser can
   `POST /api/tokens {"scopes":["releases:write"],"expiresInDays":1}` as the seed admin. The secret
   comes back exactly once. `DELETE /api/tokens/:id` when the upload is done.
4. **Check what you published, not that the command exited.** The `sha512` in
   `/api/desktop/updates/<platform>/latest.yml` against the bytes on disk, and a download of the
   artefact **through the address the app is actually pointed at** rather than the API's own port —
   in a development setup that is a proxy in front of the API, and it is the one hop nothing else has
   exercised.

The app then updates itself from that instance, installing on the way out (ADR 0101), and
Settings → Desktop app lists what is available. "Latest" is `publishedAt desc` rather than highest
semver, so each publish supersedes what came before and there is no delete route.

Raising `nativeContract` is three files in one commit: `packages/client/src/lib/native-contract.ts`,
`packages/desktop/src/shell-source.ts` and `packages/desktop/preload.cjs`. The comment at the top of
the first one is the rule. The number lives under `src/` — and not beside the Vite plugin that emits
it, `packages/client/native-contract.ts`, which is where it used to be — because the shell imports it
too, and that module reads the build output off the disk: importing it from a component pulled
`node:crypto` into the browser graph and broke the dev sign-in screen while a production build
tree-shook the evidence away.

### Releasing the platform (ADR 0129)

Deploying an instance builds nothing. `.github/workflows/release.yml` builds the sixteen images **on a
release tag** (`v1.2.3`, or a GitHub release that creates one) and publishes them to GitHub's container
registry as `ghcr.io/iste-sqa/note/<image>:<tag>`, then publishes the Helm chart in `charts/note` beside
them as `oci://ghcr.io/iste-sqa/note/charts/note`, versioned as the tag, so the published chart deploys
exactly those images (`image.tag` overrides it). So a change reaches a cluster by being tagged, and
`git tag -a v1.2.3 && git push --tags` is the release, never a `git push` on its own. **Do not touch
`version` or `appVersion` in `charts/note/Chart.yaml`**: the workflow sets both from the tag and
checks that it did, so the committed `0.0.0` is a placeholder and deploying a checkout means naming
the release (`--set image.tag=v1.2.3`). `scripts/check-chart.sh` (in `check.yml`) checks the chart
against the images, and that every plugin is installed from a Service the chart has.

The workflow runs `scripts/release-images.sh`, which builds every image, checks that each one is
usable, and pushes only once all of them are. Run by hand without `--push` it is the same build and the
same checks on the local Docker daemon, and naming images builds only those
(`scripts/release-images.sh v0.0.0-try server plugin-table`). Every release stays in the registry;
nothing sweeps old tags. The release workflow does not run the tests: `check.yml` runs them on the push
to `main` that the tagged commit came from.

### Testing the offline half (`npm run test:offline`)

**A copy that answers `fetch` is not a copy the product can read**, and that gap shipped a bug: the
desktop unit suites asked for `/api/containers/:id/children` with no query and were green, while the
shell asks with `?limit=200` and four plugin views ask with `?limit=500` — none of which the copy had
a row for. A directory made offline came up saying it could not load its contents, and nothing in the
repo was in a position to notice, because nothing ran the _client_ against the copy.

`e2e-offline/` closes that. It builds the real `LocalOrigin` with a real `LocalStore` under a fake
`SecretBox`, serves the shell out of `packages/client/dist`, and drives it with Chromium — everything
except Electron. A throwaway proxy sits in front of the API and closing it is what "offline" means,
so the dev stack is never touched.

It exists as a third suite because neither of the others can reach this code. The browser suite owns
a stack and deletes fixtures; `e2e-desktop` launches Electron, and on a box with no OS keyring the
app is constructed with **no local copy at all** — no store, no outbox, no offline containers — so it
quietly behaves like a browser tab with a proxy.

Two things it needs, and both are easy to get wrong:

- **The bridge.** Without `window.note` the shell believes it is a browser tab, and tests a different
  product. `harness.ts` exports `bridgeScript` for `addInitScript`; keep its `contract` in step with
  `packages/desktop/preload.cjs`.
- **Going offline means dropping live connections.** `server.close()` waits for open sockets and the
  shell always holds one — the sync socket, which by design does not end — so an awaited plain close
  never resolves and the run hangs at whatever it does next.

The harness wires what `packages/desktop/src/core.ts` wires — the access sweep, the walk's hooks
(`copied`, `sharesMoved`), a real share list narrowed to what a spec shares (`copyEverything(roots,
{ shared })`) — and `harness.forwarded()` lists what the proxy sent to the API, which is how a spec
proves something was answered without the network. `startHarness({ sweepGraceMs, sweepIntervalMs })`
shortens the sweep's clock. The share specs use the `seed:sharing` partner (robin@note.local) and
skip without it.

Neither `npm run test:desktop` nor `npm run test:offline` is in `check`. Both attach to a server that
is already running (`npm run dev` provides one) rather than starting their own, so neither can follow
`test:e2e`, which owns and tears down its stack. Run both by hand after anything that touches
`packages/desktop`, the preload, or `window.note` in the client — and `test:offline` after anything
that changes how the shell **asks** for data, because that is the half it exists to catch.
`test:desktop` rotted for eleven days once because nobody ran it.

## 6. When you finish a chunk of work

**`npm run check` is the gate** (build, lint, format, unit tests, end-to-end tests). Run it before
every commit. `.github/workflows/check.yml` runs the same gate without the Playwright suites on every
push to `main` and every pull request, so the end-to-end, desktop and offline suites are still only
run here. `npm test` over the whole workspace is OOM-killed on the machines this is worked on, which is
why §5's container gate leaves it out; on GitHub's runners it runs with two workers.

1. `npm run lint` (autofix), then `npm run format`, then `npm run check`.
2. Commit.
3. Update the ADR, or write one, if a decision changed.
4. Write down anything the next session must know in `docs/STATUS.md`.
