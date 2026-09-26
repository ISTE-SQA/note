# 0033 — Signing in is a setting, not a shape

- **Status:** superseded by [0010](0010-an-account-is-a-container-and-its-secrets-are-not.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-18

## Context

Three plugins hold a credential for somebody else's server: mail, RocketChat and MediaWiki. All three
were written the same way, and the way was "a username and a password, and the plugin knows what to do
with them". That is a shape, not a setting: it says which two boxes the account dialog draws, and it
says the plugin has exactly one idea of what signing in means.

Two things broke on it.

**A wiki behind single sign-on has no password to give.** `wiki.example.org` is the case
that started this. It denies anonymous reading, and its login form belongs to PluggableAuth — measured:
`action=clientlogin` with a username and password answers `status: REDIRECT` to the university's own
provider, which a mirror cannot follow. What it does accept is a **bot password**, because MediaWiki
checks those itself before the login form's owner is involved. So the credential that works is not the
one the dialog was asking for, and no amount of retyping the password reaches it.

**The dialog could not have asked for the right one anyway.** A form generated from a `configSchema`
draws every property it finds, always. A type that wanted to offer two ways in would have to show the
boxes for both at once and mark none of them required, since either half is optional depending on a
choice the schema had no way to express.

Underneath both: RocketChat's manifest had promised "password or personal access token" since it was
written, and a token pasted into that box was sent to `/api/v1/login` as a password and refused.

## Decision

**A container type that authenticates declares `auth` as an ordinary enum property, and the dialog
shows only the credentials that choice needs.**

Two annotations in the schema carry it, both in `x-` space so the schema stays a schema:

- `x-note-enum-labels` — human labels for enum values, because `botPassword` is a good thing to store
  and a poor thing to offer somebody.
- `x-note-visible-when: { field, equals }` — this property is drawn only when another has one of these
  values. A hidden field is not validated, and **its stored value is left exactly as it was**: the same
  promise unsupported fields already had, so switching methods back and forth loses nothing.

`none` is a legal method wherever anonymous access is a real thing (it is the wiki's default), and
`auth` is an ordinary config property, so it is changeable afterwards through the same `Configure…`
that everything else goes through. A site that predates the field infers its method from what it has
stored, so nothing that worked before this stops working.

The methods offered are the ones the far end actually accepts from a program:

| Plugin     | Methods                                                                                      |
| ---------- | -------------------------------------------------------------------------------------------- |
| MediaWiki  | `none`, `botPassword` (`action=login`), `password` (`action=clientlogin`), `oauth2` (bearer) |
| RocketChat | `password`, `token` (a personal access token, sent as `/api/v1/login`'s `resume`)            |
| Mail       | password only — see below                                                                    |

**Mail is deliberately not given a second method.** The one worth having is XOAUTH2, and an access
token without the refresh half of the flow stops working an hour after it is pasted. Offering it would
be offering something that breaks over lunch. When the refresh flow exists, it is another `auth` value
and nothing else changes.

## Consequences

**A refusal has to name the fix, because the far end will not.** A wiki behind SSO answers a password
it never checked with "the supplied credentials could not be authenticated" — measured — which reads
as a typo and is not one. So the MediaWiki client asks `meta=authmanagerinfo` _after_ a login fails,
and says "this wiki has no password of its own to check" when that is the truth. Anonymous access to a
private wiki says what to go and make, by name. These strings are load-bearing; they are the
difference between a person fixing this and a person retyping a password all afternoon.

**The API is found rather than configured.** Somebody adding a wiki has an article URL, and the
relationship between an article path and `api.php` was decided years ago by whoever installed it. The
client derives candidates from the address and tries them, judging the _body_: `/wiki/api.php` on the
wiki above answers `200` with the wiki's own skin, so a discovery that read status codes would stop
there and report a working wiki as broken.

**`assert=user` goes on every signed-in request.** Without it a wiki answers a lapsed session by
describing what an anonymous reader can see, which on a private wiki is nothing — and a mirror reads
that as every page having been deleted. With it the wiki says `assertuserfailed`, which is actionable:
sign in again and repeat the call, once.

**A credential change re-mirrors immediately.** The wiki's settings fingerprint excluded secrets, so
correcting a password left `config` byte-for-byte identical and nothing happened for five minutes —
which is indistinguishable from the correction not having worked. The fingerprint now includes a
digest of the stored secrets' shape, never the values.

**A method with no username costs the client its idea of "you".** RocketChat's token account never
types a handle — the box is not drawn for it — and two things had been reading that box as the answer
to "whose messages are mine": the mirror's decision that an account is configured at all, and the
composer's ↑ correction. The first skipped every token account on every pass; the second silently
offered nothing. Identity now comes from the _session_ rather than from the credential: `whoami`, which
RocketChat answers with the login itself, mirrored onto the server container for the browser (D4). The
rule this leaves behind is the general one — **what a plugin knows about the account it signed in as
must come from the far end, because the credential is no longer guaranteed to spell it out.**

**What this does not do.** It does not make any of these plugins able to write upstream; MediaWiki has
no write path at all and this adds none. It does not federate identity — a credential is still per
account container, entered by a person, held by the platform (ADR 0010) and read by one service.
