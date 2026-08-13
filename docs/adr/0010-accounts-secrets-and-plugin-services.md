# 0010 — Accounts are containers, secrets are not, and a service writes through the platform

- **Status:** accepted
- **Date:** 2026-08-13

## Context

Milestone 7 brings the first two integrations with systems the platform does not own: mail (D11) and
RocketChat. Both are the first code in this repository to need four things that have been declared and
never used.

**A user has more than one account.** Not one mailbox per deployment: a work address and a private
one, two chat servers, added and removed by the person who uses them. So an account is a thing a user
_creates_, which in this platform means a container — and containers of that kind cannot exist until
somebody has answered a few questions about them (host, port, username, password).

**A password is not settings.** `plugin.settings` is instance-wide and stored as plain JSON — right
for "how often to poll", wrong for a credential belonging to one person. A container's CRDT document
is worse: it syncs to every browser its owner is signed into, which is precisely where a password must
never go.

**A plugin service has no way to write content.** D9 says plugin services call the platform, and
`plugin-sdk-server` implements that — but the REST surface it can reach creates, renames, moves and
deletes containers, and there is no route that fills one with anything. The WebSocket gateway refuses
binary frames from a service on purpose, with a comment saying why: it would be a second, unguarded
write path into the CRDT. So today a mail service can create a container for a message and cannot put
the message in it.

**Nothing can call a plugin service.** The service opens a socket to the platform and the platform
answers; the reverse direction does not exist. The browser cannot supply it, because a plugin's
frontend is bound by `connect-src 'self'` (D4) and the service is a different origin. And "send this
mail" has to start at a button.

## Options

For **where the account's answers live**: (a) `plugin.settings` with a per-user, per-account sub-object
— one JSON blob accumulating every account of every user, and no ACL of its own; (b) the container's
CRDT document — syncs the password to the browser; (c) the `container.config` column, which has been
in the schema since M1 carrying the comment _"type-specific settings for `requiresConfiguration` types
(mail account, wiki URL, chat login)"_.

For **secrets**: (a) in `config` alongside everything else, encrypted at the volume level only —
anything that can read a container row can read the password, including every route that returns a
container to a browser; (b) a separate encrypted store with its own access rule; (c) not stored at all,
prompting per session — unusable for a service that must poll while nobody is signed in.

For **content**: (a) a REST route that writes markdown into a container's `content` document, the same
`crdt.mutate` full-peer path `edit_container` already uses; (b) let services speak the binary sync
protocol as peers — the general answer, and a large one: a service would need Loro, a document
registry, and the platform would need to trust update streams it cannot attribute to a user;
(c) per-type structured write routes, which is the capability registry (§2.5) and belongs to M10.

For **calling a service**: (a) the platform proxies, ACL-checking the container first; (b) the browser
calls the service directly, which needs a CSP hole per installed plugin; (c) the service polls a queue
of pending actions — latency and a queue to garbage-collect, to avoid one HTTP call.

## Decision

**An account is a container, and its configuration lives in `container.config`.** A container type
declares `requiresConfiguration: true` and a `configSchema` in its manifest; the shell renders that
schema as the create dialog, and the answers land in the column that was reserved for them. `config`
is thereby promoted from "settings for configurable types" to **the plugin's own JSON on any container
of its types** — an account's host and username, and equally a mirrored message's `From`, date and
upstream id. It is returned with the container, so a folder's message list is one `children` call.

**Secrets live in a separate encrypted store, and no client ever reads one.** A manifest names which
properties of `configSchema` are secret; the platform strips those out of the create/update payload
and puts them in `container_secret`, encrypted with AES-256-GCM under a server-held key (D3), the
container id and property name bound in as additional data so a ciphertext cannot be moved to another
row. Two routes, deliberately not one:

- `GET /api/containers/:id/secrets` returns **values**, and only to a plugin service token whose plugin
  owns that container's type.
- `GET /api/containers/:id/secrets/status` returns **which names are set**, to a user with `edit`.

There is no route that returns a secret value to a browser. The account dialog shows "set" and offers
to replace, which is all a person needs and all they get.

**A service writes content through one platform route**, `PUT /api/containers/:id/content`, taking
markdown and `replace | append`. It refuses any type whose CRDT schema is not `document@1`, exactly as
the agent's writer does — and it is the same writer, lifted out of `agent/tools.ts` into
`containers/content.ts` so there is one implementation of "the server writes text into a document".
This is why **a mail message's body is markdown**: search, `toText()`, the agent, embedding and export
all work on it the day it is mirrored, with no plugin running.

**The platform proxies calls to a plugin service**: `POST /api/plugins/:pluginId/rpc` with a container
id, an action name and a payload. The platform checks the caller's permission on that container and
that the container's type belongs to that plugin, then forwards to the plugin's declared
`backend.baseUrl` with an envelope naming the user and the container type. The plugin's frontend
therefore still only ever talks to `'self'`, and the ACL question is answered in the same guard as
every other one.

The service authenticates the incoming call by **its own service token**, which the platform presents
as a bearer credential. That required a change worth naming: the token is now stored **encrypted as
well as hashed** — the hash is still what inbound requests are verified against, and the sealed copy
exists only because the call goes both ways and the two ends have exactly one credential in common.
The alternative was a second credential to generate, distribute and rotate, for the same effect. The
cost is that an attacker holding both the database and the key can impersonate the platform to that
one plugin's service, which is a strictly smaller prize than what holding both already gives them.

**A service reaches one kind of container it does not own**: a child of its own, when both type
manifests name each other explicitly — the parent's `contains` lists the child's type and the child's
`creatableIn` lists the parent's. A mail attachment is a `file` inside a `mail-message`, and the file
plugin owns `file`, so without this the mail service can mirror a message and not the thing stapled to
it. A wildcard on either side does not count: `creatableIn: ["*"]` means "I go anywhere", which is not
the same sentence as "a mail service may read me". Two authors naming each other is a decision; two
wildcards meeting is a coincidence.

## Consequences

**Easy now.** Any future integration — calendar, wiki, literature — inherits accounts, a credential
store, mirrored content and a call path without designing one. A mirrored mail is a first-class
container: findable, embeddable, linkable, exportable, readable by the agent, subject to the same ACL
as everything else. The blast radius of a compromised plugin service is unchanged: it still holds no
database credential and can still only touch containers of the types it declares.

**Harder.** `container.config` is now read by more code, and nothing validates it against the type's
schema after creation — a plugin can write junk into its own containers' config and only the plugin
will notice. The RPC proxy makes the platform a dependency of every plugin action, so a service that is
down surfaces as a platform error; that is the correct place for it to surface, but it does mean the
error message has to be honest about whose fault it is.

**The row count is the real risk.** Both integrations model a message as a container, so a busy channel
is thousands of rows and thousands of small CRDT documents. That is the price of messages being
first-class, and it is bounded by never bulk-loading: a mirror pulls a recent window and extends it
backwards only when somebody scrolls. If it turns out not to be bounded enough, the escape is to keep
the container per _thread_ and put messages inside its document — which is a plugin-local change,
because nothing outside the plugin knows how a thread is made of messages.

**To reverse.** The secret store is additive and could be dropped by moving values back into `config`.
The content route is a thin wrapper over `crdt.mutate` and would be superseded by the capability
registry in M10 rather than removed. The RPC proxy is the piece that would be hardest to take back:
once a plugin's frontend calls actions through it, moving to direct calls means a CSP entry per plugin,
which D4 exists to prevent.
