# ADR 0068 — A passkey belongs to an origin, and the desktop app is not it

- **Status:** accepted
- **Date:** 2026-08-26
- **Constrains:** [ADR 0039](0039-the-desktop-app-is-a-local-origin.md) — the loopback origin that makes the
  desktop app updatable is the same fact that makes it unable to hold a passkey

## Context

Until now this instance had exactly one credential a person could hold: a password, optionally with a
TOTP code after it. Both are shared secrets. Both are typed into whatever page asked for them, which
is the entire mechanism of every phishing attack that has ever worked — a convincing copy of the sign-in
screen collects the password, asks for the code, and replays both within the thirty seconds the code is
good for. TOTP raises the cost of that from "collect and use later" to "collect and use now", and
nothing more.

A passkey does not have that failure mode, and not because it is newer: the credential is **bound to an
origin by the browser**, and the browser will not offer it to a page served from anywhere else. There
is no step at which a person can be persuaded to hand it over, because there is no step at which they
hold it.

Milestone 5's settings dialog promised a password change, TOTP enrolment and a session list, and
shipped none of them; they sat behind a stub reading "Milestone 5" for eleven milestones. Closing that
stub is the occasion for this, not the reason: an account that can be signed into with a password alone
is the reason.

The complication is that this product has **two clients**. The browser is one. The other is the Electron
desktop app, which by [ADR 0039](0039-the-desktop-app-is-a-local-origin.md) serves the shell from an HTTP server
on loopback and proxies `/api` to the real server — which is what lets the server upgrade every desktop
client at once, and what makes the app's origin `http://127.0.0.1:<port>` rather than the deployment's.

## Options

### What a passkey counts as

1. **A second factor after a password.** Safe-sounding, and wrong. It would mean the password is still
   the thing being phished, with an extra step that a person will turn off the first time it is
   inconvenient.
2. **A first factor, on its own.** An assertion with user verification is two factors already: the
   authenticator is the thing you have, and the PIN, fingerprint or face that unlocked it is the thing
   you know or are. Asking for a TOTP code afterwards demands the same two facts twice.
3. **The only factor.** Not yet: this instance is invite-only and has no mail on the signup path, so
   there is no recovery flow. An account whose one passkey is on a lost laptop would be gone.

**Chosen: 2.** A passkey signs somebody in by itself, and does not go on to ask for TOTP even where the
account has it. The password stays as the recovery path, and removing the last passkey from an account
with no password is refused.

### Whether the authenticator names the account

1. **Ask for the address first**, then offer only that account's credentials. One more field to type,
   and it leaks which addresses have accounts here.
2. **Discoverable credentials**, and let the authenticator say who this is.

**Chosen: 2**, with `residentKey: "preferred"` rather than `"required"` — a security key with no room
left for a resident key can still be added as a _second_ way in to an account that already has one.

### The desktop app

This is the part with no good answer, so it is worth writing down what was actually checked.

1. **Just call `navigator.credentials.create` and see.** It does not work. Chromium's WebAuthn
   implementation needs an embedder to supply the UI and the platform bridge, and both live in
   `//chrome` rather than `//content`; Electron supplies neither. The tracking issue
   (electron/electron#24573) has been open since 2020 and was still being argued over on 14 August 2026,
   with no implementation on either side of it. There is no platform authenticator, and no security-key
   support either.
2. **A native module.** `@electron-webauthn/native` and `electron-webauthn-mac` exist and do the work
   through the OS APIs directly — Windows Hello via `webauthn.dll`, `AuthenticationServices` on macOS.
   This would work, and it is not small: a native dependency per platform, in an app that currently
   builds a Windows installer from a Linux box with only Docker, and a second thing to keep signed.
3. **Register the deployment's RP ID from the desktop app anyway.** The Win32 API lets a caller state
   the RP ID and origin, and does not check that the caller owns the domain — that check is the
   _browser's_ job, and a native app is not a browser. So the app could mint credentials
   indistinguishable from the browser's. It could, and it should not: the value of a passkey is that
   nothing outside the origin can produce one, and an application that quietly claims an origin it is
   not served from is precisely the thing the binding exists to prevent. Doing it to ourselves does not
   make it a different mechanism.
4. **Give the app its own RP ID (`127.0.0.1`) and its own credentials.** Technically fine — loopback is
   a secure context. Practically a trap: a passkey made in the app would not work in the browser and
   vice versa, the port moves between launches so the server would have to accept any loopback origin,
   and every account would end up with two sets of keys that look identical in a list and are not.
5. **Say so.** The app draws the passkey card, explains that it cannot offer a prompt, and offers the
   password. Existing passkeys are still listed and can still be removed from there, because they are
   the account's, not the client's.

**Chosen: 5**, with 2 as the way out if the desktop app becomes somebody's only client. This is the same
answer this codebase gave to SVG export in the render service: a refusal that says why is worth more
than a mechanism that half-works, and it costs nothing to replace later.

## Decision

- Public-key credentials, verified by `@simplewebauthn/server`, in `packages/server/src/auth/passkeys.ts`.
  One row per authenticator (`webauthn_credential`), one row per outstanding challenge
  (`webauthn_challenge`), single-use and deleted whether or not the answer verifies.
- **The relying party is `PUBLIC_ORIGIN`.** Its host is the RP ID and its origin is the only one
  accepted. There is no list of alternates and no wildcard.
- A passkey is a first factor and does not chain into TOTP. **User verification is required to sign in
  and only preferred to register**, which is what makes that safe: an authenticator that reports no
  more than "somebody touched me" has proved possession and nothing else, so it can be _added_ as a
  second way in to an account that already has one and can never be the whole of a sign-in. Removing
  the last passkey from an account with no password is refused.
- `GET /api/auth/passkeys/support` is public, and the client combines it with what it knows about
  itself. Two ends can each say no, for their own reason; the client's answer is shown when both do,
  because "this app cannot" is more use to a reader than "this address cannot".
- The signature counter is stored and checked. A synced passkey reports zero forever and is exempt,
  which is not a hole to plug: a credential that exists in three places by design cannot count for all
  of them.
- Alongside this, and for the same reason — they were the same stub — the account panel gained a
  password change (which revokes every other session), TOTP enrolment, and a device list.

## Consequences

- A person who adds a passkey in a browser and then opens the desktop app signs in with their password
  there. The app explains this rather than showing a button that fails.
- Moving a deployment to a different hostname invalidates every passkey on it. This is inherent to
  WebAuthn and is worth knowing before the move rather than after: everyone falls back to a password,
  and re-enrols.
- `PUBLIC_ORIGIN` is now load-bearing for authentication, not only for links. A deployment that sets it
  wrongly gets passkeys that cannot be used, with a browser-side error that does not name the cause. The
  support route is what makes that visible.
- An instance served over plain HTTP on a non-loopback address cannot offer passkeys at all, and says
  so in the settings panel rather than failing at the prompt.
