# 0014 — A mirrored wiki page is a document, translated at mirror time

- **Status:** accepted
- **Date:** 2026-08-13

## Context

§7.8 mirrors a MediaWiki site into the tree, and says two things about what a page should be: it is
"rendered like a document (slightly different layout)", and it exists "so copy-paste into documents
works". The first build satisfied both by appearance and neither underneath. It stored the **raw
wikitext** in the page container's CRDT and rendered it with a renderer of this plugin's own: a
parser, a component per block, a stylesheet per element.

The container, meanwhile, declares `crdt: { schema: "document@1" }` — and that is not a label, it is
a contract about the _content_. Everything the platform derives without asking a plugin reads it that
way:

- `DocumentProjection` splits the text at its **markdown headings** into `document.section`
  containers (ADR 0011);
- the same projection produces the §5 text projection behind search and the agent;
- `ContentWriter` refuses to write anything else, which is the only way a plugin service can fill a
  container at all (ADR 0010);
- a document embedding the page renders it from that source.

Wikitext in that slot kept the shape of the promise and broke its meaning, visibly. `# Collect` is an
ordered-list item in wikitext and a level-one heading in markdown, so the _Export pipeline_ page's
subcontainers were `Collect`, `Render`, `Paginate` — three items of a numbered list — while its
actual sections (`Stages`, `Ordering`, `Comparison`) were nowhere. The search index held `'''` and
`{|`. And the "slightly different layout" had drifted into a different product: the plugin's tables,
which it drew itself, looked nothing like the tables in a document beside them.

## Decision

**The mirror translates.** `service/wikitext.ts` parses the wikitext and `service/markdown.ts`
serialises that AST as markdown, once per revision, in the service. What is stored is markdown, and
everything downstream — sections, search, the agent, an embed in somebody's notes, the clipboard — is
a document like any other.

The browser side follows from it: `WikiBody.vue` renders with `renderBlocks` from
`@note/editor-document` and adopts that package's stylesheet, so a wiki page is set with the same
type, spacing and code blocks as the document next to it. Two things stay this plugin's own, and only
two:

- **Tables.** The platform's markdown dialect has no table node — a table is a container there
  (`table@1`), and pipe syntax is the _import_ format that becomes one when pasted into a document.
  A read-only mirror may not create containers on a reader's behalf, so the mirror writes pipe rows
  and this plugin draws them. Copying that table into a document still produces a real table.
- **Links.** `[[Export pipeline]]` becomes a link to the page **on the wiki**, because the mirror
  cannot write a container id: the page linked to may not be mirrored yet, and resolving later would
  mean rewriting every page that mentions it. The view maps the URL back to a title and opens the
  container when it has one — so the link is truthful when copied out and local when clicked in.

**A `[[File:…]]` is mirrored as a File container** and embedded in the markdown. A plugin's page may
not fetch from another origin (`connect-src 'self'`, D9), so a linked image would be a broken image
in every reader's browser.

It lives in a **`Media` container under the site**, not under the page — which is the one place this
does _not_ copy the mail plugin, where an attachment belongs to the message it arrived with. A file
on MediaWiki is not part of an article: it has its own page in the `File:` namespace and any number
of articles embed the same upload. Putting it under whichever article was fetched first would mirror
the same bytes twice for two pages that use one diagram, and would say something about the wiki that
is not true. Containment is where a thing lives; an embed is a page pointing at it.

## Consequences

**Easy.** The page's sections are its sections. Search indexes prose. A picture on a wiki page can be
dragged into a document, and the file plugin — not this one — decides how to draw a PNG. The wiki's
renderer is now about 90 lines instead of three components and 300 lines of CSS, and a change to how
the product renders a heading changes both places at once.

**What does not survive the crossing**, stated rather than hidden: cell spans (a spanned cell becomes
itself plus the empty cells it covered, so the row keeps its width), definition lists (`; term` /
`: detail` becomes a bullet with a bold term — a heading per term would put every term in the page's
outline), and a table caption (an italic line above the table). Categories move out of the text into
the page container's config, where they are what they always were: filing, not prose.

**The wikitext is not kept beside it.** It is one request away on the wiki, which is where it is
written and where "Open on the wiki" goes, and a second copy in a second format is a second thing to
keep in step (§3: the mirror is one-way).

**A format change needs a re-mirror.** The update check compares revision ids, so pages already
mirrored keep whatever they were stored as until the wiki edits them. Clearing `config.revisionId` on
the page containers is the way to force it, and that is a development chore rather than a migration:
nothing in the product reads the old form, and a page that is still wikitext renders as wikitext-ish
prose until its next edit.

**To reverse it** — to store wikitext again — the page type has to stop declaring `document@1`, which
also gives up sections, the server-side text projection and the platform's ability to write the
container at all. That is the trade, and it is why the translation happens here.
