# ADR 0060 — A container can capture its subtree's search results

- **Status:** superseded by [0028](0028-opening-is-a-gesture-and-an-application-captures-its-subtree.md), which absorbed it on 2026-09-26; before that superseded by [ADR 0087](0087-opening-is-a-gesture-a-container-can-capture.md) (2026-08-28)
  — the claim was right and the scope was not: capture is a property of the gesture of _opening_, not
  of search, and the flag is now `openCapture`
- **Date:** 2026-08-24
- **Follows:** [ADR 0059](0059-search-is-a-question-a-container-answers.md) (the reveal seam this
  reuses), [ADR 0023](0023-a-mirror-lists-by-itself-and-fetches-when-asked.md) (a room is a place you
  read, not a folder of rows), [ADR 0028](0028-structural-is-about-the-gesture.md) (a claim about what
  a gesture means, not about what exists)

## Context

Search finds a RocketChat message. Clicking it opens the message: one mirrored container, on its own,
with no room around it, no history above it and no composer below it. That is technically what was
found and it is not what anybody meant. The thing that knows how to show a message is the RocketChat
client — the room list, the conversation, the scroll position — and the message is a place _in_ it.

The same is true of mail (a message means a folder, a list and a reading pane), of the library (a
citation means the record it belongs to) and of anything else that is an application over its own
subtree rather than a folder of independently interesting things.

Two constraints keep this from being "open the parent instead".

**A message opened some other way is still a message.** A RocketChat message is `referencable`: a
document embeds one, a link points at one, and both must resolve to the message. Whatever this is, it
cannot be a property of the type that changes what the type _is_.

**Capture must not narrow what search covers.** Opening a channel directly and pressing `Ctrl+F`
searches that channel — the panel is scoped to the container the view holds (ADR 0059), and a server
that captures its subtree's _results_ has said nothing about that. The two questions are orthogonal
and conflating them would make a captured subtree unsearchable from the inside.

## Options

**Resolve to the nearest capturing ancestor.** The obvious walk, and it gives the wrong answer here: a
message's ancestry is `… / server / group / channel / message`, so if both the server and the channel
capture, the nearest is the channel. "Open the main RocketChat UI" means the server.

**A function on the type: "given this descendant, what should open?"** More general, and it asks the
wrong component at the wrong time. The palette must resolve a hit before deciding what to open, and at
that moment no plugin owning that type need be loaded — resolution would have to load one in order to
ask it a question about navigation. A flag in the manifest is answerable from the registry the shell
already has.

**A route or a deep link per type.** Every plugin invents a URL grammar for its own insides, and the
shell learns to parse each. The product already has one identifier for a place, and it is a container id.

**A boolean on the type declaration, resolved outermost-first, delivered through `reveal`.** Chosen.

## Decision

**`searchCapture: true` on the container type declaration**, in the manifest, beside `structural` and
`referencable`.

**Resolution walks `SearchHit.path` root-first and takes the outermost capturing ancestor.** The path
is already populated root-first so the UI can show a breadcrumb without a query per hit
(`packages/server/src/search/service.ts` → `paths`), so this costs nothing and needs no round trip.

Outermost rather than nearest, and the reason is what the flag means: a type that captures is claiming
to be _an application over everything beneath it_. Where two such claims nest, the outer one is the
application and the inner one is a view inside it. A channel is not a smaller RocketChat; it is a room
in this one.

**Capture applies to search navigation and to nothing else.** It is honoured by
`openContainer(id, { via: "search" })` — the shell's single door
(`packages/client/src/components/search/navigate.ts`) — and ignored by a link, an embed, a sidebar
double-click and `ui.open`. This is why it is a property of the _gesture_, in ADR 0028's sense: the
same container, reached two ways, means two different things.

**The capturing container is opened and then handed the hit through ADR 0059's `reveal`.** Capture and
reveal are one mechanism, not two: `reveal` already means "show me this place inside you", and a
capturing ancestor being asked to show a descendant is the same sentence. A reveal whose instance has
not mounted yet is queued against its `viewKey` and delivered when `ContainerHost` registers it —
opening a tab and asking it to scroll are not simultaneous, and the request must survive the gap.

**A type that captures must implement `reveal`.** Capture without it is strictly worse than no
capture: it opens the client and shows nothing, having thrown away the container the user clicked on.
`packages/server/test/manifests.test.ts` fails a declaration that captures without a frontend that can
answer, alongside the check that already fails an unclassified capability.

## Consequences

**What this makes easy.** A search hit lands where a person can act on it, from any surface — the
palette, the start page, a container's own panel — because all three go through the one door. Mail,
RocketChat and the library each become a real destination for a search result with one flag and one
method. Scoped search inside a captured subtree keeps working unchanged, which is what makes the
feature safe to turn on per type.

**What it costs.** A hit's clickable target is no longer its `containerId`, so anything that reasons
about "what will this open" has to resolve first — one shared helper, and a bug if it is ever
open-coded. Resolution depends on `path` being complete: a hit whose ancestry the ACL trimmed resolves
to whatever is visible, which is the correct answer but not always the expected one.

**What would have to change to reverse it.** Delete the flag and the resolution step. Nothing else
knows about capture: `reveal` predates it and is used by containers that do not capture at all.
