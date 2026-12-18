# Architecture decision records

One file per decision, numbered, named `NNNN-short-title.md`. A record states the decision **as it
stands**: when the decision changes, the record is edited to say what holds now, and a line is added
to its History saying what changed and when. A new record is for a new decision, not for a change to
an old one. Git keeps every earlier wording.

Numbers are never reused. When two records turn out to be about the same thing they are merged into
the lower number. The other record stays as it was written, marked superseded by the one that
absorbed it, and the table at the end says where it went, so a citation in an old commit message still
leads somewhere. Code comments cite the surviving number.

Settled platform-level decisions (stack, CRDT, isolation model, auth) live in `Note.md` §1 as D1–D16
rather than here. An ADR is for decisions taken _during implementation_ that the spec left open.

Template:

```markdown
# NNNN — A claim in plain words

- **Status:** proposed | accepted
- **Date:** YYYY-MM-DD
- **Revised:** YYYY-MM-DD (once it has been changed)
- **Absorbs:** NNNN, NNNN (once another record has been merged into it)
- **Related:** [NNNN](NNNN-....md) (optional)

## Context

What forced a choice. Include the constraints that actually narrowed the field.

## Options

Optional: the alternatives that were rejected and would otherwise be proposed again.

## Decision

What holds, stated plainly. Numbered subsections when the record covers a broad area.

## Consequences

What this makes easy, what it makes hard, what would have to change to reverse it, and what is
`Not built:` yet.

## History

- YYYY-MM-DD — what changed (was ADR NNNN). One line each, oldest first.
```

## Wanted

Nothing outstanding.

## Records

### Pages and the editor

| #                                                                               | Decision                                                                                                     |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| [0001](0001-a-document-is-markdown-source-in-one-dialect.md)                    | A document is markdown source in one dialect, and what it says is in the text                                |
| [0011](0011-a-pages-text-decides-its-sections-and-its-parts.md)                 | A page's text decides its sections and its parts: where they are filed, how they are drawn, and when they go |
| [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md)               | One drag, many drop targets: the target decides, and says so before the drop                                 |
| [0015](0015-a-drawing-is-an-id-keyed-map-and-a-stroke-in-flight-is-presence.md) | A drawing is an id-keyed map of elements, Excalidraw arbitrates, and a stroke in flight is presence          |
| [0032](0032-somebody-elses-quote-is-our-embed.md)                               | Somebody else's quote is our embed                                                                           |
| [0072](0072-a-table-cell-is-the-document-editor-in-a-box.md)                    | A table cell is the document editor in a box, and a page of many editors has one selected card               |
| [0075](0075-presence-is-retained-for-late-arrivals-and-named-by-server.md)      | Presence is retained for whoever arrives next, named by the server, and resolved when drawn                  |
| [0083](0083-an-embed-is-the-thing-itself.md)                                    | An embed is the thing itself: typed in, drawn without its editor, holding its place                          |
| [0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md)              | A block belongs to its page, and undo belongs to the window: one order per page                              |
| [0085](0085-a-diagram-is-a-program-and-one-language-server-draws-every-one.md)  | A diagram is a program, and one language server draws every one of them                                      |
| [0110](0110-a-growing-value-is-never-the-unit-of-a-repeated-write.md)           | Every content document keeps its full history, so a growing value is never the unit of a repeated write      |
| [0115](0115-a-count-can-say-all-and-there-is-one-number-box.md)                 | A count can say All, and there is one number box                                                             |
| [0176](0176-a-reference-to-a-container-is-a-badge-however-written.md)           | A reference to a container is a badge wherever it is written, in a document too                              |

### Containers and storage

