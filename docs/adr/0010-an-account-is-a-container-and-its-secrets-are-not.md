# 0010 — An account is a container, its secrets are not, and a service goes through the platform

- **Status:** accepted
- **Date:** 2026-08-13
- **Revised:** 2026-08-18
- **Absorbs:** 0033
- **Related:** [0036](0036-a-containers-text-is-its-plugins-answer.md), [0027](0027-a-mail-is-a-conversation-owned-by-the-account.md), [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md), [0034](0034-three-questions-about-an-outbound-url.md), [0004](0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md)

## Context

Integrations with systems the platform does not own (mail, RocketChat, MediaWiki, later calendar and
literature) need four things. **A user has more than one account**, added and removed by that person — so
an account is a thing a user _creates_, which here means a container, and it cannot exist until someone
has answered host, username, password. **A password is not settings**: `plugin.settings` is
instance-wide plain JSON, and a container's CRDT document syncs to every browser its owner uses.
**A service has no way to write content**: the WebSocket gateway refuses binary frames from a service on
purpose — it would be a second, unguarded write path into the CRDT. **Nothing can call a service**: a
plugin's frontend is bound by `connect-src 'self'` (D4), and "send this mail" starts at a button.

Credentials also vary. A wiki behind single sign-on has no password to give (`action=clientlogin` answers
`REDIRECT` to the university's provider) but accepts a **bot password**; RocketChat accepts a personal
access token. A schema-generated dialog that draws every property could not ask for "one of these".

## Decision

### 1. An account is a container, and its answers live in `container.config`

A type declares `requiresConfiguration: true` and a `configSchema` in its manifest; the shell renders the
schema as the create dialog and the answers land in `container.config`. `config` is **the plugin's own
JSON on any container of its types** — an account's host, equally a mirrored message's `From` and
upstream id — returned with the container, so a folder's listing is one `children` call.

**Signing in is a setting, not a shape.** A type that authenticates declares an `auth` enum property.
Two schema annotations, in `x-` space so the schema stays a schema (`packages/ui/src/components/schema-form/schema.ts`):
`x-note-enum-labels` (human labels for enum values) and `x-note-visible-when: { field, equals }` (drawn
only for those values). A hidden field is not validated and **its stored value is kept**, so switching
methods loses nothing. A site that predates `auth` infers its method from what it stored.

| Plugin     | Methods                                                                                      |
| ---------- | -------------------------------------------------------------------------------------------- |
| MediaWiki  | `none`, `botPassword` (`action=login`), `password` (`action=clientlogin`), `oauth2` (bearer) |
| RocketChat | `password`, `token` (personal access token, sent as `/api/v1/login`'s `resume`)              |
| Mail       | password only                                                                                |

**Mail gets no XOAUTH2** until the refresh half of the flow exists: a pasted access token stops working
an hour later. When it does, it is another `auth` value.

**What a plugin knows about the account it signed in as comes from the far end** (RocketChat's `whoami`,
mirrored onto the server container), because a token method never types a username.

### 2. Secrets live in a separate store, and no client ever reads one

The manifest names which `configSchema` properties are secret; the platform strips them from the
create/update payload into `container_secret`, AES-256-GCM under a server-held key, with the container id
and property name as additional data so a ciphertext cannot be moved to another row
(`packages/server/src/containers/secrets.ts`).

- `GET /api/containers/:id/secrets` returns **values**, only to the service token of the plugin that owns
  the type.
- `GET /api/containers/:id/secrets/status` returns **which names are set**, to a user with `edit`.
- There is no route that returns a secret value to a browser; the dialog shows "set" and offers to replace.
- On a type that declares secrets, `config` and the secrets are written only by the container's owner or
  the plugin's service — `edit` on an account is not `edit` on where its password is sent. See
  [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md).

### 3. A service writes and is called through the platform

- **Markdown content:** `PUT /api/containers/:id/content` (`replace | append`), `requireUserOrService`
  with `edit`, through the one `ContentWriter` (`containers/content.ts`) the assistant's tools also use.
  It refuses any type whose schema is not `document@1`. This is why **a mirrored mail's body is markdown**:
  search, text, the assistant and export work on it with no plugin running. `GET` on the same path reads
  it back. A plugin's own CRDT layout is written through `PUT …/crdt` ([0036](0036-a-containers-text-is-its-plugins-answer.md)).
- **Calls into a service:** `POST /api/plugins/:id/rpc` with a container id, action and payload. The
  platform checks the caller's permission on the container and that its type belongs to the plugin, then
  forwards to the manifest's `backend.baseUrl` with an envelope naming the user and the type. The
  frontend only ever talks to `'self'`.
- The service authenticates that call by **its own service token**, which the platform therefore stores
  **sealed as well as hashed** (`PluginRegistry`, `serviceTokenCipher`): the hash verifies inbound calls,
  the sealed copy exists because the two ends share exactly one credential. Holding the database and the
  key lets an attacker impersonate the platform to one service — a smaller prize than they already have.
- **Reach past its own types:** a service may touch a child of its own container when the parent type's
  `contains` names the child type outright (`AclService.typesNameEachOther`). The child's `creatableIn`
  may be `["*"]` (a `link`), but a parent's `contains: ["*"]` is never consent — that half bounds the reach.

### 4. Refusals name the fix

A far end often answers with a sentence that reads as a typo. The MediaWiki client asks
`meta=authmanagerinfo` after a failed login and says "this wiki has no password of its own to check" when
that is true; it discovers `api.php` from the article URL by judging the **body**, not the status (a
wrong path answers `200` in the wiki's skin); it sends `assert=user` on every signed-in request, because a
lapsed session otherwise reads as an anonymous view of a private wiki — every page deleted. A credential
change re-mirrors at once: the settings fingerprint includes a digest of the secrets' shape, never values.

## Consequences

- Every new integration inherits accounts, a credential store, content writing and a call path. A mirrored
  item is a first-class container: findable, linkable, exportable, readable by the assistant, under the
  same ACL. A compromised service still holds no database credential and reaches only its declared types.
- Nothing validates `config` against the schema after creation; a plugin can write junk into its own
  containers' config.
- The RPC proxy makes the platform a dependency of every plugin action; a service that is down surfaces
  as a platform error, whose message must say whose fault it is. Moving to direct calls would need a CSP
  entry per plugin, which D4 exists to prevent.
- **Row count is the real risk:** a message per container means thousands of rows and small documents per
  busy channel. It is bounded by never bulk-loading (a recent window, extended backwards on scroll).

## History

- 2026-08-13 — Accounts as configured containers, `container_secret`, the content route, the RPC proxy and sealed service tokens (was ADR 0010).
- 2026-08-18 — `auth` methods with `x-note-visible-when`; refusals that name the fix; identity from the session (was ADR 0033).
