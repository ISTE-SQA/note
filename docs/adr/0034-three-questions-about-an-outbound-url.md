# 34. Three questions about an outbound URL

Status: accepted

## Context

A plugin service runs **inside** the network the deployment runs in and takes its instructions from
outside it. The addresses it is asked to fetch come from three different places, and until now three
of the four services in this repository treated them as one thing — which is to say, did not check
them at all.

The mail service was the worst of it. `loadImages` took its URLs from the RPC payload, which the
platform types as `unknown` and forwards verbatim, because what a plugin's arguments mean is the
plugin's business. It filtered on `^https?://`, then called `fetch` with `redirect: "follow"`. So
"load this mail's pictures" was in fact "make the mail service issue a GET to any address you name,
following redirects", available to any approved account with a mailbox of its own. The MediaWiki
service had a quieter version of the same shape: `downloadFile` fetched the URL the wiki's own API
named for an upload, **with the wiki's credentials on the request**, so a wiki somebody pointed a
mirror at could have this service hand its authorisation header to a third party.

The literature service had the right guard — resolve the hostname, refuse private ranges, re-check
every redirect hop — and nothing shared it.

The obvious repair is to lift that guard into the SDK and apply it everywhere. It is also wrong,
because it would break the product: an instance mirroring the university's _internal_ wiki has
configured a private address on purpose, and "refuse private addresses" refuses the feature.

## Decision

There are three questions, not one, and which one applies depends on **where the URL came from**.

**1. It came from content — `assertPublicUrl` / `safePublicFetch`.**
A remote image in somebody's mail, a link in a bibliography entry. Nothing about content is trusted,
so the answer is public addresses only, enforced against what the hostname _resolves to_ rather than
how it is spelled, and re-checked on every redirect hop — a public host answering
`302 http://169.254.169.254/` is otherwise all it takes to undo the check on the first one.

**2. It came from the configured host's own answer — `assertSameOrigin`.**
The file path a MediaWiki API names. These must not be held to rule 1, because the configured host is
legitimately private. They are held to the origin the operator actually configured: a file lives on
the wiki it belongs to, and anywhere else is not a file.

**3. It is the configured host itself — `assertAllowedHost`.**
The wiki's address, the chat server's. Any approved account can create such a container, so any
approved account chooses an address the service will then dial. Refusing private addresses is the
wrong control; the right one is an operator's allowlist (`MEDIAWIKI_ALLOWED_HOSTS`,
`ROCKETCHAT_ALLOWED_HOSTS`), empty by default so nothing existing breaks.

All three live in `@note/plugin-sdk-server/outbound`, so a fourth service gets them by importing
rather than by remembering.

A fourth rule follows from the first three and is worth stating: **a URL that arrived in a payload is
not evidence that it exists.** `loadImages` now reads the candidate set out of the message's own
stored HTML and intersects the request against it. The request may narrow what is fetched; it may
never widen it.

## Consequences

- A plugin service that fetches anything must say which of the three questions it is asking. There is
  no default, and that is the point — the mail service's bug was a call site that had never been asked.
- Neither rule 1 nor rule 2 closes DNS rebinding: the name is resolved by the guard and resolved again
  by `fetch`, and a record with a one-second TTL can differ between them. Closing it needs a custom
  agent that dials the address already checked. Recorded in `docs/STATUS.md` rather than fixed.
- The allowlists default to empty, so an instance that has not thought about rule 3 keeps working
  exactly as it did. That is a deliberate choice about upgrades, not a judgement that empty is right:
  a deployment reachable by a whole university should set them.
