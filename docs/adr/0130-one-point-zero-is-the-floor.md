# 0130 — 1.0.0 is the floor: nothing older is carried, and the schema is migrated forward from it

- **Status:** accepted
- **Date:** 2026-09-06
- **Related:** [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md), [0101](0101-installers-and-updates-come-from-the-instance.md), [0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md), [0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md)

## Context

Everything was built as 0.x, and 0.x did real work: a development instance that had run every schema, a
deployed instance, desktop installers up to 0.1.29 installed on machines. It left residue:

- **Code carrying data written under rules that no longer exist** — `reindex`, `reproject`,
  `purge-trash --all`, each written for one afternoon and kept.
- **Code carrying an older desktop app.** The shell comes from the server and the main process does not
  ([0002](0002-the-desktop-app-is-electron-around-a-local-origin.md)), so a shell runs against apps releases behind it. The shell read absent IPC fields as
  "this app cannot say" in six places; every new field was optional for ever.
- **Half-features held open by a name.** `permission_level` had `comment` between `view` and `edit`,
  enforced and never written; the share dialog labelled it `Can comment (legacy)`.
- Compat shims: a nullable `upload` on an upload ticket, a refused `TRUST_PROXY_HOPS`, eighteen OpenTofu
  variables that existed only to fail a plan by name.

## Decision

**Nothing older than 1.0.0 is carried** — not data, not an installed app, not a variable name.

- **The shell's native contract floor is 3, and that is what enforces it.** A client build declares the
  contract it needs (`shellNativeContract`, `packages/client/src/lib/native-contract.ts`); the app declares
  what it offers (`nativeContract`, `packages/desktop/src/shell-source.ts`); `needs > have` means the shell
  is refused, and the app runs its bundled build and says a new installer is available. Every 0.x app
  offers 2 or less. Lowering it for a "fresh start" would do the opposite: an old app would accept the new
  shell and fail on the first field it had never heard of. **Never lower the number and never reuse one.**
- The app offers more than the floor (5 today: OS notifications at 4, the system clock at 5); the shell
  **feature-detects** those rather than raising what it needs, because raising the floor refuses the shell
  to every app installed today.
- **`comment` is out of the ladder**: `permission_level` is `view` < `edit` < `admin` (Note.md D5, §3.5).
  Commenting brings it back as one enum value, one migration and one entry in `shareableLevels`.
- The pre-1.0 repair CLIs are deleted: `reindex`, `reproject`, and `--all` from `purge-trash`.
- The compat shims are gone.
- **`drizzle/0000_init.sql` is the schema every 1.0.0 instance starts from, and it is never folded again.**
  Every schema change is a new migration (`0001_*.sql` onwards). Folding is silent data loss: the migrator
  compares the journal's `when`, never the hash.
- Every package and the desktop app went to 1.0.0. Plugin versions are build digests, not numbers
  ([0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md)).

## Consequences

- The shell reads the offline answer without guarding each field; "this desktop app is older than the
  shell" cannot happen.
- An installed 0.x app keeps working against its own bundled shell, with a line in settings; it does not
  silently run a 1.0.0 server's shell. Installing 1.0.0 by hand once puts it back on silent updates
  ([0101](0101-installers-and-updates-come-from-the-instance.md)).
- **A field added after 1.0.0 is optional for ever**; 1.0.0's own fields are not optional at all.
- An instance that ran a 0.x schema still has `comment` in its Postgres `permission_level` type (dropping an
  enum value means recreating the type). Nothing writes or offers it; a fresh database does not have it.
