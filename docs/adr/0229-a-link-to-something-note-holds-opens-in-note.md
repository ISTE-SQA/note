# 0229 — A link to something Note holds opens in Note

- **Status:** accepted
- **Date:** 2026-10-13
- **Related:** [0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md), [0176](0176-a-reference-to-a-container-is-a-badge-however-written.md)

## Context

Reported on 2026-10-13: "wiki links should be opened internally (determine based on the URL if this is
available) — same goes for mailto link handling, this should result in a new mail".

Every surface drew its links as `<a target="_blank">` and every host sent them out: the browser opened a
tab, the desktop app and the Android WebView handed them to the operating system. A link to a page of a
wiki this account mirrors left Note to show a page Note already had. A `mailto:` left it for a mail
client that is, for most people using Note, not the one they use.

Only links to `/c/<id>` were recognised (ADR 0176), and only by the markdown renderer. The wiki plugin
opened its own links in place, but only inside a rendered wiki page, only for pages already mirrored,
and only in the one URL shape it writes.

## Decision

**One click listener on the document decides, and the container types that know the addresses answer.**

- A container type may declare `links` (`LinkHandler` in `@note/plugin-api`): `claims(container)`, the
  link prefixes an instance answers for, read from its row alone — a wiki's origin, `mailto:` for a mail
  account — and `open(url, ctx)`, which opens one, headless, and answers the container to show.
- The shell (`state/links.ts`) reads the claims of every instance ahead of time, because the decision
  to keep a click has to be made **during** the click: a listener that awaited a lookup before calling
  `preventDefault` would find the browser already gone. It listens on the way back up, so a plugin that
  handled its own click (a wiki page's links) is left alone, and it ignores a click with a modifier,
  which asks for the browser's own behaviour.
- A claimant that cannot open the link after all — a page the wiki does not have, an address that is
  not an article — hands it to the browser as though nothing had been in the way. `data-note-external`
  on an anchor means it is meant to leave ("Open on the wiki").
- Links that never were anchors are made into one: the mail frame already repeated its clicks on an
  anchor in the page, and the editor's Ctrl-click now does the same instead of calling `window.open`.

The wiki reads MediaWiki's three spellings of an article (`/index.php/T`, `/wiki/T`, `?title=T`),
opens a page that is already mirrored, and otherwise mirrors it by title (ADR 0062). A mail account
turns a `mailto:` (RFC 6068) into an addressed draft with its subject and body, and opens it; nothing
is sent. With several accounts, the most recently changed one is asked first.

## Consequences

- No host changes: the click is kept before navigation, so the desktop and Android hosts never see it.
- A wiki connected since the claims were last read is not recognised until they are read again — on
  plugin load, on sign-in, and at most a minute after any click.
- A `bcc` in a `mailto:` is dropped, because a draft here has no blind copy.

## History

- 2026-10-13: written.
