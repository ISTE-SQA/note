# ADR 0100 — A token is not a session

- **Status:** accepted
- **Date:** 2026-08-30
- **Follows:** [ADR 0006](0006-a-render-is-a-session-scoped-to-one-container.md) — a render is a
  session scoped to one container

## Context

Something outside a browser needs to talk to an instance. The immediate case is publishing a desktop
release ([ADR 0101](0101-the-installer-comes-from-the-instance.md)): a build happens on somebody's
laptop or in a container, and the artefacts have to reach a server that has never heard of either.

Note has three credentials already and none of them fits.

- The **access token** is the session. It lives for minutes in a browser's memory and can do
  everything its holder can do — which is safe precisely because nothing writes it down.
- The **refresh cookie** is `httpOnly`, `SameSite=Strict` and scoped to `/api/auth`. It is a browser's
  credential in the most literal sense: it is not something a script can hold.
- The **plugin service token** (D9) belongs to a plugin, not a person, and its whole authorisation
  model is "which containers is this plugin installed on".

The obvious move — sign an access token with a long expiry — is the wrong one, and the reason is worth
stating because it is the whole design. An access token is a session. The moment a session is written
into a file on a laptop it needs two properties it has never needed before:

1. **Narrow**, so that losing it loses one capability rather than an account.
2. **Revocable**, so that losing it can be undone.

Neither is a property a longer expiry could have given it.

## The decision

**Personal access tokens**: `note_pat_` followed by a signed JWT, minted by the person they belong to,
carrying a list of scopes and a `jti` that names a row in `api_token`.

### It is not a session, and the guard is an allowlist

The token has its own audience (`note-token`), so `verifyAccessToken` — which accepts `note-api` and
`render` — refuses it. It is absent from `requireUser`, `requireAdmin` and `requireUserOrService`. The
only thing that accepts it is `requireTokenScope(scope)`, a preHandler factory a route opts into by
naming the scope it wants.

That direction is deliberate, and it is [ADR 0006](0006-a-render-is-a-session-scoped-to-one-container.md)'s
lesson applied before the fact rather than after. The render token was first narrowed by a **denylist**
— "every uuid in the path must be the scoped container" — which reads as though it covers everything
and silently said nothing about routes carrying ids in the query string or no id at all. Two of those
existed, and between them they exposed the requester's entire corpus. The rule was inverted to an
allowlist afterwards. A credential introduced today should start there: what a personal token may
reach is a list, so a route added next month is out of reach until somebody puts it in reach on
purpose.

### A JWT with a row behind it

The signature does the authentication; the row does the revocation. Verification is one indexed read
on a credential that is not used in a hot path, and in exchange:

- **Revoking works.** A stateless JWT cannot be withdrawn before it expires, which is unacceptable for
  a credential whose purpose is to sit in a file for months.
- **They can be listed.** A settings section that cannot show you what you hold is a settings section
  that lets credentials accumulate unseen.
- **The role is re-read, not carried.** The token asserts a subject and scopes and deliberately no
  role. `releases:write` held by somebody who has since been demoted authenticates and is then refused
  — the credential is valid and the permission is gone, and those are different sentences, answered
  with 401 and 403 respectively.

The scopes are checked in both places: a scope must be in the signed claim _and_ in the row. The claim
cannot be widened without the secret, and the row cannot be widened at all.

### Everyone may have them; a scope may need a role

The section is in settings for every account, not behind the admin flag. Scopes decide what a token
can do, and one of them happening to require an administrator is not a reason to deny a member a
`releases:read` token. `adminOnlyScopes` is the list, checked when the token is minted **and** on
every request that presents it.

### Shown once

The secret is returned by the create call and stored nowhere it can be read back. A credential a
server can show you twice is a credential a server can leak.

## Consequences

- One new table, `api_token`, and one new guard. No existing route changes behaviour.
- A new scope is a line in `packages/protocol/src/tokens.ts`, not a migration: `scopes` is `text[]`,
  and an unrecognised string authorises nothing because every scope is filtered against a literal list
  at verification.
- There is no `*` scope and there should never be one. A credential that can do what a session can do
  is a session, and it should have been one.
- Expiry is capped at a year and defaults to 90 days. "Forever" is not on offer.
