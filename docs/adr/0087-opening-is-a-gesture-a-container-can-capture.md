# ADR 0087 — Opening is a gesture, and a container can capture it

- **Status:** superseded by [0028](0028-opening-is-a-gesture-and-an-application-captures-its-subtree.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-28
- **Supersedes:** [ADR 0060](0060-a-container-captures-its-subtrees-search.md) (the same claim, made
  about search alone)
- **Follows:** [ADR 0059](0059-search-is-a-question-a-container-answers.md) (the `reveal` seam this
  reuses), [ADR 0028](0028-structural-is-about-the-gesture.md) (a claim about what a gesture means,
  not about what exists), [ADR 0064](0064-a-hit-row-says-what-the-reader-cannot-see.md) (the other
  reader of the flag)

## Context

ADR 0060 was right about one sentence and wrong about its scope. The sentence: a RocketChat server, a
mail account and a calendar are **applications over their own subtree**, so the thing inside one that
somebody clicked on is a place _in_ the application, and opening it alone gives them a message with no
room around it, a mail with nothing to reply with, an appointment with no week around it.

The scope: it said so of **search hits only**. The flag was called `searchCapture`, it was resolved in
`openSearchHit`, and it was "ignored by a link, an embed, a sidebar double-click and `ui.open`".

Every one of those exclusions except the sidebar has since turned out to be the same failure.

- An **embedded** event in a document — the case a reader hits most often, because embedding an
  appointment in a page of notes is what the embed is for — opens the appointment on its own. The
  calendar knew how to go to that day and could not be asked.
- A **reference** followed out of a document, a chip in the agent's transcript, a "go to the message
  this came from" button: each is a container id and a click, and each landed in a bare tab.
- A **notification's** action, and a `/c/:id` link pasted into a chat window, likewise.
- `ui.open` is how a plugin does all of the above, and it was the exclusion that made the other three
  unfixable from a plugin's side.

What these have in common is that they are **programmatic navigation**: nothing in the interface was
pointing at the container as a container. Something on screen referred to a thing, a person clicked
the reference, and the product had to decide where that lands. That is precisely the question capture
already had a right answer to.

What is _not_ in common is the sidebar, and one other gesture: a container dragged out of the tree
into a pane. There a person is pointing at one specific row, in the one place in the product that
shows where everything actually lives, and saying "that one". Answering with the application three
levels above it would make the tree lie about itself.

So capture was never about search. It was about **which gesture** this is (ADR 0028) — and search was
just the first gesture to be asked.

## Options

**Leave it to each call site.** Every caller decides whether to resolve an application first. This is
what existed, arrived at by omission rather than by choice, and it is why an embedded event and a
search hit on the same event behaved differently. Capture resolution is a walk plus a rule about
outermost-versus-nearest; restated at fifteen call sites it would be wrong at some of them, and the
ones it was wrong at would be the ones nobody thought about.

**Make it a property of the type, and let plugins ask for it.** A `navigable` method on
`ContainerTypeImpl`: "given this descendant, what should open?" More general, and it asks the wrong
component at the wrong time — resolution happens before anything about the target type is loaded, so
answering would mean loading a plugin in order to ask it a question about navigation. This was
rejected in ADR 0060 for the same reason and the reason has not changed.

**Resolve in the one door, and name the exception.** Chosen. `openContainer` already is the shell's
single door — the palette, the start page, a notification, a sidebar row, a deep link and `ui.open`
all arrive there — so the rule is applied once, by default, and the two gestures that mean something
else say so.

## Decision

**`openCapture: true` on the container type declaration** (renamed from `searchCapture`), in the
manifest, beside `structural` and `referencable`. It means: _this type is an application over
everything beneath it_.

**Capture is resolved in `openContainer`, for every open, by default.** Not in `openSearchHit`, which
is now an ordinary caller of it — the hit's only privilege is that it brings a `locator` and an
ancestry that came free with the query.

**A caller that means the container itself passes `exact`.** Three kinds of caller do:

- **The sidebar** — a row's click, its double-click, a favourite, and a container just created there.
  A tree that opens something other than the row you pointed at is a tree you cannot trust.
- **A container dragged into a pane or a tab strip.** These already went straight to the layout rather
  than through this door, so they get it for free; the point is that this is correct and not an
  oversight.
- **A plugin that _is_ the application**, putting one of its own insides out into a tab of its own:
  a chat client whose pane is too narrow to hold a list beside a conversation, a mailbox's "open in a
  tab", a calendar's "Open" on a chip. Without `exact` these resolve back to the view they were called
  from, which would be handed the thing it just said it could not show. `UiApi.open` therefore takes
  `{ exact }`, and about a dozen first-party call sites pass it — each one where the caller's own
  container is the application, or beneath it.

The default is capture rather than `exact`, and that is the half of this decision that matters: a new
call site added a year from now is programmatic navigation until somebody says otherwise, and it will
land where a person can act without anybody remembering this file.

**The resolution is unchanged from ADR 0060: outermost capturing ancestor, root-first.** A type that
captures claims to be an application over everything beneath it, so where two such claims nest the
outer one is the application and the inner one is a view inside it. A channel is not a smaller
RocketChat.

**Where the ancestry comes from is what generalising cost.** ADR 0060 walked `SearchHit.path`, which
the server populates so a result list can draw a breadcrumb without a query per hit — free, and
available only to search. Every other door has a container id and nothing else, so the shell walks up
itself with `loadAncestors`: a request per uncached level, landing in `containersById` for the rest of
the session, stopping at the first ancestor the reader may not see — which is the same suffix the
server's own path query cuts, arrived at from the other end. Two things keep it cheap:

- **It is skipped entirely where nothing captures.** `anythingCapturesOpen` is one question of the
  type registry the shell already holds, and on an instance with none of the four capturing plugins
  installed the answer is no and no walk happens.
- **The callers that matter have already paid.** An embed loads its own ancestry to caption itself; a
  search hit brings one; a sidebar row is `exact` and never asks.

**`reveal` is no longer a search member.** It moves to `ContainerNavigation` and takes a
`RevealTarget` — `{ containerId, type, title, path?, locator? }` — of which `ContainerSearchHit` is
now an extension. Nothing in any plugin's `reveal` had to change: every field they read was already
there. What changes is what the name means. `reveal` is **how a container is opened into**, and a
search panel is one of the two things that asks.

**The fallback is `exact`, and it has to be.** A `reveal` that answers `false` — a person the chat
client has no page for, a message the mirror never fetched — ends in the target being opened as
itself. Without `exact` that open would resolve to the same application, ask the same question, get
the same `false`, and go round for ever.

## Consequences

**What this makes easy.** An embedded appointment opens the calendar on its day. A reference to a
chat message opens the chat client at that message. A notification about a mail opens the mailbox.
None of those needed a plugin change: the four types that captured already implemented `reveal`, and
the behaviour they had written for search is the behaviour every other door now gets. A fifth type
opts in with one flag and one method, as before.

**A capturing container can be opened and then decline.** `reveal` returning `false` leaves the
application up _and_ opens the target beside it — two tabs where the reader asked for one. ADR 0060
accepted this for search, where it is rare; generalising makes it reachable from any chip or badge, so
the first-party sites where it was predictable (a person card in the chat client, a file under a
message, a mail attachment) pass `exact` instead. This is the sharpest edge of the design, and the
honest description of it is that the flag is a claim about a **subtree** while `reveal` is a decision
about **one container**, and nothing forces the two to agree.

**Opening costs a walk it did not.** Bounded at eight levels — a mirror's deepest path is about six —
so a capturing ancestor filed deeper than that is missed, silently and rarely. On an instance with no
capturing type the cost is one boolean.

**A search hit is no longer special**, which removes the thing that made this bug hard to see: the
same container reached two ways used to behave two ways, and the difference was in a file called
`navigate.ts` under `components/search/`.

**What would have to change to reverse it.** Take the resolution back out of `openContainer` and put
it in `openSearchHit`, delete `exact` from `OpenOptions` and `UiApi.open`, and the product is back at
ADR 0060 — including its bug.
