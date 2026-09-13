# 0155 — A folder nobody wants is hidden, not deleted

- **Status:** accepted
- **Date:** 2026-09-13
- **Follows:** [ADR 0070](0070-a-mailbox-is-not-a-window.md) — the history import;
  [ADR 0010](0010-accounts-secrets-and-plugin-services.md) — `secrets`, a config property the platform
  interprets because a manifest named it

## Context

Three requests arrived together.

- **Mail went missing.** The forward pass fetched everything above a folder's high-water mark and
  kept the newest `recent` (50 by default). The mirror then moved the mark to the highest uid it had
  stored. So if more than 50 mails arrived between two passes, the older ones ended up below the mark,
  where no later pass asked for them. They were also above the oldest mail already mirrored, where the
  history import never reached them. They were never mirrored.
- **Empty folders should not be shown.**
- **An Outlook account has dozens of folders nobody wants**, and the account's settings had no way to
  say so.

Folders appear in two places: the mail account's own rail, which the plugin draws, and the sidebar,
which the platform draws. Only the first could be changed from inside the plugin.

## Options

**Stop mirroring an unwanted folder and delete its container.** Rejected. It destroys mail that is
already here. A conversation is account-wide (ADR 0027), so a thread started in that folder can hold
the reply that lives in `INBOX`. Ticking the folder again would then mean mirroring it from nothing.

**Move unwanted folders under a "Hidden" container.** Rejected. It changes the shape of the tree that
every walk in the mirror relies on, and a folder emptied and refilled would move back and forth.

**Keep the container and let its type name a config key that hides the row.** Taken.

## Decision

1. **`hiddenBy` in a container type's manifest** names a `config` key. The sidebar leaves out a row
   whose value for that key is `true`. This is presentation only: search, links, embeds, the agent and
   the plugin's own views still reach the container. It is the same kind of rule as `secrets`: the
   platform interprets a config property only because a manifest named it.
2. **The mail mirror writes `hidden`** on a folder that the account's settings untick, or that is empty
   on the server, except Inbox, Drafts and Sent. It writes only when the value changes, because the
   service listens to these containers. The account rail filters on the same flag.
3. **An unticked folder is neither polled nor imported.** Its container and its mail stay, so ticking
   it again carries on from its mark. Conversations are still indexed across every folder.
4. **The settings are a checklist of the account's own folders**: `x-note-children` in the schema
   form, stored as the unticked values. A folder the server adds later is shown without anyone ticking
   it. A create dialog has no children to list and says so.
5. **The forward pass takes the oldest `recent` uids above the mark**, found with a `SEARCH` first, so
   a burst arrives over several passes. **The history import fills existing gaps once per folder**
   (`gapsChecked`): uids at or below the mark and above the oldest mirrored mail that are not stored.

## Consequences

- Right after new mail lands in a folder hidden for being empty, it stays hidden until the next pass.
- The gap repair runs only where the history import runs, which is the default. An account with the
  import turned off keeps any gap the old pass left.
- A shell older than this sends no `hiddenBy`, which hides nothing.
