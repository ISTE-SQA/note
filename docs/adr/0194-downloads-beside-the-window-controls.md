# 0194 — Downloads, beside the window controls

- **Status:** accepted
- **Date:** 2026-09-17
- **Related:** [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md), [0101](0101-installers-and-updates-come-from-the-instance.md)

## Context

The desktop app had no answer to a download at all. Electron's default for `will-download` is a
native save dialog for every file, and once the file was written nothing in the window remembered it:
where it went, whether it finished, how to open it. A browser settled this a decade ago: the file goes
straight into Downloads, and a button in the toolbar lists what arrived.

## Decision

1. **The main process owns the list** (`packages/desktop/src/downloads.ts`). One `will-download`
   listener on the default session takes every download and saves it into the Downloads folder without
   a dialog, as `name.ext`, `name (1).ext`… (the first free name, counting downloads still in flight).
   It remembers the last 100 (`rememberedDownloads`) in `downloads.json` under the user data
   directory. A download still arriving when the app stopped comes back as failed.
2. **The page never sees a path.** A row carries a file name, and every action names a row by id:
   `note.downloads({ action })` with `open`, `reveal`, `cancel`, `clear` or `clearAll`. Plugin code
   runs in the page, and a path says what the account on the machine is called.
3. **Whether opening asks first depends on what the file can do** (`openRisk`). A plugin can start a
   download and then ask to open it, so the question is a native message box the page cannot click:
   - **Programs always ask**, and cannot be told to stop: executables, installers, scripts, shortcuts,
     disk images, macro-enabled Office files, and files with no extension (what a program looks like
     on Linux and macOS).
   - **Known formats never ask**: a fixed list of documents, pictures, audio, video and archives.
   - **Everything else asks, with "Don't ask again for .ext files"**, remembered per extension in
     `download-trust.json`. It counts only when the file was also opened, and is never applied to a
     program's extension, even one written into the file.
4. **The button sits beside the window controls, and exists only while there is something in it**
   (`DownloadsButton.vue`). Fixed to the window's top-right edge, left of the platform's buttons where
   they are on the right; the tab strip makes room through `besideControls` in
   `lib/window-controls.ts`, the mechanism the platform's buttons use. One button, not one per strip,
   so the popup has one owner.
5. **A download that starts opens the list in the window that started it** (`note:download-started`),
   without taking focus. If nobody points at it or tabs into it, it closes after five seconds.
6. **Not a contract raise.** The shell feature-detects `note.downloads`; an app older than the shell
   has no button and keeps its save dialog. A browser has its own downloads UI and no button; the
   Android app's bridge carries no `downloads`, so it has none either.

## Consequences

- The main-process half reaches people with an installer ([0101](0101-installers-and-updates-come-from-the-instance.md)).
- A file gone from disk is marked "Deleted". The list checks each time it is sent — at most a hundred
  `stat` calls.
