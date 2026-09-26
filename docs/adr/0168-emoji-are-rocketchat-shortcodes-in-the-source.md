# ADR 0168 — Emoji are RocketChat shortcodes in the source

- Status: superseded by [0001](0001-a-document-is-markdown-source-in-one-dialect.md), which absorbed it on 2026-09-26
- Date: 2026-09-15

## Context

Documents had no emoji support beyond pasting the character. People write to RocketChat mostly from
this editor (the composer is the document editor), and RocketChat writes emoji as `:shortcode:`
using JoyPixels' names (`emoji-toolkit`). Those names are close to GitHub's but differ in places:
`:thumbsup:` against `:+1:`, `:slight_smile:` against `:slightly_smiling_face:`.

There were two options. Store the Unicode character and convert it to a shortcode at the RocketChat
boundary, or store the shortcode and draw the character. Converting on the way out and back in would
mean two converters and a dialect that differs from the one in the RocketChat mirror.

## Decision

1. **The source holds `:shortcode:`.** The dialect (ADR 0001) gains a second addition beside the embed:
   an `Emoji` inline node, which parses only when the name is in the table. `:foo:`, `12:30:45` and
   anything inside code stay text.
2. **The names are JoyPixels', from `emoji-toolkit`**, the package RocketChat uses. JoyPixels'
   alternates, which include most of GitHub's spellings, are read as well. Completion always writes
   the canonical name. `scripts/emoji-table.mjs` turns the 2 MB `emoji.json` into
   `packages/editor-model/src/emoji-data.ts`: name, character, alternates and keywords, about 260 KB
   uncompressed. `emoji-toolkit` is a dev dependency and is only read by that script.
3. **The editor shows the shortcode only while its line is being edited.** Everywhere else live preview
   draws the character, following the same reveal rule as a heading's `##`.
4. **Typing `:` and two characters opens completion** in the same menu as the slash commands. It opens
   only at the start of a word, so `Note:` and `:D` do not trigger it.
5. **Every projection out of the product gets the character**: the rendered view and PDF, the HTML sent
   as mail or put on the clipboard, a mail's plain-text part, the text projection, titles. A RocketChat
   message is sent as markdown, so it keeps the shortcode, and a message mirrored back in is already in
   the dialect. Nothing converts at the RocketChat boundary.

## Consequences

- A document's search text contains `🚀`, not `rocket`. Searching for the word does not find the emoji.
- Pasting HTML from elsewhere keeps Unicode emoji as characters. They are not turned into shortcodes, so
  a document can hold both forms. Both render the same, and a RocketChat message with the character in it
  shows the same thing.
- The RocketChat reaction picker's own table is checked against this one in its tests. That check found
  three pictures the picker had wrong (`:calendar:`, `:train:`, `:beach_umbrella:`). A reaction
  another client sends that the picker does not list is now drawn from this table instead of showing
  its name.
- Bumping `emoji-toolkit` means rerunning the script and committing the regenerated file.
