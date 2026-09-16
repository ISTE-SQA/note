# ADR 0177 — A link to a container is drawn as a badge, in the editor too

- Status: accepted
- Date: 2026-09-16
- Follows: [ADR 0176](0176-a-document-makes-references-again.md) — the reference is back in a document;
  [ADR 0025](0025-an-unsent-message-is-a-container.md) — an embed leaves the building as a link
- Changes: what `editor/live-preview.ts` draws for a `Link` node whose href is this instance's `/c/<id>`

## Context

ADR 0176 restored the badge and the gesture that makes one, on the belief that the report behind
ADR 0159 — "the badge did not work in documents" — had never been reduced to a reproduction. The
report was then restated, and it was not about badges at all:

> I have links (underlined text) that go to some container in the system. I do not want that. I want
> these badges instead.

So the original complaint was the **opposite** of what ADR 0159 implemented. The user was seeing
underlined links where a badge belonged; ADR 0159 read that as "the badge is broken", removed the
badge, and drew stored references as links as well — which produced more of exactly the thing being
complained about. ADR 0176 undid that, but it did not touch the links themselves.

Where they come from is not one place, and that is the point:

- **A `/c/` URL pasted out of the address bar**, written as `[Some page](/c/019ff…)`.
- **A mirrored message.** An embed cannot leave the building — `!embed[…]` means nothing to
  RocketChat or Outlook — so what is sent is a link (ADR 0025), and what comes back through the mirror
  has a link where the embed was.
- **The agent**, for the day ADR 0159 stood: it was told to write `[title](/c/<id>)` into documents
  instead of `{mode=link}`, and did.

`render/nodes.ts` has drawn these as badges since the day it learnt about `/c/`, with the reasoning
written out at `containerIdOfLink`. The **editor** never did: `live-preview.ts` gives every `Link`
node the `cm-note-link` class and stops there. So the same page was a badge when read — in a chat
answer, a mail body, an export, an `embed` render — and an underline when edited, and the page a
person spends their time in is the editor.

## Decision

1. **A `Link` whose href is this instance's `/c/<id>` is replaced by the reference widget**, the same
   `EmbedWidget` an `!embed[…]{mode=link}` gets, asking the shell for its `reference` render mode.
   One badge, drawn in one place, whichever spelling the source uses.
2. **Always a reference, never a block card.** This is the one place the editor deliberately differs
   from `render/nodes.ts`, where a link alone in a paragraph becomes a full embed. A page holding a
   lone link to _itself_ would mount itself for ever, and unlike `!embed[…]` — which `canEmbed` is
   asked about before it is ever written — a link can be typed, pasted, or arrive in a mirrored
   message with nobody to ask. A badge mounts nothing and may therefore point anywhere, which is
   exactly the licence §7.1 gives the reference.
3. **The source comes back on the line being edited**, like a picture's and an emoji's and unlike an
   embed's. A link has a label somebody wrote and may want to change; `!embed[…]{mode=link}` is a uuid
   nobody types. `lineIsActive` already draws that line, and a paragraph reveals whole.
4. **`containerIdOfLink` moves to `src/container-link.ts`**, a module with no imports. Both renderers
   need the rule and they cannot share a file: `render/nodes.ts` imports Vue and two components, and
   `editor/live-preview.ts` is the editor's hot path, compiled into every plugin that has a composer.
5. **Nothing is rewritten in any document.** A link stays a link in the source and is drawn as a
   badge, exactly as ADR 0176 left stored references alone. The source is one edit away from either
   spelling.

## Consequences

- Every road a container reference travels now ends in the same badge: the drop gesture, `/reference`,
  the agent's `{mode=link}`, a pasted `/c/` link, and a mirrored message quoting one back.
- The pages the agent wrote during ADR 0159's day need no migration. They are full of
  `[title](/c/<id>)`, and every one of them now draws as the badge it should have been.
- An external link, and a link to another instance's `/c/`, are untouched and still underlined. That
  is asserted, because the rule is easy to widen by accident.
- **Not fixed here, and worth somebody's time: a bare URL is invisible in the editor.** `HIDDEN_MARKS`
  hides `URL` nodes, and a bare URL that GFM linkifies is a link whose entire visible content _is_ the
  URL — so `Bare https://example.com/x here.` renders as `Bare  here.`, a gap with nothing in it.
  Measured on 2026-09-16 on `b4ad7309d`, before this change, for container URLs and external ones
  alike. It is a general live-preview defect rather than a container one, and fixing it means deciding
  what a bare URL should render as, so it is reported rather than folded in.
