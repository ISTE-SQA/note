# Architecture decision records

One file per decision, numbered, named `NNNN-short-title.md`. Records are **never rewritten** once
merged: a decision that turns out wrong gets a new record that supersedes the old one, and the old one
gains a `Superseded by` line. The point is to preserve why something looked right at the time.

Settled platform-level decisions (stack, CRDT, isolation model, auth) live in `Note.md` §1 as D1–D16
rather than here. An ADR is for decisions taken _during implementation_ that the spec left open.

Template:

```markdown
# NNNN — Title

- **Status:** proposed | accepted | superseded by [NNNN](NNNN-....md)
- **Date:** YYYY-MM-DD

## Context

What forced a choice. Include the constraints that actually narrowed the field.

## Options

What was genuinely considered, and what each would cost.

## Decision

What was chosen, stated plainly.

## Consequences

What this makes easy, what it makes hard, and what would have to change to reverse it.
```

## Wanted

Nothing outstanding.

## Written

| #                                                                              | Subject                                                                                                  | Status     |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- | ---------- |
| [0001](0001-document-editor-core.md)                                           | Document editor core — CodeMirror 6 over markdown source                                                 | accepted   |
| [0002](0002-desktop-shell-electron.md)                                         | The desktop shell is Electron                                                                            | accepted   |
| [0003](0003-sql-authoritative-containment-tree.md)                             | SQL-authoritative containment tree, for now                                                              | superseded |
| [0004](0004-plugin-runtime-and-mounting.md)                                    | Plugins share the shell's Vue runtime instead of bundling it                                             | accepted   |
| [0005](0005-blob-storage-and-uploads.md)                                       | Presigned uploads, verified server-side; blobs are reached through a container                           | accepted   |
| [0006](0006-background-jobs-and-the-render-service.md)                         | BullMQ for background work; a container-scoped token for the render service                              | accepted   |
| [0007](0007-every-byte-through-the-platform.md)                                | Every byte goes through the platform — no presigned URL, credential or store address reaches the browser | accepted   |
| [0008](0008-the-shell-layout-document.md)                                      | The shell's layout is one flat document per view group, stored per user                                  | accepted   |
| [0009](0009-the-agent-chat-is-a-container.md)                                  | The agent's chat is a container with a server-owned message tree                                         | accepted   |
| [0010](0010-accounts-secrets-and-plugin-services.md)                           | Accounts are containers, secrets are not, and a service writes through the platform                      | accepted   |
| [0011](0011-document-sections-are-containers.md)                               | A document's sections are containers, derived from its headings                                          | accepted   |
| [0012](0012-one-drag-many-drop-targets.md)                                     | One drag payload; the target decides what a drop does                                                    | accepted   |
| [0013](0013-view-state-belongs-to-the-view.md)                                 | What a view is doing is kept outside the components drawing it                                           | accepted   |
| [0014](0014-a-mirrored-wiki-page-is-a-document.md)                             | A mirrored wiki page is a document, translated at mirror time                                            | accepted   |
| [0015](0015-a-drawing-is-an-id-keyed-map-of-elements.md)                       | A drawing is an id-keyed map of elements, and the editor arbitrates                                      | accepted   |
| [0016](0016-a-container-reserves-the-space-it-uses.md)                         | A container reserves the space it uses; the shell's floating chrome moves                                | accepted   |
| [0017](0017-a-reservation-is-the-visible-box.md)                               | A reservation is the box you drew, and the shell keeps one distance from it                              | accepted   |
| [0018](0018-one-tooltip-for-the-whole-product.md)                              | One tooltip for the whole product, `data-tip`                                                            | accepted   |
| [0019](0019-a-saved-workspace-is-saved-on-purpose.md)                          | A saved workspace is saved on purpose, not as you work                                                   | accepted   |
| [0020](0020-an-embedded-container-belongs-to-the-section-that-shows-it.md)     | An embedded container is a child of the section it is written under                                      | accepted   |
| [0021](0021-an-event-is-configuration-not-a-document.md)                       | An event is configuration, not a document — and so is a literature source                                | accepted   |
| [0022](0022-the-pane-tree-draws-itself.md)                                     | The pane tree draws itself: flexbox and our own divider, not a splitter component                        | accepted   |
| [0023](0023-a-mirror-lists-by-itself-and-fetches-when-asked.md)                | A mirror lists by itself and fetches when asked — plus plugin context-menu actions                       | accepted   |
| [0024](0024-the-prose-of-a-record-is-a-document-under-it.md)                   | The prose of a record is a document under it, not a field in it                                          | accepted   |
| [0025](0025-an-unsent-message-is-a-container.md)                               | An unsent message is a container, filed where it will be sent from                                       | accepted   |
| [0026](0026-a-shared-ui-library-crosses-into-plugins.md)                       | A shared UI library crosses into plugins                                                                 | accepted   |
| [0027](0027-a-conversation-belongs-to-the-account.md)                          | A conversation belongs to the account, and a folder can point at it                                      | accepted   |
| [0028](0028-structural-is-about-the-gesture.md)                                | `structural` is a claim about the gesture, not about whether there is a view                             | accepted   |
| [0029](0029-contacts-are-a-question-every-plugin-answers.md)                   | Contacts are a question every plugin answers; the channel delivers                                       | accepted   |
| [0030](0030-an-export-remembers-what-it-was.md)                                | An export remembers what it was, so no link travels with the message                                     | accepted   |
| [0031](0031-how-wide-is-a-percentage-in-the-text.md)                           | How wide something is belongs in the text, as a percentage                                               | accepted   |
| [0032](0032-somebody-elses-quote-is-our-embed.md)                              | Somebody else's quote is our embed                                                                       | accepted   |
| [0033](0033-signing-in-is-a-setting.md)                                        | Signing in is a setting, not a shape                                                                     | accepted   |
| [0034](0034-three-questions-about-an-outbound-url.md)                          | Three questions about an outbound URL, asked in one place                                                | accepted   |
| [0035](0035-what-the-agent-may-do.md)                                          | What the agent may do, and who says so — risk classes, modes and approval                                | accepted   |
| [0036](0036-a-containers-text-is-its-plugins-answer.md)                        | A container's text is its plugin's answer, fetched through the platform                                  | accepted   |
| [0037](0037-a-workflow-is-a-graph-over-the-same-operations.md)                 | A workflow is a typed graph over the same operations the agent has                                       | proposed   |
| [0038](0038-a-plugins-dependencies-are-its-backends.md)                        | A package that compiles to a bundle has no runtime dependencies                                          | accepted   |
| [0039](0039-the-desktop-app-is-a-local-origin.md)                              | The desktop app is a local origin                                                                        | accepted   |
| [0040](0040-the-containment-tree-is-a-movable-tree.md)                         | The containment tree is a movable tree                                                                   | accepted   |
| [0041](0041-the-local-copy.md)                                                 | The local copy is a sealed cache of what the server answered                                             | accepted   |
| [0042](0042-the-peer-in-the-middle.md)                                         | The desktop app is a peer in the middle                                                                  | accepted   |
| [0043](0043-an-unsendable-message-waits.md)                                    | An unsendable message waits, and goes exactly once                                                       | accepted   |
| [0044](0044-offline-search-is-over-what-you-have.md)                           | Offline search is over what this machine has                                                             | superseded |
| [0045](0045-a-copy-you-can-live-on.md)                                         | A copy you can live on                                                                                   | accepted   |
| [0046](0046-structure-with-no-server.md)                                       | Structure with no server                                                                                 | accepted   |
| [0047](0047-a-browser-container-is-the-shells.md)                              | A browser container belongs to the shell, not to a plugin                                                | proposed   |
| [0048](0048-a-tunnel-for-this-app-only.md)                                     | The VPN is a tunnel for this app, not for this machine                                                   | accepted   |
| [0049](0049-a-turn-is-a-job-with-a-durable-spine.md)                           | A turn is a job with a durable spine                                                                     | accepted   |
| [0050](0050-what-the-assistant-remembers.md)                                   | What the assistant remembers                                                                             | accepted   |
| [0051](0051-a-message-is-a-document.md)                                        | A chat's messages are written into documents                                                             | accepted   |
| [0052](0052-a-platform-type-can-have-a-plugins-face.md)                        | A platform type can have a plugin's face                                                                 | accepted   |
| [0053](0053-a-notification-is-something-you-asked-for.md)                      | A notification is something you asked for (its "why the API stays" superseded by 0167)                   | accepted   |
| [0054](0054-a-wire-carries-its-own-route.md)                                   | A wire carries its own route                                                                             | accepted   |
| [0055](0055-an-agent-step-declares-its-authority.md)                           | An agent step declares its authority                                                                     | accepted   |
| [0056](0056-a-container-on-the-canvas.md)                                      | A container on the canvas                                                                                | accepted   |
| [0057](0057-the-assistant-writes-a-workflow.md)                                | The assistant writes a workflow, and never turns one on                                                  | accepted   |
| [0058](0058-a-plugin-writes-its-own-layout.md)                                 | A plugin's service writes its own layout, and the assistant fills a table                                | accepted   |
| [0059](0059-search-is-a-question-a-container-answers.md)                       | Search is a question a container answers                                                                 | accepted   |
| [0060](0060-a-container-captures-its-subtrees-search.md)                       | A container can capture its subtree's search results                                                     | superseded |
| [0061](0061-the-local-copy-is-a-database.md)                                   | The local copy is a database, not a cache of answers                                                     | accepted   |
| [0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md)                  | A mirror can be asked what it has not fetched                                                            | accepted   |
| [0063](0063-an-outbound-read-is-a-pull.md)                                     | An outbound read is a pull                                                                               | accepted   |
| [0064](0064-a-hit-row-says-what-the-reader-cannot-see.md)                      | A hit row says what the reader cannot already see                                                        | accepted   |
| [0065](0065-reaching-out-is-off-until-somebody-says-so.md)                     | Reaching out is off until somebody says so                                                               | accepted   |
| [0066](0066-the-word-you-are-still-typing.md)                                  | The word you are still typing                                                                            | accepted   |
| [0067](0067-a-typo-is-a-word-typed-wrong.md)                                   | A typo is a word typed wrong                                                                             | accepted   |
| [0068](0068-a-passkey-belongs-to-an-origin.md)                                 | A passkey belongs to an origin, and the desktop app is not it                                            | accepted   |
| [0069](0069-a-socket-says-which-room-to-read.md)                               | A socket says which room to read                                                                         | accepted   |
| [0070](0070-a-mailbox-is-not-a-window.md)                                      | A mailbox is not a window                                                                                | accepted   |
| [0071](0071-an-appointment-repeats-and-answers-back.md)                        | An appointment repeats, and answers back                                                                 | accepted   |
| [0072](0072-a-table-cell-is-a-page.md)                                         | A table cell is a page                                                                                   | accepted   |
| [0073](0073-a-lookup-fills-the-gaps.md)                                        | A lookup fills the gaps, and a title is a question                                                       | accepted   |
| [0074](0074-a-settled-turn-says-what-it-did.md)                                | A settled turn says what it did                                                                          | superseded |
| [0075](0075-a-new-subscriber-is-told-who-is-here.md)                           | A new subscriber is told who is already here                                                             | accepted   |
| [0076](0076-a-cell-is-a-box.md)                                                | A cell is a box, and a card in one needs a width                                                         | accepted   |
| [0077](0077-one-page-many-editors.md)                                          | One page, many editors, one selected card                                                                | accepted   |
| [0078](0078-a-drag-inside-a-card-belongs-to-the-card.md)                       | A drag that starts inside a card belongs to the card                                                     | accepted   |
| [0079](0079-a-text-drag-is-a-move-between-editors.md)                          | A text drag is a move, and the box around an editor is the editor's                                      | accepted   |
| [0080](0080-an-invitation-that-was-sent-can-be-taken-back.md)                  | An invitation that has been sent can be moved, and taken back                                            | accepted   |
| [0081](0081-a-block-lands-between-blocks.md)                                   | A block lands between blocks, and says so before it lands                                                | accepted   |
| [0082](0082-a-block-moves-within-one-page.md)                                  | A block moves within one page, and a cell says where                                                     | accepted   |
| [0083](0083-an-embedded-document-is-a-document.md)                             | An embedded document is a document, and can be typed in                                                  | accepted   |
| [0084](0084-a-block-of-a-page-belongs-to-the-page.md)                          | A block of a page belongs to the page                                                                    | accepted   |
| [0085](0085-a-diagram-is-a-program.md)                                         | A diagram is a program, and one language server draws every one of them                                  | accepted   |
| [0086](0086-saving-a-new-event-invites-the-people-on-it.md)                    | Saving a new event invites the people on it                                                              | accepted   |
| [0087](0087-opening-is-a-gesture-a-container-can-capture.md)                   | Opening is a gesture, and a container can capture it                                                     | accepted   |
| [0088](0088-a-search-finds-the-page-and-lands-on-the-words.md)                 | A search finds the page, and lands on the words                                                          | accepted   |
| [0089](0089-the-editor-holds-the-readers-place.md)                             | The editor holds the reader's place                                                                      | accepted   |
| [0090](0090-a-mail-is-a-conversation-from-the-first-one.md)                    | A mail is a conversation from the first one                                                              | accepted   |
| [0091](0091-an-approval-belongs-where-the-decision-was-made.md)                | An approval belongs where the decision was made                                                          | accepted   |
| [0092](0092-a-turn-ends-when-the-answer-does.md)                               | A turn ends when the answer does                                                                         | accepted   |
| [0093](0093-a-skill-is-how-and-whoever-owns-the-thing-writes-it.md)            | A skill is _how_, and whoever owns the thing writes it                                                   | accepted   |
| [0094](0094-a-yes-to-a-container-is-a-yes-to-what-goes-in-it.md)               | A yes to a container is a yes to what goes in it                                                         | accepted   |
| [0095](0095-a-turn-says-things-before-it-answers.md)                           | A turn says things before it answers, and they belong where it said them                                 | accepted   |
| [0096](0096-an-embed-draws-the-thing-not-the-editor.md)                        | An embed draws the thing, not the editor                                                                 | accepted   |
| [0097](0097-an-answer-is-rendered-while-it-is-half-written.md)                 | An answer is rendered while it is half-written                                                           | accepted   |
| [0098](0098-a-drop-lands-where-it-was-pointed.md)                              | A drop lands where it was pointed, and says so first                                                     | accepted   |
| [0099](0099-a-notification-looks-like-what-it-is-about.md)                     | A notification looks like what it is about — an icon and a colour the emitter picks                      | accepted   |
| [0100](0100-a-token-is-not-a-session.md)                                       | A token is not a session — scoped, revocable credentials for scripts                                     | accepted   |
| [0101](0101-the-installer-comes-from-the-instance.md)                          | The installer comes from the instance, and the app updates from it                                       | accepted   |
| [0102](0102-a-registration-follows-the-build.md)                               | A registration follows the build, without anybody asking it to                                           | accepted   |
| [0103](0103-the-everything-walk-copies-and-does-not-pull.md)                   | The "Everything" walk copies this instance, and does not pull from anyone else's                         | accepted   |
| [0104](0104-an-update-installs-itself-on-the-way-out.md)                       | An update installs itself, on the way out                                                                | accepted   |
| [0105](0105-a-bundle-is-a-list-its-build-writes.md)                            | A bundle is a list its build writes, and the copy fetches all of it                                      | accepted   |
| [0106](0106-ask-which-build-not-which-file.md)                                 | A copy asks which build, not which file                                                                  | accepted   |
| [0107](0107-a-double-may-model-the-network-not-the-platform.md)                | A double may model the network, not the platform                                                         | superseded |
| [0108](0108-the-platform-has-a-declared-surface-and-two-backends.md)           | The platform has a declared surface, and two backends implement it                                       | accepted   |
| [0109](0109-a-tooltip-opens-when-it-was-asked-for.md)                          | A tooltip opens when it was asked for                                                                    | accepted   |
| [0110](0110-a-transcript-is-a-document-like-the-others.md)                     | A transcript is a document like the others, and a growing value is never a repeated write                | accepted   |
| [0111](0111-an-offline-peers-ancestor-is-not-ours-to-delete.md)                | An offline peer's ancestor is not ours to delete                                                         | accepted   |
| [0112](0112-an-edit-grant-is-not-the-owners-authority.md)                      | An `edit` grant is not the owner's authority                                                             | accepted   |
| [0113](0113-a-search-is-a-list-of-questions.md)                                | A search is a list of questions                                                                          | accepted   |
| [0114](0114-an-export-is-a-mime-type-the-type-offers.md)                       | An export is a MIME type the container type offers                                                       | accepted   |
| [0115](0115-a-count-can-say-all.md)                                            | A count can say All, and there is one number box                                                         | accepted   |
| [0116](0116-a-share-is-the-owners-to-give.md)                                  | A share is the owner's to give, and ownership does not move                                              | accepted   |
| [0117](0117-a-link-is-read-with-the-readers-eyes.md)                           | A link is read with the reader's eyes, and an account's configuration is its owner's                     | accepted   |
| [0118](0118-inheritance-does-not-break.md)                                     | Inheritance does not break; a shared folder shares everything under it                                   | accepted   |
| [0119](0119-a-changed-occurrence-lives-under-its-series.md)                    | A changed occurrence of a series is an event filed under it                                              | accepted   |
| [0120](0120-a-restore-carries-what-a-container-is.md)                          | A restore carries a container's configuration, documents and files, at the server's pace                 | accepted   |
| [0121](0121-a-stored-config-is-not-text.md)                                    | A stored config is compared structurally, not as text                                                    | accepted   |
| [0122](0122-a-restore-is-a-merge-not-a-rollback.md)                            | A restore is a merge, not a rollback                                                                     | accepted   |
| [0123](0123-the-trash-is-a-week-long.md)                                       | The trash is a week long, and then the row is gone                                                       | accepted   |
| [0124](0124-one-clock-and-what-it-cannot-tell-you.md)                          | One clock for the instance, and the one thing it cannot tell you                                         | accepted   |
| [0125](0125-a-copy-is-not-a-census.md)                                         | A copy is not a census: removals are reported, never enumerated                                          | accepted   |
| [0126](0126-a-caret-belongs-to-the-platform.md)                                | A remote caret belongs to the platform, not to the editor                                                | accepted   |
| [0127](0127-an-open-place-takes-a-drop.md)                                     | An open place takes a drop                                                                               | accepted   |
| [0128](0128-a-stroke-is-watched-before-it-is-stored.md)                        | A stroke is watched before it is stored                                                                  | accepted   |
| [0129](0129-the-images-come-from-the-projects-registry.md)                     | The images come from the project's registry                                                              | accepted   |
| [0130](0130-one-point-zero-is-the-floor.md)                                    | 1.0.0 is the floor                                                                                       | accepted   |
| [0131](0131-a-cache-asks-what-changed.md)                                      | A cache asks what changed, not what it has                                                               | accepted   |
| [0132](0132-a-copy-says-what-it-is-doing.md)                                   | A copy says what it is doing, not that it is doing something                                             | accepted   |
| [0133](0133-a-copy-is-read-in-batches.md)                                      | A copy is read in batches                                                                                | accepted   |
| [0134](0134-the-feed-carries-the-container.md)                                 | The change feed carries the container, not its id                                                        | accepted   |
| [0135](0135-a-container-read-is-a-query.md)                                    | A container read is a query, not a remembered answer                                                     | accepted   |
| [0136](0136-a-first-copy-is-asked-of-the-acl.md)                               | A first copy is asked of the ACL, not of the clock                                                       | accepted   |
| [0137](0137-containers-are-pushed.md)                                          | Containers are pushed, not asked for                                                                     | accepted   |
| [0138](0138-a-write-is-a-frame.md)                                             | A write is a frame                                                                                       | accepted   |
| [0139](0139-a-read-costs-what-you-can-see.md)                                  | A read costs what you can see                                                                            | accepted   |
| [0140](0140-files-ride-the-same-socket.md)                                     | Files ride the same socket as the rows                                                                   | accepted   |
| [0141](0141-the-shell-reads-its-own-copy.md)                                   | The shell reads its own copy (superseded for the shell by 0170)                                          | superseded |
| [0142](0142-the-embed-graph-rides-the-copy.md)                                 | The embed graph rides the copy, and prefetching is the client's call (superseded by 0170)                | superseded |
| [0143](0143-an-offline-edit-is-durable-and-findable.md)                        | An offline edit is durable, and findable afterwards                                                      | accepted   |
| [0144](0144-a-copy-in-progress-has-a-denominator.md)                           | A copy in progress has a denominator                                                                     | accepted   |
| [0145](0145-a-first-copy-is-a-pipeline.md)                                     | A first copy is a pipeline                                                                               | accepted   |
| [0146](0146-a-batched-read-batches-its-lookups.md)                             | A batched read batches its lookups                                                                       | accepted   |
| [0147](0147-a-cached-write-costs-a-commit.md)                                  | A cached write costs a commit                                                                            | accepted   |
| [0148](0148-the-row-arrives-before-the-nudge.md)                               | The row arrives before the nudge                                                                         | accepted   |
| [0149](0149-a-broken-round-is-asked-for-again.md)                              | A broken round is asked for again                                                                        | superseded |
| [0150](0150-the-gateway-was-fixed-so-the-retry-goes.md)                        | The gateway was fixed, so the retry goes                                                                 | accepted   |
| [0151](0151-a-notification-reaches-the-operating-system.md)                    | A notification reaches the operating system                                                              | accepted   |
| [0152](0152-a-plugins-version-is-its-build.md)                                 | A plugin's version is its build, and nobody asks for an upgrade                                          | accepted   |
| [0154](0154-every-room-gets-its-newest-page.md)                                | Every room gets its newest page, behind the chat server's rate limiter                                   | accepted   |
| [0155](0155-a-folder-nobody-wants-is-hidden-not-deleted.md)                    | A folder nobody wants is hidden, not deleted                                                             | accepted   |
| [0156](0156-a-name-match-is-a-tier-not-a-weight.md)                            | A name match is a tier, not a weight                                                                     | accepted   |
| [0157](0157-a-file-is-opened-as-itself.md)                                     | A file is opened as itself, and an open is not captured into the view it came from                       | accepted   |
| [0158](0158-what-a-row-does-not-say-still-reaches-the-copy.md)                 | What a row does not say still reaches the copy                                                           | accepted   |
| [0159](0159-the-agent-edits-a-document-as-markdown.md)                         | The agent edits a document as markdown (its "no references" half superseded by 0176)                     | accepted   |
| [0161](0161-the-export-page-is-loaded-from-loopback.md)                        | The export page is loaded from loopback, not from the public address                                     | accepted   |
| [0162](0162-a-mail-writes-in-what-html-can-show.md)                            | A mail writes in what HTML can show                                                                      | accepted   |
| [0164](0164-drafts-and-deletion-reach-the-server.md)                           | Drafts and deletion reach the server                                                                     | accepted   |
| [0166](0166-a-model-step-waits-for-loading-retries-and-can-fail-somewhere.md)  | A model step waits for loading, asks again, and can fail somewhere                                       | accepted   |
| [0167](0167-a-notification-comes-from-a-workflow-and-is-muted-per-workflow.md) | A notification comes from a workflow, and is muted per workflow                                          | accepted   |
| [0169](0169-the-top-of-the-tree-comes-first.md)                                | The top of the tree comes first, and a connected copy is still a copy                                    | accepted   |
| [0170](0170-the-shell-loads-the-tree-on-demand-again.md)                       | The shell loads the tree on demand again                                                                 | accepted   |
| [0171](0171-an-export-is-made-by-the-cheapest-thing-that-can-make-it.md)       | An export is made by the cheapest thing that can make it                                                 | accepted   |
| [0172](0172-a-desktop-window-draws-the-tree-from-its-copy-first.md)            | A desktop window draws the tree from its copy first, then from the server                                | accepted   |
| [0173](0173-a-plugin-view-may-be-drawn-twice.md)                               | A plugin view may be drawn twice: the copy first, then the server                                        | accepted   |
| [0174](0174-the-window-opens-on-the-shell-this-machine-has.md)                 | The window opens on what this machine has                                                                | accepted   |
| [0175](0175-the-window-is-let-in-on-the-session-this-machine-remembers.md)     | The window is let in on the session this machine remembers                                               | accepted   |
| [0176](0176-a-document-makes-references-again.md)                              | A document makes references again                                                                        | accepted   |
| [0177](0177-a-link-to-a-container-is-drawn-as-a-badge.md)                      | A link to a container is drawn as a badge, in the editor too                                             | accepted   |
| [0178](0178-a-mirrored-room-is-imported-in-order.md)                           | A mirrored room is imported in order, and never backfilled into                                          | accepted   |
| [0179](0179-a-transcript-is-a-window-around-an-anchor.md)                      | A transcript is a bounded window around an anchor                                                        | accepted   |
| [0180](0180-a-graph-is-written-blind-in-three-places.md)                       | A graph is written blind in three places                                                                 | accepted   |
| [0181](0181-a-stored-file-is-compressed-when-that-is-smaller.md)               | A stored file is compressed when that is smaller                                                         | accepted   |
| [0182](0182-the-local-database-lives-on-a-sealed-disk.md)                      | The local database lives on a sealed disk                                                                | accepted   |
| [0183](0183-a-loro-handle-is-not-a-value.md)                                   | A Loro handle is not a value, and the document cache is bounded                                          | accepted   |
| [0184](0184-a-mirrored-thing-keeps-its-own-dates.md)                           | A mirrored thing keeps its own dates                                                                     | accepted   |
| [0185](0185-a-long-import-is-watched-not-drawn.md)                             | A long import is watched, not drawn                                                                      | accepted   |
| [0186](0186-a-message-is-shown-once-its-height-is-known.md)                    | A message is shown once its height is known, and a page holds the reader by a row                        | accepted   |
| [0188](0188-the-copy-must-not-hold-the-main-process.md)                        | The copy must not hold the main process                                                                  | accepted   |
| [0189](0189-the-local-database-reports-its-own-modes.md)                       | The local database reports its own modes, and is set aside rather than deleted                           | accepted   |
| [0190](0190-a-sent-chat-message-is-its-draft.md)                               | A sent chat message is its draft, shown at once and as written                                           | accepted   |
| [0191](0191-an-incoming-message-does-not-wait-for-a-pass.md)                   | An incoming chat message does not wait for a pass                                                        | accepted   |
| [0192](0192-a-notification-can-be-read-by-looking.md)                          | A notification can be read by looking at what it is about                                                | accepted   |
| [0193](0193-a-search-reads-the-path-and-marks-the-name.md)                     | A search reads the path, and marks the name                                                              | accepted   |
| [0195](0195-a-revoked-container-is-pushed-as-unreadable.md)                    | A revoked container is pushed as unreadable, and a copy forgets it                                       | accepted   |
| [0196](0196-deleting-mail-for-good-is-the-owners.md)                           | Deleting mail for good is the account owner's                                                            | accepted   |
| [0199](0199-opening-a-wiki-page-checks-it.md)                                  | Opening a wiki page asks the wiki about that page                                                        | accepted   |
| [0200](0200-a-pasted-picture-is-a-picture.md)                                  | A pasted picture is a picture, not a file in a box                                                       | accepted   |
| [0201](0201-a-page-collects-the-picture-it-stops-holding.md)                   | A page collects the picture it stops holding                                                             | superseded |
| [0202](0202-a-page-collects-its-parts-when-the-text-lets-go.md)                | A page collects its parts when its text lets go of them                                                  | accepted   |
| [0203](0203-undo-is-a-stack-in-the-window.md)                                  | Undo is a stack in the window, and the server holds no state for it                                      | accepted   |
| [0204](0204-the-assistants-edit-is-yours-to-take-back.md)                      | The assistant's edit into a document you have open is yours to take back                                 | accepted   |
| [0205](0205-a-pages-undo-order-outlives-its-view.md)                           | A page's undo order belongs to the page, not to the view drawing it                                      | accepted   |
| [0206](0206-what-a-page-derives-is-placed-like-anything-else.md)               | What a page derives is placed like anything else                                                         | accepted   |
| [0207](0207-a-socket-message-is-stored-as-it-arrived.md)                       | A message off the socket is stored as it arrived                                                         | accepted   |
| [0208](0208-a-tab-has-a-history.md)                                            | A tab has a history, and a narrow view reads in one column                                               | accepted   |
| [0209](0209-a-click-inside-a-view-opens-a-temporary-tab.md)                    | A click inside a view opens a temporary tab                                                              | accepted   |
| [0210](0210-a-phone-reads-the-layout-it-does-not-divide-it.md)                 | A phone reads the layout; it does not divide it                                                          | accepted   |
| [0211](0211-the-phone-runs-the-desktops-core.md)                               | The phone runs the desktop app's core, and a push is sealed before Google sees it                        | accepted   |
| [0212](0212-an-apk-is-a-release-the-instance-serves.md)                        | An APK is a release the instance serves, and it is built in a container                                  | accepted   |
| [0213](0213-a-desktop-window-is-never-the-phone.md)                            | A desktop window is never the phone, and a long menu is a panel on one                                   | accepted   |
| [0214](0214-back-undoes-and-a-notification-is-one-thing-everywhere.md)         | The phone's back undoes, and a notification is one thing on every device                                 | accepted   |
| [0215](0215-the-database-has-a-thread-and-the-window-does-not-wait.md)         | The local database has a thread, and the window waits for neither it nor the VPN                         | accepted   |
| [0217](0217-a-folder-lists-its-mail-one-row-each.md)                           | A folder lists its mail, one row each                                                                    | accepted   |
| [0218](0218-a-share-lands-where-its-type-says.md)                              | A share from another app lands where its type says, and never sends                                      | accepted   |
| [0219](0219-a-read-is-answered-once-and-changes-are-pushed.md)                 | A read is answered once, by whoever holds the data, and every change is pushed                           | accepted   |
| [0220](0220-the-launch-reads-are-asked-once-too.md)                            | The launch reads are asked once too, and a window is let in without queueing                             | accepted   |
