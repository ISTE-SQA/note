# 0034 — A plugin service asks one of three questions about every outbound URL

- **Status:** accepted
- **Date:** 2026-08-19
- **Related:** [0010](0010-an-account-is-a-container-and-its-secrets-are-not.md), [0073](0073-a-lookup-fills-the-gaps-and-a-title-is-a-question.md)

## Context

A plugin service runs **inside** the deployment's network and takes instructions from outside it. The
addresses it is asked to fetch come from different places, and most services treated them as one thing —
which is to say, did not check them. The mail service's `loadImages` took URLs from the RPC payload (which
the platform forwards verbatim as `unknown`), filtered on `^https?://` and fetched with
`redirect: "follow"`: any account with a mailbox could make the service GET any address. The MediaWiki
service fetched whatever URL the wiki's API named for an upload **with the wiki's credentials on the
request**, so a wiki could have it hand its authorisation header to a third party.

The obvious repair — refuse private addresses everywhere — breaks the product: an instance mirroring the
university's _internal_ wiki has configured a private address on purpose.

## Decision

**Which check applies depends on where the URL came from.** All three live in
`@note/plugin-sdk-server/outbound` (`packages/plugin-sdk-server/src/outbound.ts`), so a new service imports
them rather than remembering them.

1. **It came from content — `assertPublicUrl` / `safePublicFetch`.** A remote image in a mail, a link in a
   bibliography entry. Public addresses only, judged by what the hostname **resolves to**, not how it is
   spelled, and **re-checked on every redirect hop**: `safePublicFetch` follows redirects by hand
   (`redirect: "manual"`, at most five), because a public host answering `302 http://169.254.169.254/`
   undoes a check made only on the first hop.
2. **It came from the configured host's own answer — `assertSameOrigin`.** The file path a MediaWiki API
   names. Not held to rule 1, because the configured host is legitimately private; held to the origin the
   operator configured. A file lives on the wiki it belongs to.
3. **It is the configured host itself — `assertAllowedHost`.** A wiki's or chat server's address, chosen by
   whichever account created the container. The control is an operator allowlist
   (`MEDIAWIKI_ALLOWED_HOSTS`, `ROCKETCHAT_ALLOWED_HOSTS`, comma-separated, a leading `.` meaning "and its
   subdomains"). **Empty allows every host**, which is the default so nothing existing breaks.

**A URL that arrived in a payload is not evidence that it exists.** `loadImages` reads the candidate set
from the message's own stored HTML and intersects the request with it: a request may narrow what is
fetched, never widen it.

## Consequences

- A service that fetches anything must say which of the three questions it is asking. There is no
  default, and that is the point — the mail bug was a call site that had never been asked.
- **DNS rebinding is not closed.** The guard resolves the name and `fetch` resolves it again; a record with
  a one-second TTL can differ between them. Closing it needs an agent that dials the checked address.
  Recorded in `docs/STATUS.md`.
- Empty allowlists are a choice about upgrades, not a judgement that empty is right: a deployment
  reachable by a whole university should set them.
