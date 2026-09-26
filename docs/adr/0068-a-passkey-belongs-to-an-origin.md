# 0068 — A passkey belongs to an origin, and the desktop app is not it

- **Status:** accepted
- **Date:** 2026-08-26
- **Related:** [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md), [0100](0100-a-token-is-not-a-session.md), [0198](0198-the-instance-is-served-on-a-real-name.md)

## Context

A password, optionally followed by a TOTP code, is a shared secret typed into whatever page asks for it —
the mechanism of every phishing attack that has worked. TOTP only shortens the replay window. A passkey is
**bound to an origin by the browser**, which will not offer it to a page served from anywhere else; there is
no step at which a person can be persuaded to hand it over.

This product has two clients. The desktop app serves the shell from an HTTP server on loopback and proxies
`/api` to the real server ([0002](0002-the-desktop-app-is-electron-around-a-local-origin.md)), which is what lets the server upgrade every desktop client —
and what makes its origin `http://127.0.0.1:<port>`, not the deployment's.

## Options

- **A passkey as a second factor after the password** — the password is still what gets phished, with a step
  people turn off. Rejected.
- **A passkey as the only factor** — no recovery flow exists (invite-only, no mail on signup); a lost laptop
  would lose the account. Not yet.
- **Ask for the address first** — one more field, and it leaks which addresses have accounts. Rejected for
  discoverable credentials.
- **Desktop: call `navigator.credentials.create` anyway** — does not work. Chromium's WebAuthn UI and platform
  bridge live in `//chrome`, which Electron does not supply (electron/electron#24573, open since 2020). No
  platform authenticator, no security keys.
- **Desktop: register the deployment's RP ID through the OS API** — the Win32 API does not check that the
  caller owns the domain, so it would work. It must not be done: an app claiming an origin it is not served
  from is exactly what the binding exists to prevent.
- **Desktop: its own RP ID (`127.0.0.1`)** — the port moves between launches, and every account would hold
  two sets of keys that look identical and are not.
- **Desktop: a native WebAuthn module** (Windows Hello, `AuthenticationServices`) — works, at the cost of a
  native dependency per platform in an app whose Windows build runs in Docker on Linux. This is the way out
  if the desktop app becomes somebody's only client.

## Decision

- Public-key credentials verified by `@simplewebauthn/server` in `packages/server/src/auth/passkeys.ts`; one
  `webauthn_credential` row per authenticator, one `webauthn_challenge` row per outstanding challenge,
  single-use and deleted whether or not the answer verifies.
- **The relying party is `PUBLIC_ORIGIN`**: its host is the RP ID and its origin the only one accepted. No
  alternates, no wildcard.
- **A passkey is a first factor on its own and never chains into TOTP.** An assertion with user verification
  is already two factors. **User verification is required to sign in and only preferred to register**, so an
  authenticator that proves only possession can be _added_ as a second way in but never be a whole sign-in.
- **Discoverable credentials, `residentKey: "preferred"`**, so a security key with no resident-key room can
  still be added to an account that has another way in.
- **The password stays as recovery**; removing the last passkey from an account with no password is refused.
- The signature counter is stored and checked; a synced passkey reports zero for ever and is exempt — a
  credential that exists in three places by design cannot count for all of them.
- `GET /api/auth/passkeys/support` is public, and the client combines it with what it knows about itself;
  when both refuse, the client's reason is shown.
- **The desktop app says so** (`packages/client/src/lib/passkeys.ts`): it draws the passkey card, explains it
  cannot offer a prompt, and offers the password. Existing passkeys are listed and removable there, because
  they are the account's, not the client's.
- The account panel also has a password change (which revokes every other session), TOTP enrolment and a
  device list.

## Consequences

- A passkey made in a browser does not sign in the desktop app; the app explains rather than failing.
- **Moving a deployment to another hostname invalidates every passkey on it.** Everyone falls back to a
  password and re-enrols; know this before the move.
- `PUBLIC_ORIGIN` is load-bearing for authentication. Set wrongly, passkeys fail with a browser error that
  does not name the cause; the support route makes it visible.
- An instance on plain HTTP at a non-loopback address cannot offer passkeys and says so in settings.
