# 0023 — A mirror lists by itself and fetches when asked

- **Status:** accepted
- **Date:** 2026-08-15

## Context

Three integrations mirror somebody else's system into the tree: mail (§7.6), RocketChat (§7.7) and
MediaWiki (§7.8). Two of them had settled into the same shape and one had not, and the difference
only became visible when somebody asked what each of them does to the server it points at.

**Chat was lazy and honest about it.** Adding a server reads the room _list_ — two requests — and no
messages at all. A room is read when somebody opens it, one page of fifty at a time, and scrolling up
asks for the page above. `config.lastSync` on the room container is the mark, and its absence means
"nobody has opened this", which is why a company RocketChat with a hundred rooms and six years of
history costs two requests to add.

**The wiki was not.** Its manifest said "nothing bulk-loads", its mirror said "never fetch
everything", and what it actually did on the first pass was fetch the wikitext of every page in the
window — up to the `pages` bound, 200 by default — and download every picture those pages embedded.
The comments were describing the _update check_, which is genuinely cheap: one listing request, then
text for the few pages whose revision id moved. On a wiki that has already been mirrored that is
exactly right. On a wiki that has not, "every page whose revision differs from what is stored" is
every page there is.

Two smaller things were wrong in the same area, and they are the same mistake seen from other angles:

- The `pages` setting was described as "the most recently edited this many" and implemented as
  `generator=allpages`, which enumerates **alphabetically**. `pages: 200` meant "everything up to
  Barometer", so a wiki whose activity was under S was mirrored once and never updated again.
- Paging a chat room backwards used the oldest _stored_ message as its cursor. Join and leave notices
  are deliberately not stored, so a page of nothing but notices moved the cursor nowhere and the next
  request asked for the same window — a stall that a reader experiences as "scrolling stops" and a
  server experiences as one request repeated.

Meanwhile the thing the eager wiki was accidentally providing is a real requirement. §7.8 asks for a
wiki mirrored "for agent access", and the agent can only read what is here: a wiki that is nothing but
rows in a tree is a wiki the agent cannot answer questions about. The same want exists for chat — "I
want this room searchable back to the beginning" — and there was no way to ask for it at all.

## Options

**Leave the wiki eager and fix the comments.** Cheapest, and defensible for a small internal wiki. It
does not survive the first large one: the bound that keeps it affordable is `pages`, and raising
`pages` to cover a real wiki is the same as asking for a download of it. It also makes the three
mirrors behave differently for no reason a user could predict.

**Make the wiki lazy like chat, and offer nothing else.** Correct as far as it goes, and it takes
away the agent access §7.8 asked for: no path would exist that mirrors a whole wiki, and the only way
to get one would be to open every page by hand.

**Make the wiki lazy, and add a per-site setting that mirrors everything on a timer.** Restores the
capability, and does it by putting the eager behaviour back behind a flag — a second code path
through every pass, doing the expensive thing forever rather than once.

**Make the wiki lazy, and let a person ask for the whole thing from the container's context menu.**
The expensive operation becomes an explicit, one-off, interruptible request against a named
container. It needs a way for a plugin to put an item in the shell's context menu, which the platform
did not have.

## Decision

**A mirror lists by itself and fetches when asked.** Both halves are the decision; neither works
alone.

_Listing_ is what a pass does on its own timer: what exists upstream, what it is called, and what
version it is at. For the wiki that is `generator=allpages` over ids and revision ids, sorted by last
edit — the window the setting always claimed — turned into a row per page with no content. For chat
it is `subscriptions.get`, which is what it already was.

_Fetching_ happens for one of three reasons, and never for a fourth:

1. **Somebody opened it.** A wiki page with no text fetches its own, once, with the pictures it
   embeds and none of its links — a page's links are other rows, and they fetch themselves when
   somebody goes there. A chat room opened for the first time asks for its newest page.
2. **It is already mirrored and it moved.** The update check, unchanged in spirit and now narrowed
   to pages that have text: a row nobody has read has nothing to be out of date.
3. **Somebody asked for all of it**, from the context menu.

The bulk actions are `dev.note.mediawiki`'s "Fetch every page's text" and "Fetch everything, with
files", and `dev.note.rocketchat`'s "Fetch the whole history" on one room. They share one shape,
which is `BulkJobs` in `@note/plugin-sdk-server`: one job per subject, a pace between upstream
requests (a second for the wiki, a second and a half per page of chat), a cancellation that takes
effect at the next pause, and a notification when it ends. They are resumable by construction,
because the work list is "what the containers say is missing" — a job that is stopped, fails, or dies
with the service leaves what it fetched fetched, and running it again carries on.

To put them in the menu, `containerTypeManifestSchema` gains `actions`: id, label, icon, an optional
confirmation, and the permission the platform checks. The shell draws them on the container's row and
calls the plugin's existing RPC route with the action's id. The platform does not know what any of
them mean, which is the same contract as every other plugin RPC.

## Consequences

**What this makes easy.** Adding a wiki with forty thousand pages is now a listing and nothing else,
and the tree fills with rows the moment it lands. Reading one page costs one request. Both mirrors
now answer "what does this cost the server it points at?" the same way, and the answer is bounded in
every case: a pass is proportional to the _window_, not to the content behind it.

Asking for everything is now a thing a person does, with a confirmation, a pace, a progress trail in
the tree and a way to stop — which is a better answer than the old one even for somebody who wants
the whole wiki, because the old one gave it to them without asking, all at once, on connect.

**What this makes hard, and is therefore owed.**

- **The agent cannot read a page nobody has opened.** This is the real cost, and it is why the bulk
  actions exist rather than being a nicety. An instance that wants the wiki searchable must run
  "Fetch every page's text" once per site; nothing prompts for that yet. A `fetchAll` site setting
  that runs it after the first listing is the obvious follow-up, and was left out deliberately —
  see the third option above.
- **Search results lag the wiki by an open.** A page that exists as a row but has no text is not in
  the index. It is findable by title, which is how a mail attachment and an unfetched event behave
  too, and it becomes fully findable the moment somebody looks at it.
- **`filesAt` is a second mark on a page container.** "Fetch all the text" and "fetch the files too"
  are separate questions, so a page can be current in text and behind in pictures. Keeping the two
  in one field would mean re-reading every page of the wiki to find out which ones had a picture.
- **A page outside the recency window stops being update-checked.** It re-enters the moment it is
  edited, since editing is what makes a page recent — but a page edited while more than `pages`
  others were edited in the same five minutes waits for the next pass.
- **`MAX_SCAN` caps the listing at 5000 pages.** Beyond that the window is drawn from the first 5000
  titles alphabetically, which is the old bug at a higher threshold. A wiki that large wants
  `list=recentchanges` layered on top of the walk, and says so in `mediawiki.ts`.

Reversing the laziness means making the listing pass fetch what it lists, which is `readSite` in the
wiki mirror and nothing else; the `revisionId` / `latestRevisionId` pair is the seam. Reversing the
menu items means deleting `actions` from the manifest schema — nothing outside `ContainerRow.vue`
reads it, and a plugin that declares them against an older platform is simply drawn without them.
