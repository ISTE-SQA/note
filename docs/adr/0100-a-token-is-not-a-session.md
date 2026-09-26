# 0100 — A token is not a session: personal access tokens are narrow, revocable and opted into per route

- **Status:** accepted
- **Date:** 2026-08-30
- **Related:** [0006](0006-background-work-is-keyed-jobs-and-an-export-is-a-mime-type.md), [0101](0101-installers-and-updates-come-from-the-instance.md)

## Context

Something outside a browser needs to talk to an instance — first, a build on a laptop or in a container
publishing a desktop release ([0101](0101-installers-and-updates-come-from-the-instance.md)). None of the existing credentials fits: the **access token**
is the session, living minutes in a browser's memory and able to do everything its holder can, safe because
nothing writes it down; the **refresh cookie** is `httpOnly`, `SameSite=Strict`, scoped to `/api/auth` — not
something a script can hold; the **plugin service token** belongs to a plugin, not a person.

Signing an access token with a long expiry is the wrong move. The moment a session is written into a file it
needs two properties no expiry gives it: **narrow**, so losing it loses one capability, and **revocable**, so
losing it can be undone.

## Decision

**Personal access tokens**: `note_pat_` followed by a signed JWT, minted by the person they belong to,
carrying scopes and a `jti` naming a row in `api_token` (`packages/server/src/tokens/service.ts`).

- **It is not a session, and the guard is an allowlist.** Its audience is `note-token`, so
  `verifyAccessToken` (which accepts `note-api` and `render`) refuses it, and so do `requireUser`,
  `requireAdmin` and `requireUserOrService`. Only `requireTokenScope(scope)` accepts it, a preHandler a route
  opts into by naming a scope. A route added next month is out of reach until someone puts it in reach.
  This is the render token's lesson ([0006](0006-background-work-is-keyed-jobs-and-an-export-is-a-mime-type.md)) applied before the fact: its first narrowing was a
  denylist that silently missed routes with ids in the query string.
- **A JWT with a row behind it.** The signature authenticates, the row revokes. So tokens can be revoked and
  listed, and **the role is re-read, not carried**: a `releases:write` token whose holder was demoted
  authenticates and is refused — 401 and 403 are different sentences. A scope must be in the signed claim
  **and** in the row.
- **Every account may mint them**; a scope may need a role. `adminOnlyScopes`
  (`packages/protocol/src/tokens.ts`) is checked at mint **and** on every use.
- **Shown once.** The secret is returned by the create call and stored nowhere it can be read back.
- Scopes today: `releases:read`, `releases:write`. **There is no `*` scope and never should be**: a credential
  that can do what a session can do is a session.
- Expiry defaults to 90 days and is capped at a year.

## Consequences

- A new scope is a line in `packages/protocol/src/tokens.ts`, not a migration: `scopes` is `text[]`, and an
  unrecognised string authorises nothing because scopes are filtered against the literal list.
- Only `POST /api/desktop/releases` and its upload accept a token (`releases:write`). `releases:read` can be
  minted but no route accepts it yet; the release feed is read with a session.
