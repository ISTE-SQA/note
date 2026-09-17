# 0194 — Downloads, beside the window controls

- **Status:** accepted
- **Date:** 2026-09-17
- **Follows:** [ADR 0002](0002-desktop-shell-electron.md), [ADR 0039](0039-the-desktop-app-is-a-local-origin.md)

## Context

The desktop app had no answer to a download at all. Electron's default for `will-download` is a native
save dialog for every file, and once the file was written nothing in the window remembered it: where it
went, whether it finished, how to open it. A browser has settled this for a decade. The file goes
straight into Downloads, and a button in the toolbar lists what arrived.

## Decision

1. **The main process owns the list** (`packages/desktop/src/downloads.ts`). One `will-download`
   listener on the default session takes every download. It saves into the Downloads folder without a
   dialog, as `name.ext`, `name (1).ext`… (the first free name, counting downloads still in flight). It
   remembers the last 100 downloads in `downloads.json` under the user data directory. A download that
   was still arriving when the app stopped comes back as failed.
2. **The page never sees a path.** A row carries a file name, and every action names a row by id:
   `note.downloads({action})` with `open`, `reveal`, `cancel`, `clear` or `clearAll`. Plugin code runs
   in the page, and a path says what the account on the machine is called.
3. **Whether opening asks first depends on what the file can do** (`openRisk`). A plugin can start a
   download and then ask to open it, so the question is asked in a native message box the page cannot
   click. There are three answers:
   - **Programs always ask**, and cannot be told to stop. These are executables, installers, scripts,
     shortcuts, disk images, macro-enabled Office files, and files with no extension (what a program
     looks like on Linux and macOS).
   - **Known formats never ask.** A fixed list of documents, pictures, audio, video and archives.
   - **Everything else asks, with "Don't ask again for .ext files".** The answer is remembered per
     extension in `download-trust.json` under the user data directory. It only counts when the file
     was also opened, and it is never applied to a program's extension, even one written into the file.
4. **The button sits beside the window controls, and exists only while there is something in it.** It
   is fixed to the window's top right edge, left of the platform's buttons where they are on the right,
   and the tab strip under it makes room through `besideControls` in `lib/window-controls.ts`. This is
   the same mechanism the platform's buttons use. There is one button, not one per strip, so the popup
   that a download opens has one owner.
5. **A download that starts opens the list in the window that started it** (`note:download-started`),
   without taking the focus. If nobody points at it or tabs into it, the list closes again after five
   seconds.
6. **Not a contract raise.** The shell feature-detects `note.downloads`. An app older than this shell
   has no button and keeps its save dialog.
7. **A browser has no button.** It has its own downloads UI. (While the UI was being tried, a browser
   showed a pretend list; it was removed the same day.)

## Consequences

- The main-process half reaches people with the next installer. Until then the shell has no button in
  the app, which is the state before this ADR.
- A file is marked "Deleted" when it has gone from disk. The list checks this each time it is sent,
  which is at most a hundred `stat` calls.
