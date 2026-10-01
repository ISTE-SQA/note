# 0222 — The phone's keyboard has the editor's tools on top, drawn by the shell and run by the editor

- **Status:** accepted
- **Date:** 2026-10-01
- **Related:** [0210](0210-a-phone-reads-the-layout-and-its-back-undoes.md), [0004](0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md)

## Context

On a phone the bottom bar (Browse, Search, Workspace, Activity, the agent) stayed above the keyboard
while typing: 56px of navigation nobody uses mid-sentence, on a screen the keyboard had already
halved. Meanwhile everything the slash menu offers — an embed, a table, an emoji — had to be typed as
`/embed` or `:tada` on a keyboard that makes both awkward.

Two constraints narrowed the design. **Only the shell knows the keyboard**: no browser reports it
without the page opting into drawing under it, and its effect (the viewport shrinking under
`interactive-widget=resizes-content`, the Android app's `adjustResize`) is visible to whoever reads
the viewport. And **only the editor can edit**: `@note/editor-document` is bundled into every plugin
separately (ADR 0004 shares Vue, Loro and reka, not our own packages), so there is no module the shell
and an editor could share state through, and a bar drawn by the editor would sit inside a shadow root,
an embed and CodeMirror's own boxes.

## Decision

1. **The shell reads the keyboard** (`state/keyboard.ts`): up when the visual viewport is more than
   120px short of the tallest it has been at this width _and_ something that takes text has the focus.
   While it is up the bottom bar slides away, and `--mobile-bar` — the room every screen leaves at the
   bottom — becomes the toolbar's height, or nothing when no editor is being typed into.
2. **An editor offers itself.** On taking the focus in the phone shell, an editor dispatches
   `note-keyboard-target` from its element, composed, with a `KeyboardTarget` as the detail: plain
   functions over its view (`keyboard-tools.ts`). The shell keeps the last one offered and draws the
   bar for it (`MobileKeyboardBar.vue`). The contract is the subpath `@note/editor-document/keyboard`,
   which has no CodeMirror in it.
3. **The buttons are what the editor can do.** A table, an embed and an upload need the host's
   context, so they are the host's slash commands (`table`, `embed`/`reference` with an `insert` hook,
   and `upload`, new here and also in the desktop's menu); a host without one gets no button. `@` is
   there wherever the editor has people to mention (`mentions`), which today is the chat composer.
   Every host gets every button it can support: a chat message takes a table as a page does.
4. **Three kinds of button** (chosen by the user):
   - **Formatting swaps the bar's contents** and keeps the keyboard: bold, italic, strikethrough, code,
     link, headings, lists, indent, quote, code block, divider. A line block is set on the whole line
     and replaces the marker it had (`block-format.ts`), rather than being inserted at the caret.
   - **Emoji, @, embed and the timestamp open a panel in the keyboard's place**: the keyboard is put away and the
     panel takes its last measured height, so the text does not move. It is drawn as the product's
     bottom sheet — rounded top, handle, a shadow and no dim — with the tools inside it, and the handle
     closes it (dragged or tapped). Embed and reference are one panel with a switch at its foot. The
     panel goes once the editor has the keyboard back, not on the focus alone, so the bottom bar never
     shows between the two.
   - **The rest act at once**: a table and the system's file chooser. The timestamp panel is the
     same `TimestampForm` the card at the caret wraps, its layout scoped in it so the shell can draw it.
5. A button never takes the focus (`mousedown.prevent`): taking it would put the keyboard away under
   the finger about to use it.

## Consequences

Any editor built on `NoteEditor` gets the bar with no wiring: documents, table cells, mail drafts, the
chat composer and the agent's input. A new slash command with a context of its own needs a button
added to the bar to appear there; the bar does not read the menu.

The detection is a heuristic. It is wrong for a keyboard opened before the viewport was ever seen
without one (until it closes once), and **iOS Safari does not honour `resizes-content`**, so there the
shell does not shrink and the bar sits behind the keyboard. Not built: an iOS path through
`visualViewport` offsets, and Android's back button closing an open panel (today it closes the
keyboard, and a tap on the page closes the panel).

## History

- 2026-10-01 — accepted.
- 2026-10-01 — @ became a panel; panels drawn as a bottom sheet; the chat composer's bar is no longer
  narrowed (`keyboardToolsOnly` removed), the timestamp became a panel, after the user tried it.
