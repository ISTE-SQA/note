# 0197 — A reply carries the thread, and folds it

- **Status:** accepted
- **Date:** 2026-09-17
- **Follows:** [ADR 0090](0090-a-mail-is-a-conversation-from-the-first-one.md),
  [ADR 0162](0162-a-mail-writes-in-what-html-can-show.md)

## Context

Every mail client quotes what it answers, in full, at the bottom of the reply. The third message of an
exchange therefore contains the second, which contains the first — and the reading pane drew all of it.
Two lines somebody wrote sat on top of a page and a half of what the reader had _just read on the same
screen_, because ADR 0090 draws the conversation itself: the quoted copy of message two is directly
above message two.

The list already knew this. `previewOf` skips quoted lines when it builds a row's snippet, on the
grounds that a preview made of the previous message is the one thing a preview must never be. The
reading pane had no equivalent.

## Decision

**The quoted trail of a reply is hidden, and a control is left where it starts.** `src/lib/quoted.ts`
holds both halves of it, because a mail is drawn two ways (`MailBody.vue`):

- **`foldQuotedHtml`** runs after `sanitiseMailHtml` on the sender's own document. It finds where the
  conversation starts, wraps everything from there to the end of the document, and hides it.
- **`splitQuoted`** does the same to the markdown a plain-text mail is drawn from, working backwards
  from the end over `>` lines and taking the attribution, header block and rule above them with it.

**Where the conversation starts is decided by three general rules**, in whichever fires earliest: an
**attribution line** (ends in a colon, opens with a date, says somebody wrote — eleven languages'
worth of verb, plus `-----Original Message-----`), a **block of quoted headers** (three or more of
`From:`/`Sent:`/`To:`/`Subject:`, which is the only structural thing an Outlook reply has — it
contains no `blockquote` at all), and a **`blockquote` at the very end** of the message.

A list of client-specific wrappers (`.gmail_quote`, `.moz-cite-prefix`, `blockquote[type=cite]`,
`#divRplyFwdMsg`, the Yahoo and Proton ones) is consulted first, but **nothing in it is load-bearing**,
and the test suite folds every client's shape a second time with that markup stripped out of the
fixture to keep it that way. This is not decoration: the list was written first, and it hid two faults
in the general rules — Gmail's attribution ends in a `<br>`, and German puts the name after the verb
("Am … schrieb Bob:") — so three of four real attribution lines matched nothing and folded only by
brand. A list of other people's class names rots; the rules under it must stand up alone.

Three things about the shape this takes:

1. **The state is the `hidden` attribute, set from outside the frame.** The mail's own document carries
   no `allow-scripts` and must not (`MailHtmlView.vue`), so the button inside it can be clicked but
   cannot act; the host hears the click through the same same-origin access the height measurement and
   the picture viewer already use. `hidden` rather than a class because `@note/ui/lib/find-text` skips
   it: a folded quote is out of the reader's `Ctrl+F` exactly as it is off the page, and a search that
   reported four matches nobody can see would be worse than one that reports the one they can.
2. **The fold climbs.** A quote is a _suffix_ of a document, not a subtree of it — Outlook's original
   body is a sibling of its header block — so each ancestor's following siblings are wrapped too.
3. **Nothing is deleted.** A quote is sometimes the only copy of a message this mailbox never received,
   and the words are still in the markdown the platform stores, indexes and lets the agent read. The
   fold is a rendering decision and nothing else touches it.

**What is deliberately not folded**: a message that is _nothing_ but quotes — a bare forward — keeps all
of it, since folding there leaves a mail that is one button. A `blockquote` in the middle of a message
is an ordinary quotation, not a trail, and the rule that would have caught it is the one that requires
it to be last.

## Consequences

- A reply opens as what somebody wrote. Measured on the three seeded shapes: a Gmail reply's frame is
  51px instead of 282, an Outlook one 79 instead of 332.
- The detection is a heuristic over markup written by clients nobody here controls, so it will
  occasionally miss. Missing folds a mail that was already readable; the guards above are what keep it
  from folding something that was not a quote, which is the failure worth avoiding.
- A mail whose attribution sits mid-paragraph, between `<br>`s, is not folded on the HTML path. That
  shape is what a plain-text mail looks like once converted, and the markdown path handles it — the
  same mail with a real HTML body is rare enough to leave.

## What was considered instead

**Matching the tail against the thread we already have.** Note holds the earlier messages (ADR 0090),
so in principle a reply's quoted trail could be found by comparing its text against its ancestors
rather than by recognising anybody's markup — no class names, no languages. It is not the mechanism
here, and the reason is the mirror: `recent` defaults to 50 messages per folder, a thread joined
halfway has no ancestor in this mailbox at all, and a forward quotes a message that was never
addressed to us. Matching would therefore work exactly when the quote is least confusing (the whole
exchange is on screen anyway) and fail when it is most (a reply carrying a chain from elsewhere). It
would also need its own fuzzy comparison, of text that has been re-wrapped, `>`-prefixed and converted
from HTML — heuristics of a different shape rather than fewer of them.

It remains the natural way to make the fold _more_ confident where it applies — a trail that matches an
ancestor is a quote beyond argument — and would be worth having if the general rules turn out to miss
in practice. Nothing here is in its way.

## How other clients do this

Worth recording, since the rules above look arbitrary until you see that everybody's are:

- **Thunderbird does not fold at all.** It marks its own quotes (`blockquote[type=cite]`,
  `.moz-cite-prefix`) and, when reading, styles them with a coloured bar. Collapsing has been the job
  of add-ons — QuoteCollapse, Quote Colors & Collapse — for twenty years.
- **Gmail and Outlook's web client fold**, behind the same `•••` affordance this now has, using their
  own markers plus a comparison against the thread they hold server-side.
- **Mailgun's `talon`**, the library most support desks use for this, is the same two mechanisms and
  nothing cleverer: a list of client selectors (`gmail_quote`, `yahoo_quoted`, `OLK_SRC_BODY_SECTION`,
  Outlook's divider styles) for HTML, and about eleven languages of `On … wrote:` regex plus `^>` for
  text. GitHub's `email_reply_parser` is the same again, text only.