| #                                                                                | Decision                                                                                     |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [0003](0003-the-containment-tree-is-a-movable-tree.md)                           | The containment tree is a Loro movable tree per root, and every placement goes through it    |
| [0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md)        | A blob is content-addressed, verified by the platform, and every byte goes through it        |
| [0021](0021-a-records-fields-are-configuration-and-its-prose-is-a-page.md)       | A record's fields are configuration, and its prose is a page under it                        |
| [0036](0036-a-containers-text-is-its-plugins-answer.md)                          | A container's text is its plugin's answer, and a service reads and writes its own layout     |
| [0123](0123-the-trash-is-a-week-long-and-then-the-row-is-gone.md)                | The trash is a week long, and then the row is gone                                           |
| [0163](0163-storage-is-counted-by-triggers.md)                                   | Storage is counted by triggers into a delta log, and Settings → Storage shows both halves    |
| [0184](0184-a-mirrored-thing-keeps-its-own-dates.md)                             | A mirrored thing keeps its own dates                                                         |
| [0223](0223-a-container-can-be-created-with-its-document.md)                     | A container can be created with its document, and creates under one root are placed together |
| [0224](0224-a-folders-filter-matches-what-the-type-declares-through-an-index.md) | A folder's filter matches what the type declares, through one index the platform keeps       |
| [0225](0225-office-files-are-drawn-in-a-sandbox-the-shell-serves.md)             | Office files are drawn in a sandbox the shell serves                                         |
| [0226](0226-a-video-streams-by-range-and-keeps-a-still-beside-it.md)             | A video is a file that streams by range, and keeps a still of itself beside it               |
| [0227](0227-a-file-is-taken-by-the-machine-it-was-chosen-on.md)                  | A file is taken by the machine it was chosen on, and delivered from there                    |

### The shell

| #                                                                              | Decision                                                                                                                         |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| [0008](0008-a-workspace-layout-is-one-document-saved-on-purpose.md)            | A workspace's layout is one flat document, saved on purpose and drawn by the shell; what a view is doing lives beside it         |
| [0016](0016-a-container-reserves-the-box-it-drew-and-chrome-climbs.md)         | A container reserves the box it drew, and the shell's floating chrome climbs over it                                             |
| [0018](0018-one-tooltip-opened-only-when-asked-for.md)                         | One tooltip for the whole product, `data-tip`, and it opens only when the user asked                                             |
| [0028](0028-opening-is-a-gesture-and-an-application-captures-its-subtree.md)   | Opening is a gesture: a click inside a view is a glance, and an application captures what is beneath it                          |
| [0059](0059-ctrl-f-asks-the-open-container-a-list-of-questions.md)             | `Ctrl+F` asks the open container a list of questions, and the shell draws the answer                                             |
| [0066](0066-a-search-matches-the-word-being-typed-and-ranks-the-name-first.md) | A search matches the word being typed, forgives a misspelt name, and ranks the name first                                        |
| [0194](0194-downloads-beside-the-window-controls.md)                           | Downloads, beside the window controls                                                                                            |
| [0210](0210-a-phone-reads-the-layout-and-its-back-undoes.md)                   | A phone reads the layout without dividing it, and its back undoes the newest thing                                               |
| [0222](0222-the-phones-keyboard-has-the-editors-tools-on-top.md)               | The phone's keyboard has the editor's tools on top, drawn by the shell and run by the editor                                     |
| [0228](0228-the-levels-you-are-inside-are-pinned-at-the-top-of-the-sidebar.md) | The levels you are inside are pinned at the top of the sidebar, and a click on one takes you to it                               |
| [0229](0229-a-link-to-something-note-holds-opens-in-note.md)                   | A link to something Note holds — a mirrored wiki's page, a `mailto:` — opens in Note, decided by the type that knows the address |

### Plugins

| #                                                                                   | Decision                                                                                                |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| [0004](0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md)        | A plugin bundles its own code and borrows the shell's Vue, Loro and reka-ui                             |
| [0010](0010-an-account-is-a-container-and-its-secrets-are-not.md)                   | An account is a container, its secrets are not, and a service goes through the platform                 |
| [0023](0023-a-plugin-offers-actions-and-bulk-work-is-a-paced-job.md)                | A plugin offers actions on its containers, and bulk work against an upstream is a paced, stoppable job  |
| [0034](0034-three-questions-about-an-outbound-url.md)                               | A plugin service asks one of three questions about every outbound URL                                   |
| [0052](0052-a-platform-type-can-have-a-plugins-face.md)                             | A platform type can have a plugin's face                                                                |
| [0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md)                       | A mirror can be asked what it has not fetched: a bounded pull, off until an administrator turns it on   |
| [0073](0073-a-lookup-fills-the-gaps-and-a-title-is-a-question.md)                   | A lookup fills the gaps, and a title is a question                                                      |
| [0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md)       | A plugin's version is its build, the platform adopts it unasked, and the copy fetches all of it         |
| [0121](0121-a-stored-config-is-not-text.md)                                         | A stored config is not text, and a mirror that writes on every pass never stops                         |
| [0221](0221-a-dropped-file-becomes-the-type-that-can-read-it.md)                    | A dropped file becomes the type that can read it, and a folder becomes a directory                      |
| [0233](0233-a-plugin-serves-its-own-bundle-signed-and-the-platform-keeps-a-copy.md) | A plugin serves its own bundle, signed and pinned to its publisher's key, and the platform keeps a copy |
| [0234](0234-on-a-phone-a-dialog-is-the-screen.md)                                   | On a phone, a dialog is the screen; an alert dialog stays a box                                         |

