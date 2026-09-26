# 0155 — A folder nobody wants is hidden, not deleted, and a burst of mail is taken oldest first

- **Status:** accepted
- **Date:** 2026-09-13
- **Related:** [0027](0027-a-mail-is-a-conversation-owned-by-the-account.md), [0010](0010-an-account-is-a-container-and-its-secrets-are-not.md)

## Context

Three requests arrived together.

- **Mail went missing.** The forward pass fetched everything above a folder's high-water mark, kept the
  newest `recent` (50 by default), and moved the mark to the highest uid stored. More than 50 mails
  between two passes left the older ones below the mark, where no later pass asked, and above the oldest
  mirrored mail, where the history import never reached. They were never mirrored.
- **Empty folders should not be shown.**
- **An Outlook account has dozens of folders nobody wants**, and the account's settings had no way to
  say so.

Folders appear in two places: the account's own rail, which the plugin draws, and the sidebar, which the
platform draws. Only the first could be changed from inside the plugin.

## Options

- **Stop mirroring an unwanted folder and delete its container.** Rejected: it destroys mail already
  here. A conversation is account-wide ([0027](0027-a-mail-is-a-conversation-owned-by-the-account.md)), so a thread started in that folder can hold the
  reply that lives in `INBOX`, and ticking the folder again would mean mirroring it from nothing.
- **Move unwanted folders under a "Hidden" container.** Rejected: it changes the tree shape every walk in
  the mirror relies on, and a folder emptied and refilled would move back and forth.

## Decision

1. **`hiddenBy` in a container type's manifest names a `config` key**; the sidebar leaves out a row
   whose value for that key is `true`. **Presentation only**: search, links, embeds, the agent and the
   plugin's own views still reach the container. It is the same kind of rule as `secrets`
   ([0010](0010-an-account-is-a-container-and-its-secrets-are-not.md)): the platform interprets a config property only because a manifest named it.
   `mail-folder` declares `hiddenBy: "hidden"`.
2. **The mail mirror writes `hidden`** on a folder the account's settings untick, or that is empty on the
   server — never on Inbox, Drafts or Sent. It writes only when the value changes, because the service
   listens to these containers. The account rail filters on the same flag.
3. **An unticked folder is neither polled nor imported.** Its container and mail stay, so ticking it
   again carries on from its mark. Conversations are still indexed across every folder.
4. **The settings are a checklist of the account's own folders**: `hiddenFolders`, an `x-note-children`
   field in the schema form, stored as the **unticked** paths so a folder the server adds later shows
   without anybody ticking it. A create dialog has no children to list and says so.
5. **The forward pass takes the oldest `recent` uids above the mark**, found with a `SEARCH` first, so the
   mark only moves over mail that was fetched and a burst arrives over several passes.
6. **Gaps are repaired from the ordinary pass, for every account, and the check repeats daily**
   (`repairGaps`, `GAP_CHECK = 2`, `GAP_CHECK_EVERY_MS`): uids the server has at or below the mark and
   above the oldest mirrored mail, with no container, are fetched — at most `REPAIR_PAGES` pages a pass,
   the folder's `gapsChecked` mark written only when the whole set is walked. An append-only mirror
   cannot see a hole from inside; only the server knows, so the question is asked again.

## Consequences

- Right after new mail lands in a folder hidden for being empty, it stays hidden until the next pass.
- A shell older than this sends no `hiddenBy` and hides nothing.
- `gapsChecked` is a version, not a flag: raising `GAP_CHECK` is how a later fix to the repair reaches
  mailboxes mirrored by the version with the fault.
- The daily gap check needs the account's message index, the one expensive thing in a pass; once a day
  per folder is not a cost anyone will find in a graph.

## History

- 2026-09-13 — `hiddenBy`; unticked and empty folders hidden and not mirrored; oldest-first forward pass;
  gaps filled once per folder by the history import (was ADR 0155).
- (undated in the records) — The gap repair moved to the ordinary pass for every account, versioned
  (`GAP_CHECK = 2`) and repeated daily; before, an account with the import off was never repaired.
