# 0197 — A reply carries the thread, and the reading pane folds it

- **Status:** accepted
- **Date:** 2026-09-17
- **Related:** [0027](0027-a-mail-is-a-conversation-owned-by-the-account.md), [0025](0025-an-unsent-message-is-a-container.md), [0059](0059-ctrl-f-asks-the-open-container-a-list-of-questions.md)

## Context

Every mail client quotes what it answers, in full, at the bottom of the reply. The third message of an
exchange contains the second, which contains the first — and the reading pane drew all of it. Because a
conversation is drawn as itself ([0027](0027-a-mail-is-a-conversation-owned-by-the-account.md)), two lines somebody wrote sat on top of a page and a
half the reader had just read directly above.

The list already knew this: `previewOf` skips quoted lines when it builds a row's snippet. The reading
pane had no equivalent.

## Options

- **Match the tail against the thread already held.** No class names, no languages. Rejected as the
  mechanism: `recent` keeps a window per folder, a thread joined halfway has no ancestor here, and a
  forward quotes a message never addressed to us — so it works exactly when the quote is least
  confusing and fails when it is most, and needs its own fuzzy comparison of re-wrapped,
  `>`-prefixed, converted text. It remains the natural way to make a fold _more_ confident where it
  applies, if the rules below miss in practice; nothing here is in its way.

Everybody else's rules look the same: Thunderbird marks quotes and does not fold (add-ons have for
twenty years); Gmail and Outlook web fold behind `•••` with their own markers plus a server-side thread
comparison; Mailgun's `talon` and GitHub's `email_reply_parser` are client selectors plus about eleven
languages of `On … wrote:`.

## Decision

**The quoted trail of a reply is hidden, and a control is left where it starts.** `src/lib/quoted.ts`
holds both paths a mail is drawn by (`MailBody.vue`):

- **`foldQuotedHtml`** runs after `sanitiseMailHtml` on the sender's own document: it finds where the
  quoted conversation starts and wraps everything from there to the end.
- **`splitQuoted`** does the same to the markdown a plain-text mail is drawn from, working backwards over
  `>` lines and taking the attribution, header block and rule above them.

**Where the trail starts is decided by three general rules**, whichever fires earliest:

1. an **attribution line** — ends in a colon, opens with a date, says somebody wrote (eleven languages'
   verbs, plus `-----Original Message-----`);
2. a **block of quoted headers** — three or more of `From:`/`Sent:`/`To:`/`Subject:`, the only structure
   an Outlook reply has (it contains no `blockquote`);
3. a **`blockquote` at the very end** of the message.

**Client-specific wrappers** (`.gmail_quote`, `.moz-cite-prefix`, `blockquote[type=cite]`,
`#divRplyFwdMsg`, Yahoo's, Proton's) are consulted first, but **nothing in that list is load-bearing**:
the test suite folds every client's shape a second time with that markup stripped. The list was written
first and hid two faults in the rules — Gmail's attribution ends in a `<br>`, and German puts the name
after the verb ("Am … schrieb Bob:") — so three of four real attribution lines folded only by brand. A
list of other people's class names rots; the rules must stand alone.

- **The state is the `hidden` attribute, set from outside the frame.** The mail's document has no
  `allow-scripts` and must not (`MailHtmlView.vue`); its button can be clicked but cannot act, and the
  host hears the click through the same-origin access the height measurement already uses. `hidden`
  rather than a class because `@note/ui/lib/find-text` skips it: a folded quote is out of `Ctrl+F`
  ([0059](0059-ctrl-f-asks-the-open-container-a-list-of-questions.md)) exactly as it is off the page.
- **The fold climbs.** A quote is a _suffix_ of a document, not a subtree — Outlook's original body is a
  sibling of its header block — so each ancestor's following siblings are wrapped too.
- **Nothing is deleted.** A quote is sometimes the only copy of a message this mailbox never received,
  and the words stay in the stored markdown that is indexed and read by the agent. The fold is a
  rendering decision only.
- **Not folded:** a message that is nothing but quotes (a bare forward would become one button), and a
  `blockquote` in the middle of a message, which is an ordinary quotation.

## Consequences

- A reply opens as what somebody wrote: a Gmail reply's frame 51 px instead of 282, an Outlook one 79
  instead of 332, on the seeded shapes.
- The detection is a heuristic over markup nobody here controls, so it will occasionally miss. Missing
  leaves a mail as readable as before; the guards exist to stop folding something that was not a quote,
  the failure worth avoiding.
- A mail whose attribution sits mid-paragraph between `<br>`s is not folded on the HTML path. That is
  what a plain-text mail looks like converted, and the markdown path handles it.