### The assistant and workflows

| #                                                                          | Decision                                                                                                     |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| [0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md)          | A chat is a container with a platform-written transcript, and a turn is a durable job                        |
| [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md)                | What the agent may do is declared per operation, and a question is asked where the decision was made         |
| [0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md)     | A workflow is a typed graph over the same operations the agent has                                           |
| [0050](0050-the-assistant-remembers-in-a-summary-and-a-memory-document.md) | The assistant remembers in two places: a summary per chat, and a Memory document beside the chats            |
| [0057](0057-the-assistant-writes-workflows-and-learns-how-from-skills.md)  | The assistant reads and writes workflows but never turns one on, and learns how from skills its owners write |
| [0074](0074-a-turn-is-drawn-as-it-happened-and-can-be-steered.md)          | A turn is drawn in the order it happened, ends with its answer, and can be steered while it runs             |
| [0149](0149-a-chat-turn-does-not-retry-a-model-step-does.md)               | A chat turn does not retry a broken model call; a workflow model step waits, retries, and can fail somewhere |
| [0159](0159-the-agent-edits-a-document-as-markdown-in-place.md)            | The agent reads a document as its markdown source and changes it in place                                    |
| [0235](0235-a-question-in-a-chat-waits-and-asking-it-is-a-trigger.md)      | A question in a chat waits for its answer, and asking it is a trigger a workflow can notify on               |

### Mail, chat, calendar and mirrors

| #                                                                                         | Decision                                                                                                                        |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| [0014](0014-a-mirrored-wiki-page-is-a-document-fetched-when-read.md)                      | A mirrored wiki page is a document, listed by the pass and fetched when somebody reads it                                       |
| [0025](0025-an-unsent-message-is-a-container.md)                                          | An unsent message is a container, and it leaves as what the far end can hold                                                    |
| [0027](0027-a-mail-is-a-conversation-owned-by-the-account.md)                             | A mail is a conversation from the first message, the conversation belongs to the account, and a folder lists each mail it holds |
| [0029](0029-an-invitation-goes-by-the-channel-and-a-series-is-one-container.md)           | An invitation goes out by the channel that knows the person, and a series is one container with its exceptions under it         |
| [0053](0053-a-notification-is-something-you-asked-for.md)                                 | A notification is something you asked for, and it is one thing on every device                                                  |
| [0069](0069-rocketchat-follows-the-socket-and-imports-rooms-in-order.md)                  | The RocketChat mirror follows the socket, imports each room in order, and never makes a message wait for a pass                 |
| [0153](0153-a-reminder-is-a-trigger-the-calendar-fires.md)                                | A reminder is a trigger the calendar fires                                                                                      |
| [0155](0155-a-folder-nobody-wants-is-hidden-not-deleted.md)                               | A folder nobody wants is hidden, not deleted, and a burst of mail is taken oldest first                                         |
| [0164](0164-drafts-and-deletion-reach-the-server.md)                                      | Drafts and deletion reach the server, and only the account's owner deletes for good                                             |
| [0179](0179-a-transcript-is-a-bounded-window-held-by-a-row.md)                            | A chat transcript is a bounded window around an anchor, held by a row, and shows a message once its height is known             |
| [0197](0197-a-reply-carries-the-thread-and-folds-it.md)                                   | A reply carries the thread, and the reading pane folds it                                                                       |
| [0230](0230-an-apps-message-is-drawn-from-a-whitelist-and-pressed-through-the-service.md) | A RocketChat app's message — a poll — is drawn from a whitelist of its UIKit blocks and pressed through the service             |
| [0231](0231-a-slash-command-runs-and-an-apps-form-is-a-draft.md)                          | A RocketChat slash command runs, and the form its app opens (`/poll`) is a draft the agent can fill and a person submits        |

### Sharing, access and sign-in

| #                                                                           | Decision                                                                                                          |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| [0068](0068-a-passkey-belongs-to-an-origin.md)                              | A passkey belongs to an origin, and the desktop app is not it                                                     |
| [0100](0100-a-token-is-not-a-session.md)                                    | A token is not a session: personal access tokens are narrow, revocable and opted into per route                   |
| [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md) | Only the owner shares, a grant confers exactly the level it names, and nothing crosses between two people's trees |

### The desktop and phone apps, offline and sync

