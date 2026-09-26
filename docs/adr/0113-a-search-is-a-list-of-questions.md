# 0113 — A search is a list of questions

- **Status:** superseded by [0059](0059-ctrl-f-asks-the-open-container-a-list-of-questions.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-03
- **Amends:** [0059](0059-search-is-a-question-a-container-answers.md) (the seam it adds two members
  to), [0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md) (the upstream half is now per
  scope)
- **Follows:** [0064](0064-a-hit-row-says-what-the-reader-cannot-see.md) (what a row is for),
  [0088](0088-a-search-finds-the-page-and-lands-on-the-words.md) (a hit carries the words)
- **Proposal:** [search where you are](../proposals/search-where-you-are.md)

## Context

`Ctrl+F` inside a container asked **one** container about one query, and one fork decided who
answered it:

```
if (!(await fromPlugin(mine, request))) {
    await fromPlatform(mine, request);
    if (!more) await fromUpstream(mine, request);
}
```

That is right for a document, a PDF and a table, whose whole content is the container. It is wrong for
every mirror, and wrong in three ways at once.

**A mail account is one container holding four thousand mails.** The mail open in the reading pane
ranked exactly as one from a folder nobody has opened this year, and the five occurrences inside its
body were a single row saying _this mail matched_ — because the index holds one `search_document` row
per container, so that is the most it can ever say about a mail.

**A chat server is one container holding every room.** `#backlog` being on screen had no bearing on
the order. The only thing in the product that knew which room was open was a hit **row**
(`ChatHitRow`, reading `ctx.view.ref("selected")`), and it spent that knowledge on shortening a
breadcrumb.

**A wiki page's panel was good at the whole wiki and useless about the page.** Its scope is the page,
so the index answered with one row about the page itself; the wiki was then asked upstream and
answered about every other page there is.

None of the three could be fixed by implementing `search`, because implementing `search` **replaces**
the index — and with it the type and date filters, and the upstream half, which lives in the `else`.
So all three implemented `searchUpstream` only, and none of them could ever say _where inside me_.

## Decision

**The type says which containers to ask about, and each one is asked separately.**

```ts
searchContext?(ctx): SearchScope[] | undefined;

interface SearchScope {
    containerId: string;
    label: string;
    answeredHere?: boolean; // this plugin's `search` answers it; the index is not asked
    upstream?: boolean; // and ask this container's upstream too (ADR 0062)
}
```

Nearest first. Each scope is a **section** of the one list, with its own request, its own paging and
its own upstream, and each is answered by the plugin, the index or the mirror according to what the
scope declared. `ContainerSearchRequest` gains `scope` — the container being asked about — so a
provider called several times knows which of its own questions this is.

**The default is what happens now.** A type that says nothing gets one scope: the panel's own
container, `answeredHere` if it has a `search`, `upstream` if it has a `searchUpstream` and is not
answering itself. One section is drawn with no heading and the scroller's own sentinel, which is this
panel exactly as it was — so the change landed as a refactor with the existing suite as its oracle.

**Every scope is an ordinary question.** `GET /api/search?container=<id>` is what the server and the
offline PGlite store already answer, and `containers.searchUpstream` already takes the container to
ask about. **No protocol change, no server change, no cache key change** — what was one request is
now two or three, run in parallel and aborted together, with the list capped at four scopes because
each one is a request.

**A section never lists the container it is about.** `?container=<id>` answers with the subtree _and
its root_, so a room whose own name matched came back inside its own section: a heading reading
"Rollback plan for 4.2" over a row reading "Rollback plan for 4.2", which is the panel answering a
question with the question. The index's half drops that row; a provider's places inside the scope are
the point of the section and stay, and an upstream hit names the searched container because the thing
it found has no container here at all.

**A row is told whether its section was claimed**, which is what makes `HitLocation.here` true for a
hit that names something _inside_ the scope rather than the scope itself. A conversation's matches are
matches in its messages, so without it every row printed the mail's subject — and a mail's subject
lives on the conversation above it, so what it actually printed was "(no subject)", five times.

**Overlap is expected and the nearer section keeps the hit.** The mail is in the folder is in the
account. Two claims: a hit's own id, and its container — and a section that found places _inside_
something also claims that container, so the folder below cannot list the conversation again as one
row saying it matched. Which hits a section keeps is recomputed from every section's raw answer
whenever any of them changes, because they answer in whatever order the network chooses and the order
of the list must not depend on that.

**A view paints its own matches.**

```ts
markHits?(ctx, { query, hits, active }): void;
```

Dispatched through the `viewKey` → instance registry that `reveal` uses, called whenever the results
or the cursor change, and called with an empty list to clear — which is the only teardown there is.
`reveal` still means _take me there_; this is the standing highlight while the query lives. It is the
plugin's for the reason `reveal` is: the shell does not know where in a rendered mail the words are,
and must not reach into a tree somebody else's renderer owns to find out.

**`@note/ui/lib/find-text` is a library, not a mechanism.** It walks a drawn subtree into collapsed
text with a map back to the nodes, so an offset becomes a `Range`. Three plugins would otherwise write
that walker and a plugin may never import another; a type whose matches are not text — a page of a
PDF, a cell in a grid — ignores it. Painting is the CSS Custom Highlight API, styled once in
`@note/ui/base.css` beside the snippet's `<mark>`: that sheet is adopted into every plugin's shadow
root, and a highlight is styled from the tree its text is in.

### What each type says now

| type                    | scopes, nearest first                            | claimed          | upstream                |
| ----------------------- | ------------------------------------------------ | ---------------- | ----------------------- |
| mail account            | the open conversation → its folder → the account | the conversation | the folder, the account |
| mail folder             | the open conversation → the folder               | the conversation | the folder              |
| mail thread, mail       | itself                                           | itself           | —                       |
| rocketchat server/group | the open room → the server                       | —                | the room, the server    |
| mediawiki page          | itself                                           | itself           | itself                  |
| document                | itself, and its blocks when it has any           | itself (source)  | —                       |
| everything else         | itself (the default)                             | as before        | as before               |

Asking a **room's** upstream before the server's is not only the right order, it is the deeper answer:
a chat search in one room is one request that returns a whole page, where the server's fans out over a
dozen rooms and takes ten hits from each; an IMAP `SEARCH` in one mailbox is one round trip where the
account's walks every mailbox. The same thing found by both sections is one row, because an upstream
hit's id is its mailbox and uid, or its message id.

## What this does not do

- **No fallback for a browser without `CSS.highlights`.** The proposal offered one that wraps matches
  in `<mark>`; that means inserting elements into a tree a renderer owns and is how a highlight
  survives into the next patch as a stray element. Such a browser gets the list and the scroll, which
  is the part that cannot be done any other way.
- **A mail drawn as its original HTML _is_ searched in**, which this section said it was not, for one
  day. The frame carries `allow-same-origin` — `MailHtmlView.vue` explains why, and why it is not a
  hole without `allow-scripts` — so the page around it can read that document, and the only real
  consequences are that a message hands over a **list** of trees rather than one, that ranges are
  grouped by the document they live in before the registry is asked to paint them, and that the
  `::highlight()` rule is restated inside the frame's own stylesheet, since a highlight is styled by
  the document the words are in.
- **The global palette does not take scopes.** `Mod+K` from inside a room could prefer that room; it
  is a question about the whole instance and the change would be a different decision from this one.
- **A section is a heading over a ranked list, not a complete set.** Paging is per section, so a
  section is finished only when the next has begun, and only a claimed section can honestly be counted.

## Consequences

- A perfect match three folders away sits below a mediocre one in the room on screen. That is what
  "prefer the open chat" asks for, and the section headings are what keep it legible rather than
  mysterious.
- Two or three index requests per run instead of one, debounced and aborted as before.
- Results now depend on what is open, so the same query in two panes on one container can differ. The
  headings say which place each section is about, which a bare re-ranking would have hidden.
- The filters are offered whenever **one** section is the index's, rather than being switched off
  whole-panel by a type having a `search`. In a mail account the places inside the open mail ignore a
  type filter and the four thousand mails under it do not, and the answer for the panel is the second.
