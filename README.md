# Note

A multi-user, plugin-based, container-centric productivity platform. Documents, mail, chat, diagrams,
files, wiki pages and calendars are all _containers_: nestable, embeddable, collaboratively edited
through CRDTs, and readable by a built-in AI agent.

- **Design decisions:** [`docs/adr/`](docs/adr/). The original specification (`Note.md`) and build plan
  (`PLAN.md`) were retired once everything in them was built and are not part of the repository; older
  ADRs and `docs/STATUS.md` still cite them by section (e.g. "`Note.md` §7.1") as history.
- **Working agreement for agents:** [`CLAUDE.md`](CLAUDE.md)
- **Current state:** [`docs/STATUS.md`](docs/STATUS.md)

## Getting started

Needs Docker (for PostgreSQL, Redis and the object store) and Node.js 24 (`>=24.22.1`, with npm 11).

```sh
cp .env.example .env
docker compose -f infra/docker-compose.yaml up -d   # postgres, redis, rustfs
npm install
npm run build            # builds the shared packages the server and client import
npm run db:migrate
npm run seed:admin       # reads SEED_ADMIN_EMAIL/SEED_ADMIN_PASSWORD, or asks
npm run dev              # tsc --watch + Fastify on :8080 + Vite on :4242
```

Then open <http://localhost:4242> and sign in as `admin@note.local`. Forgotten it, or want a shorter
one on a development box? `npm run set:password -- admin@note.local` — it revokes that account's
sessions with the change.

There is no public signup: further accounts are created by an administrator issuing an invitation,
which is redeemed at `/invite/<token>`.

### A minimal instance with sample data

```sh
npm install && npm run demo
```

That needs Docker and Node and nothing else: no mail server, RocketChat, MediaWiki or language model.
The assistant answers from a built-in mock (`LLM_PROVIDER=mock`), and the plugins that mirror an
external system stay empty until one is connected. `scripts/demo.mjs` writes `.env` with a generated
admin password if there is none and runs the steps above. It then installs the first-party plugins
(`plugins:sync`) and issues tokens for the plugin services that need no external system: the text
projections of tables, events, drawings and diagrams, and the literature lookup. Last, it fills the
admin account with about 160 sample containers (`seed:demo`): two tables and three disabled workflows
(`Samples`), three drawings and two documents (`Drawing samples`), a calendar with fourteen months of
events (`Work calendar`) and six literature sources (`Library`). Every step is safe to repeat, and the
stack keeps running until Ctrl-C.

## Layout

| Path                         | What it is                                                               |
| ---------------------------- | ------------------------------------------------------------------------ |
| `packages/protocol`          | Wire types shared by the server and the client (REST DTOs, WS envelopes) |
| `packages/container-model`   | Pure container and tree logic shared by both sides (ordering, cycles)    |
| `packages/editor-model`      | The markdown dialect, AST, text projection and clipboard fragment        |
| `packages/editor-document`   | The CodeMirror editor and markdown renderer, reused by every text type   |
| `packages/plugin-api`        | The interface a frontend plugin implements, and the context it is given  |
| `packages/plugin-sdk-server` | Helper client for a plugin's backend service (token auth, REST, events)  |
| `packages/server`            | Fastify API, Postgres via Drizzle, the WebSocket gateway                 |
| `packages/client`            | The Vue 3 shell                                                          |
| `packages/plugins/*`         | First-party plugins, each built and served like a third-party one        |
| `infra/`                     | Development compose stack, Dockerfiles                                   |
| `charts/note`                | The Helm chart that deploys a release                                    |
| `docs/adr/`                  | Architecture decision records                                            |

## Plugins

A plugin is identified by a URL. The platform fetches `<url>/plugin.json`, then serves the bundle
from its own origin at `/api/plugins/:id/assets/*` — that proxy is what lets the CSP stay at
`connect-src 'self'` while plugin code still comes from somewhere else.

In development the first-party plugins are built into `packages/plugins/*/dist` and served on
<http://127.0.0.1:4310> by `npm run dev:plugins`, which `npm run dev` starts for you. `PLUGIN_BOOTSTRAP_URLS`
in `.env` installs them on boot; otherwise install one from the settings dialog.

A manifest names content-hashed bundles, so a rebuild would otherwise leave every installation
pointing at files the origin has deleted. The platform keeps them in step by itself
([ADR 0102](docs/adr/0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md)): it re-reads each origin on a timer
(`PLUGIN_AUTO_REFRESH_MS`, ten seconds by default) and again the moment the asset proxy is asked for a
file its own manifest named and the origin no longer has. `npm run plugins:sync` is still how a
first-party plugin gets **installed** the first time; it is no longer something to run after a build.

Plugins never bundle Vue or `loro-crdt` — the shell shares both with them
([ADR 0004](docs/adr/0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md)), which is also why every plugin builds
through `scripts/vite-note-plugin.mjs` rather than its own Vite config.

## Documents

A document's CRDT holds one Loro text container, `content`, and what is in it is markdown source —
not a projection of a richer model, the thing itself
([ADR 0001](docs/adr/0001-a-document-is-markdown-source-in-one-dialect.md)). That is what makes the line under the cursor able
to show raw markdown while every other line renders: the editor hides markup with CodeMirror
decorations rather than converting between two representations. It is also why the server can derive
a title, a text projection and the embed graph without a browser, and why copy-paste round-trips.

## The macOS app

Built on a Mac, with Node.js 24 and Xcode's command line tools:

```sh
npm ci
npm run build
npm run desktop:package -- --mac     # add --arm64 --x64 for both architectures
```

That leaves `Note.app` in `packages/desktop/out/mac-arm64` (`out/mac` for Intel) and a zip of it beside
that directory. Prefix the last command with `NOTE_SERVER_URL=https://…` to fill in the server on the
first-run page.

**Signing.** With no "Developer ID Application" certificate in the keychain the app is signed ad hoc. It
runs on the Mac that built it; on another one Gatekeeper blocks it until it is allowed under System
Settings → Privacy & Security, and it cannot update itself. For a build to hand out, install the
certificate (or set `CSC_LINK` and `CSC_KEY_PASSWORD`) and give electron-builder credentials to notarise
with: `APPLE_API_KEY`, `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`.

## Commands

| Command                 | Effect                                               |
| ----------------------- | ---------------------------------------------------- |
| `npm run dev`           | Whole stack, one terminal                            |
| `npm run build:plugins` | Build the first-party plugins into their `dist`      |
| `npm run build`         | `tsc -b` across packages, then the client            |
| `npm run typecheck`     | Types only, including `.vue` files                   |
| `npm run lint`          | ESLint with `--fix`                                  |
| `npm test`              | Vitest (needs Postgres up for the integration suite) |
| `npm run test:e2e`      | Playwright, against the real server and Vite         |
| `npm run check`         | All of the above — run it before every commit        |
| `npm run db:generate`   | Generate a migration from the Drizzle schema         |
| `npm run db:migrate`    | Apply pending migrations                             |
| `npm run db:reset`      | Empty content and test accounts, keep real ones      |

GitHub Actions runs `npm run check` without the Playwright suites on every push to `main` and every
pull request (`.github/workflows/check.yml`). A release tag (`v1.2.3`) builds the twelve deployable
images and publishes them to `ghcr.io/iste-sqa/note/<image>` (`.github/workflows/release.yml`, ADR
0129), and the Helm chart in [`charts/note`](charts/note) beside them as
`oci://ghcr.io/iste-sqa/note/charts/note`, which deploys the images of its release by default.

## License

MIT, see [`LICENSE`](LICENSE).