| #                                                                            | Decision                                                                                                                    |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md)            | The desktop app is Electron around a local origin, and a window opens on what this machine has                              |
| [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md) | The local copy holds only what the server answered, sealed at rest, and never holds the main process                        |
| [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md)       | The desktop app is a peer in the middle: an offline edit is written down, and a call that cannot be made waits in an outbox |
| [0045](0045-a-copy-you-can-live-on-can-seed-a-new-server.md)                 | A copy you can live on can be written out and seed a new server, as what each container is                                  |
| [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)    | A copy is filled once from what the reader may read, and every later change is pushed to it                                 |
| [0107](0107-the-platform-has-a-declared-surface-and-two-backends.md)         | The platform has a declared surface, two backends implement it, and a double may model the network but not the platform     |
| [0132](0132-a-first-copy-is-batched-pipelined-and-says-how-far-it-is.md)     | A first copy is batched, pipelined, and says what it is doing and how far it has got                                        |
| [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md)            | A read is answered once, by whoever holds the data, and every change is pushed                                              |
| [0138](0138-container-operations-are-frames-on-the-socket.md)                | Container operations travel as frames on the socket, reads included, and an error frame means nothing ran                   |
| [0211](0211-the-phone-runs-the-desktops-core-and-a-push-is-sealed.md)        | The phone runs the desktop app's core, a push is sealed before Google sees it, and a share never sends                      |
| [0216](0216-what-the-wire-carries-is-compressed-and-sent-once.md)            | What the wire carries is compressed, and an unchanged answer is not sent again                                              |

### Releases and operations

| #                                                                          | Decision                                                                                                   |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| [0006](0006-background-work-is-keyed-jobs-and-an-export-is-a-mime-type.md) | Background work is keyed jobs, and an export is a MIME type made by the cheapest producer that can make it |
| [0101](0101-installers-and-updates-come-from-the-instance.md)              | Installers and updates come from the instance, and an update installs itself on the way out                |
| [0122](0122-a-restore-is-a-merge-not-a-rollback.md)                        | A restore is a merge, not a rollback                                                                       |
| [0129](0129-the-images-come-from-the-projects-registry.md)                 | The images come from the project's registry, built by CI on a release tag                                  |
| [0130](0130-one-point-zero-is-the-floor.md)                                | 1.0.0 is the floor: nothing older is carried, and the schema is migrated forward from it                   |
| [0198](0198-the-instance-is-served-on-a-real-name.md)                      | The instance is served on a real name, with a certificate the world already trusts                         |

## Removed records

Decisions whose feature was taken out. Kept, marked superseded, so a citation still leads somewhere.

| Was                                                                   | Why                                                   |
| --------------------------------------------------------------------- | ----------------------------------------------------- |
| [0048](0048-the-vpn-is-a-tunnel-for-this-app-not-for-this-machine.md) | The built-in VPN was removed on 2026-10-15; not used. |

## Merged records

Merged into another record on 2026-09-26 and kept, marked superseded by it, or, for 0047, moved to
the proposals because it was never decided. Every merged record is named in its new record's History.

| Was                                                                            | Now                                                                             |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| [0007](0007-every-byte-through-the-platform.md)                                | [0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md)       |
| [0013](0013-view-state-belongs-to-the-view.md)                                 | [0008](0008-a-workspace-layout-is-one-document-saved-on-purpose.md)             |
| [0017](0017-a-reservation-is-the-visible-box.md)                               | [0016](0016-a-container-reserves-the-box-it-drew-and-chrome-climbs.md)          |
| [0019](0019-a-saved-workspace-is-saved-on-purpose.md)                          | [0008](0008-a-workspace-layout-is-one-document-saved-on-purpose.md)             |
| [0020](0020-an-embedded-container-belongs-to-the-section-that-shows-it.md)     | [0011](0011-a-pages-text-decides-its-sections-and-its-parts.md)                 |
| [0022](0022-the-pane-tree-draws-itself.md)                                     | [0008](0008-a-workspace-layout-is-one-document-saved-on-purpose.md)             |
| [0024](0024-the-prose-of-a-record-is-a-document-under-it.md)                   | [0021](0021-a-records-fields-are-configuration-and-its-prose-is-a-page.md)      |
| [0026](0026-a-shared-ui-library-crosses-into-plugins.md)                       | [0004](0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md)    |
| [0030](0030-an-export-remembers-what-it-was.md)                                | [0025](0025-an-unsent-message-is-a-container.md)                                |
| [0031](0031-how-wide-is-a-percentage-in-the-text.md)                           | [0001](0001-a-document-is-markdown-source-in-one-dialect.md)                    |
| [0033](0033-signing-in-is-a-setting.md)                                        | [0010](0010-an-account-is-a-container-and-its-secrets-are-not.md)               |
| [0038](0038-a-plugins-dependencies-are-its-backends.md)                        | [0004](0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md)    |
| [0039](0039-the-desktop-app-is-a-local-origin.md)                              | [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md)               |
| [0040](0040-the-containment-tree-is-a-movable-tree.md)                         | [0003](0003-the-containment-tree-is-a-movable-tree.md)                          |
| [0043](0043-an-unsendable-message-waits.md)                                    | [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md)          |
| [0044](0044-offline-search-is-over-what-you-have.md)                           | [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)    |
| [0046](0046-structure-with-no-server.md)                                       | [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md)          |
| 0047                                                                           | [proposal](../proposals/a-browser-container-belongs-to-the-shell.md)            |
| [0049](0049-a-turn-is-a-job-with-a-durable-spine.md)                           | [0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md)               |
| [0051](0051-a-message-is-a-document.md)                                        | [0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md)               |
| [0054](0054-a-wire-carries-its-own-route.md)                                   | [0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md)          |
| [0055](0055-an-agent-step-declares-its-authority.md)                           | [0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md)          |
| [0056](0056-a-container-on-the-canvas.md)                                      | [0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md)          |
| [0058](0058-a-plugin-writes-its-own-layout.md)                                 | [0036](0036-a-containers-text-is-its-plugins-answer.md)                         |
| [0060](0060-a-container-captures-its-subtrees-search.md)                       | [0028](0028-opening-is-a-gesture-and-an-application-captures-its-subtree.md)    |
| [0061](0061-the-local-copy-is-a-database.md)                                   | [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)    |
| [0063](0063-an-outbound-read-is-a-pull.md)                                     | [0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md)                   |
| [0064](0064-a-hit-row-says-what-the-reader-cannot-see.md)                      | [0059](0059-ctrl-f-asks-the-open-container-a-list-of-questions.md)              |
| [0065](0065-reaching-out-is-off-until-somebody-says-so.md)                     | [0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md)                   |
| [0067](0067-a-typo-is-a-word-typed-wrong.md)                                   | [0066](0066-a-search-matches-the-word-being-typed-and-ranks-the-name-first.md)  |
| [0070](0070-a-mailbox-is-not-a-window.md)                                      | [0027](0027-a-mail-is-a-conversation-owned-by-the-account.md)                   |
| [0071](0071-an-appointment-repeats-and-answers-back.md)                        | [0029](0029-an-invitation-goes-by-the-channel-and-a-series-is-one-container.md) |
| [0076](0076-a-cell-is-a-box.md)                                                | [0072](0072-a-table-cell-is-the-document-editor-in-a-box.md)                    |
| [0077](0077-one-page-many-editors.md)                                          | [0072](0072-a-table-cell-is-the-document-editor-in-a-box.md)                    |
| [0078](0078-a-drag-inside-a-card-belongs-to-the-card.md)                       | [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md)               |
| [0079](0079-a-text-drag-is-a-move-between-editors.md)                          | [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md)               |
| [0080](0080-an-invitation-that-was-sent-can-be-taken-back.md)                  | [0029](0029-an-invitation-goes-by-the-channel-and-a-series-is-one-container.md) |
| [0081](0081-a-block-lands-between-blocks.md)                                   | [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md)               |
| [0082](0082-a-block-moves-within-one-page.md)                                  | [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md)               |
| [0086](0086-saving-a-new-event-invites-the-people-on-it.md)                    | [0029](0029-an-invitation-goes-by-the-channel-and-a-series-is-one-container.md) |
| [0087](0087-opening-is-a-gesture-a-container-can-capture.md)                   | [0028](0028-opening-is-a-gesture-and-an-application-captures-its-subtree.md)    |
| [0088](0088-a-search-finds-the-page-and-lands-on-the-words.md)                 | [0059](0059-ctrl-f-asks-the-open-container-a-list-of-questions.md)              |
| [0089](0089-the-editor-holds-the-readers-place.md)                             | [0083](0083-an-embed-is-the-thing-itself.md)                                    |
| [0090](0090-a-mail-is-a-conversation-from-the-first-one.md)                    | [0027](0027-a-mail-is-a-conversation-owned-by-the-account.md)                   |
| [0091](0091-an-approval-belongs-where-the-decision-was-made.md)                | [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md)                     |
| [0092](0092-a-turn-ends-when-the-answer-does.md)                               | [0074](0074-a-turn-is-drawn-as-it-happened-and-can-be-steered.md)               |
| [0093](0093-a-skill-is-how-and-whoever-owns-the-thing-writes-it.md)            | [0057](0057-the-assistant-writes-workflows-and-learns-how-from-skills.md)       |
| [0094](0094-a-yes-to-a-container-is-a-yes-to-what-goes-in-it.md)               | [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md)                     |
| [0095](0095-a-turn-says-things-before-it-answers.md)                           | [0074](0074-a-turn-is-drawn-as-it-happened-and-can-be-steered.md)               |
| [0096](0096-an-embed-draws-the-thing-not-the-editor.md)                        | [0083](0083-an-embed-is-the-thing-itself.md)                                    |
| [0097](0097-an-answer-is-rendered-while-it-is-half-written.md)                 | [0074](0074-a-turn-is-drawn-as-it-happened-and-can-be-steered.md)               |
| [0098](0098-a-drop-lands-where-it-was-pointed.md)                              | [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md)               |
| [0099](0099-a-notification-looks-like-what-it-is-about.md)                     | [0053](0053-a-notification-is-something-you-asked-for.md)                       |
| [0104](0104-an-update-installs-itself-on-the-way-out.md)                       | [0101](0101-installers-and-updates-come-from-the-instance.md)                   |
| [0105](0105-a-bundle-is-a-list-its-build-writes.md)                            | [0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md)   |
| [0106](0106-ask-which-build-not-which-file.md)                                 | [0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md)   |
| [0108](0108-the-platform-has-a-declared-surface-and-two-backends.md)           | [0107](0107-the-platform-has-a-declared-surface-and-two-backends.md)            |
| [0109](0109-a-tooltip-opens-when-it-was-asked-for.md)                          | [0018](0018-one-tooltip-opened-only-when-asked-for.md)                          |
| [0111](0111-an-offline-peers-ancestor-is-not-ours-to-delete.md)                | [0110](0110-a-growing-value-is-never-the-unit-of-a-repeated-write.md)           |
| [0113](0113-a-search-is-a-list-of-questions.md)                                | [0059](0059-ctrl-f-asks-the-open-container-a-list-of-questions.md)              |
| [0114](0114-an-export-is-a-mime-type-the-type-offers.md)                       | [0006](0006-background-work-is-keyed-jobs-and-an-export-is-a-mime-type.md)      |
| [0116](0116-a-share-is-the-owners-to-give.md)                                  | [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md)     |
| [0117](0117-a-link-is-read-with-the-readers-eyes.md)                           | [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md)     |
| [0118](0118-inheritance-does-not-break.md)                                     | [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md)     |
| [0119](0119-a-changed-occurrence-lives-under-its-series.md)                    | [0029](0029-an-invitation-goes-by-the-channel-and-a-series-is-one-container.md) |
| [0120](0120-a-restore-carries-what-a-container-is.md)                          | [0045](0045-a-copy-you-can-live-on-can-seed-a-new-server.md)                    |
| [0124](0124-one-clock-and-what-it-cannot-tell-you.md)                          | [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)       |
| [0125](0125-a-copy-is-not-a-census.md)                                         | [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)       |
| [0126](0126-a-caret-belongs-to-the-platform.md)                                | [0075](0075-presence-is-retained-for-late-arrivals-and-named-by-server.md)      |
| [0127](0127-an-open-place-takes-a-drop.md)                                     | [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md)               |
| [0128](0128-a-stroke-is-watched-before-it-is-stored.md)                        | [0015](0015-a-drawing-is-an-id-keyed-map-and-a-stroke-in-flight-is-presence.md) |
| [0131](0131-a-cache-asks-what-changed.md)                                      | [0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md)   |
| [0133](0133-a-copy-is-read-in-batches.md)                                      | [0132](0132-a-first-copy-is-batched-pipelined-and-says-how-far-it-is.md)        |
| [0134](0134-the-feed-carries-the-container.md)                                 | [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)       |
| [0136](0136-a-first-copy-is-asked-of-the-acl.md)                               | [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)       |
| [0137](0137-containers-are-pushed.md)                                          | [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)       |
| [0139](0139-a-read-costs-what-you-can-see.md)                                  | [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)       |
| [0140](0140-files-ride-the-same-socket.md)                                     | [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)       |
| [0141](0141-the-shell-reads-its-own-copy.md)                                   | [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md)               |
| [0142](0142-the-embed-graph-rides-the-copy.md)                                 | [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md)               |
| [0143](0143-an-offline-edit-is-durable-and-findable.md)                        | [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md)          |
| [0144](0144-a-copy-in-progress-has-a-denominator.md)                           | [0132](0132-a-first-copy-is-batched-pipelined-and-says-how-far-it-is.md)        |
| [0145](0145-a-first-copy-is-a-pipeline.md)                                     | [0132](0132-a-first-copy-is-batched-pipelined-and-says-how-far-it-is.md)        |
| [0146](0146-a-batched-read-batches-its-lookups.md)                             | [0132](0132-a-first-copy-is-batched-pipelined-and-says-how-far-it-is.md)        |
| [0147](0147-a-cached-write-costs-a-commit.md)                                  | [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)    |
| [0148](0148-the-row-arrives-before-the-nudge.md)                               | [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)       |
| [0150](0150-the-gateway-was-fixed-so-the-retry-goes.md)                        | [0149](0149-a-chat-turn-does-not-retry-a-model-step-does.md)                    |
| [0151](0151-a-notification-reaches-the-operating-system.md)                    | [0053](0053-a-notification-is-something-you-asked-for.md)                       |
| [0152](0152-a-plugins-version-is-its-build.md)                                 | [0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md)   |
| [0154](0154-every-room-gets-its-newest-page.md)                                | [0069](0069-rocketchat-follows-the-socket-and-imports-rooms-in-order.md)        |
| [0156](0156-a-name-match-is-a-tier-not-a-weight.md)                            | [0066](0066-a-search-matches-the-word-being-typed-and-ranks-the-name-first.md)  |
| [0157](0157-a-file-is-opened-as-itself.md)                                     | [0028](0028-opening-is-a-gesture-and-an-application-captures-its-subtree.md)    |
| [0158](0158-what-a-row-does-not-say-still-reaches-the-copy.md)                 | [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)       |
| [0160](0160-steering-a-running-turn.md)                                        | [0074](0074-a-turn-is-drawn-as-it-happened-and-can-be-steered.md)               |
| [0161](0161-the-export-page-is-loaded-from-loopback.md)                        | [0006](0006-background-work-is-keyed-jobs-and-an-export-is-a-mime-type.md)      |
| [0162](0162-a-mail-writes-in-what-html-can-show.md)                            | [0025](0025-an-unsent-message-is-a-container.md)                                |
| [0165](0165-the-memory-lives-beside-the-chats.md)                              | [0050](0050-the-assistant-remembers-in-a-summary-and-a-memory-document.md)      |
| [0166](0166-a-model-step-waits-for-loading-retries-and-can-fail-somewhere.md)  | [0149](0149-a-chat-turn-does-not-retry-a-model-step-does.md)                    |
| [0167](0167-a-notification-comes-from-a-workflow-and-is-muted-per-workflow.md) | [0053](0053-a-notification-is-something-you-asked-for.md)                       |
| [0168](0168-emoji-are-rocketchat-shortcodes-in-the-source.md)                  | [0001](0001-a-document-is-markdown-source-in-one-dialect.md)                    |
| [0169](0169-the-top-of-the-tree-comes-first.md)                                | [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)       |
| [0170](0170-the-shell-loads-the-tree-on-demand-again.md)                       | [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md)               |
| [0171](0171-an-export-is-made-by-the-cheapest-thing-that-can-make-it.md)       | [0006](0006-background-work-is-keyed-jobs-and-an-export-is-a-mime-type.md)      |
| [0172](0172-a-desktop-window-draws-the-tree-from-its-copy-first.md)            | [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md)               |
| [0173](0173-a-plugin-view-may-be-drawn-twice.md)                               | [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md)               |
| [0174](0174-the-window-opens-on-the-shell-this-machine-has.md)                 | [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md)               |
| [0175](0175-the-window-is-let-in-on-the-session-this-machine-remembers.md)     | [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md)               |
| [0177](0177-a-link-to-a-container-is-drawn-as-a-badge.md)                      | [0176](0176-a-reference-to-a-container-is-a-badge-however-written.md)           |
| [0178](0178-a-mirrored-room-is-imported-in-order.md)                           | [0069](0069-rocketchat-follows-the-socket-and-imports-rooms-in-order.md)        |
| [0180](0180-a-graph-is-written-blind-in-three-places.md)                       | [0057](0057-the-assistant-writes-workflows-and-learns-how-from-skills.md)       |
| [0181](0181-a-stored-file-is-compressed-when-that-is-smaller.md)               | [0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md)       |
| [0182](0182-the-local-database-lives-on-a-sealed-disk.md)                      | [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)    |
| [0183](0183-a-loro-handle-is-not-a-value.md)                                   | [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)    |
| [0185](0185-a-long-import-is-watched-not-drawn.md)                             | [0179](0179-a-transcript-is-a-bounded-window-held-by-a-row.md)                  |
| [0186](0186-a-message-is-shown-once-its-height-is-known.md)                    | [0179](0179-a-transcript-is-a-bounded-window-held-by-a-row.md)                  |
| [0188](0188-the-copy-must-not-hold-the-main-process.md)                        | [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)    |
| [0189](0189-the-local-database-reports-its-own-modes.md)                       | [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)    |
| [0190](0190-a-sent-chat-message-is-its-draft.md)                               | [0025](0025-an-unsent-message-is-a-container.md)                                |
| [0191](0191-an-incoming-message-does-not-wait-for-a-pass.md)                   | [0069](0069-rocketchat-follows-the-socket-and-imports-rooms-in-order.md)        |
| [0192](0192-a-notification-can-be-read-by-looking.md)                          | [0053](0053-a-notification-is-something-you-asked-for.md)                       |
| [0193](0193-a-search-reads-the-path-and-marks-the-name.md)                     | [0066](0066-a-search-matches-the-word-being-typed-and-ranks-the-name-first.md)  |
| [0195](0195-a-revoked-container-is-pushed-as-unreadable.md)                    | [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)       |
| [0196](0196-deleting-mail-for-good-is-the-owners.md)                           | [0164](0164-drafts-and-deletion-reach-the-server.md)                            |
| [0199](0199-opening-a-wiki-page-checks-it.md)                                  | [0014](0014-a-mirrored-wiki-page-is-a-document-fetched-when-read.md)            |
| [0200](0200-a-pasted-picture-is-a-picture.md)                                  | [0011](0011-a-pages-text-decides-its-sections-and-its-parts.md)                 |
| [0201](0201-a-page-collects-the-picture-it-stops-holding.md)                   | [0011](0011-a-pages-text-decides-its-sections-and-its-parts.md)                 |
| [0202](0202-a-page-collects-its-parts-when-the-text-lets-go.md)                | [0011](0011-a-pages-text-decides-its-sections-and-its-parts.md)                 |
| [0203](0203-undo-is-a-stack-in-the-window.md)                                  | [0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md)              |
| [0204](0204-the-assistants-edit-is-yours-to-take-back.md)                      | [0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md)              |
| [0205](0205-a-pages-undo-order-outlives-its-view.md)                           | [0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md)              |
| [0206](0206-what-a-page-derives-is-placed-like-anything-else.md)               | [0003](0003-the-containment-tree-is-a-movable-tree.md)                          |
| [0207](0207-a-socket-message-is-stored-as-it-arrived.md)                       | [0069](0069-rocketchat-follows-the-socket-and-imports-rooms-in-order.md)        |
| [0208](0208-a-tab-has-a-history.md)                                            | [0028](0028-opening-is-a-gesture-and-an-application-captures-its-subtree.md)    |
| [0209](0209-a-click-inside-a-view-opens-a-temporary-tab.md)                    | [0028](0028-opening-is-a-gesture-and-an-application-captures-its-subtree.md)    |
| [0212](0212-an-apk-is-a-release-the-instance-serves.md)                        | [0101](0101-installers-and-updates-come-from-the-instance.md)                   |
| [0213](0213-a-desktop-window-is-never-the-phone.md)                            | [0210](0210-a-phone-reads-the-layout-and-its-back-undoes.md)                    |
| [0214](0214-back-undoes-and-a-notification-is-one-thing-everywhere.md)         | [0210](0210-a-phone-reads-the-layout-and-its-back-undoes.md)                    |
| [0215](0215-the-database-has-a-thread-and-the-window-does-not-wait.md)         | [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)    |
| [0217](0217-a-folder-lists-its-mail-one-row-each.md)                           | [0027](0027-a-mail-is-a-conversation-owned-by-the-account.md)                   |
| [0218](0218-a-share-lands-where-its-type-says.md)                              | [0211](0211-the-phone-runs-the-desktops-core-and-a-push-is-sealed.md)           |
| [0219](0219-a-read-is-answered-once-and-changes-are-pushed.md)                 | [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md)               |
| [0220](0220-the-launch-reads-are-asked-once-too.md)                            | [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md)               |
