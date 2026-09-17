# Security review — what changed since the last review, 2026-09-17

A review of the new functionality up to `17d822a85f`. The last review (`security-review-2026-09-11.md`)
stopped at `f1d016d7`, 244 commits ago; this one was read from the 7 September audit's base
(`10d185b8`, 374 commits, ADRs 0133 to 0194) and de-duplicated against that audit, the 8 September
protocol review and the 11 September review, so nothing below restates an item one of them records
unless the item changed. Five areas were traced separately: the sync socket and the desktop's copy;
notifications, workflows, reminders and the agent; search, storage, compression, exports, releases
and auth; the desktop app; and the plugin services with the untrusted content they render.
Infrastructure, CI, dependencies and the linter swap were read beside them. Every Medium below was
re-read in the code after it was reported, and is marked CONFIRMED. Nothing was modified when the
review was written; **the fixes came the same day** and are marked against each item below.

**Headline.** No critical and no high. Seven mediums. One is a cross-user read: the calendar's new
server-side export reads a container id taken from the event's own `config`, with the service's
type-wide authority. Two are authority gaps on a shared mailbox and on SMTP. One is a memory
exhaustion on the sync socket. Two lose data rather than leak it: a race in blob compaction, and
offline writes that are refused while the message says they were queued. The seventh is how long a
revoked share stays in a desktop copy, which is on record twice already and has grown. The new
surfaces that looked most dangerous on paper held: search by path, notification scoping, the agent's
operations, the render token, the sealed local database, downloads' program gate, and every renderer
of untrusted text.

## What was fixed, the same day

Every Medium, and twenty of the twenty-three Lows. The commits are on `main`, unpushed, with a test
apiece that was seen failing without its fix.

| Fixed                     | Left open, and why                                                        |
| ------------------------- | ------------------------------------------------------------------------- |
| M1 to M7                  | L9 — the long plugin RPC budget is what an interactive chat import needs  |
| L1 to L8, L10             | L18 — a confirmation would sit in front of every Quit and Install         |
| L11 to L17, L19, L20, L22 | L21 — needs the platform to know which foreign children a mirror made     |
|                           | L23 — the fix is protecting the release tags in GitLab, outside this repo |

Three of those need saying plainly.

**L9 was not a defect.** The 10 s budget was raised deliberately in `81aab00846` (ADR 0154) because
opening a chat room waits out RocketChat's ten-calls-a-minute limiter, and at 10 s the platform
answered 500 and the desktop read the silence as being offline. Restoring a short budget for the
interactive route would put back exactly the failure that raised it.

**L21 is a platform question, not a function.** Destroying only the mirror's own types does not work:
`file` and `table` are what the RocketChat mirror creates under a message for its own uploads _and_
what a person files there, and nothing in a row says which made it. Sparing them leaves every message
with an attachment alive through a reimport, which then writes a duplicate of each. A correct fix
needs a marker the server can read, which is a decision beyond `discardChildren`. (One thing checked
while deciding: a move does not enforce the containment rules — only the cross-owner rule — so the
mirror's existing `setAsideWritten` move into the room is not refused.)

**M2 is enforced in the service, not in the manifest.** Declaring the five mail actions would draw
each in the sidebar's context menu, which is the only thing a declaration does for a permission that
is already `edit`; `admin` is not owner-only either, since pre-0116 grants can hold it. The owner
check therefore lives where the expunge happens, and ADR 0196 records why.

## Medium

### M1. The calendar's server-side export reads any event or notes document, as the service — CONFIRMED

**Fixed 2026-09-17** (`4bbe44e30f`): the export resolves `notesId` only among the event's own children.

`packages/plugins/calendar/service/main.ts:71-91`, `packages/plugins/calendar/src/lib/export.ts:61,89`,
`src/lib/model.ts:262`, `packages/server/src/exports/service.ts:158-196`,
`packages/server/src/containers/routes.ts:250-258`, `containers/acl.ts:266-282`. New in `8096000816`
(ADR 0171).

`ExportService.produce` checks the requester's `view` on the exported container only, then calls the
calendar service. The handler's `notes` reader is `client.getContainerText(fields.notesId)`, and
`notesId` is any string in the event's `config`, writable at `edit`. The service's client carries its
service token and no ticket, so the text route takes the `acl.requireService` branch, which grants
`edit` on every container of a type the calendar declares and on every declared child of one, for
every owner. The text lands in the ICS `DESCRIPTION`.

Scenario: a person sets `config.notesId` on their own event to the id of somebody else's event or
notes document, asks for `text/calendar`, and reads the text in the file. The browser export path
reads as the user and is refused; the cheaper path is not. This is the 7 September M2 again, on a
door that did not exist then.

Fix: have the handler resolve `notesId` only among `iterateChildren(envelope.containerId)`; or mint a
projection ticket for the requester in `produce` and pass it in the envelope, which the service
already knows how to use. Until then, a service export should be refused for a type whose export
reads another container.

### M2. An `edit` grantee on a shared mailbox can expunge the owner's mail on the IMAP server — CONFIRMED

**Fixed 2026-09-17** (`0aed5ffbc2`, ADR 0196): a call that would expunge upstream is refused for anybody but the account's owner, and every move logs who asked.

`packages/plugins/mail/service/main.ts:1078-1108` (`saveDraft`, `trash`, `junk`, `notJunk`,
`emptyFolder`), `packages/plugins/mail/manifest.ts:365-392`, `packages/server/src/plugins/routes.ts:272-273`,
`mail/service/mirror.ts:1142-1226`. New in `518c29129f` (ADR 0164).

The manifest declares `importHistory` and `stopImport` only, so every new action costs the default
`edit` and runs with the owner's IMAP credential. `trash` on a mail already in Trash, or on a server
with no `\Trash`, is a hard `messageDelete` (`mirror.ts:1176-1178`); `emptyFolder` is
`messageDelete("1:*")` on a trash or junk mailbox. The 7 September audit accepted "an `edit` grantee
sends mail as the owner" as ADR 0117's decision. Destroying the owner's mail upstream, where Note's
own trash never sees it, is a larger consequence of the same rule and the same shape as that
audit's M9.

Fix: declare the actions, and make the destructive ones owner-only, or route them through the
platform's trash. At minimum log the acting user beside the account.

### M3. An account left on STARTTLS sends its password in the clear when none is offered — CONFIRMED

**Fixed 2026-09-17** (`8516e1cf9e`): TLS is required on every non-implicit connection unless `MAIL_TLS_INSECURE` is set, and that switch now throws in production.

`packages/plugins/mail/service/imap.ts:756-765`. `requireTLS` is set only when the fallback of
`93d17cc5e0` corrected implicit TLS to STARTTLS. For an account that is simply configured for
STARTTLS, which is the default for every port but 465, it is false, and nodemailer authenticates on
the plaintext socket when EHLO advertises no `STARTTLS`. The comment above the line says so, and
gives the development mailbox as the reason. It predates this period, but it is not in any earlier
report and `93d17cc5e0` is the commit that found it and closed half.

Scenario: anyone on the path between the mail pod and a real submission server strips `STARTTLS`
from the greeting and reads the account password.

Fix: `requireTLS: !implicitTls && MAIL_TLS_INSECURE !== "true"` unconditionally, which leaves the
environment switch as the one way to GreenMail's plain port, and refuse that switch outside
development the way `AUTH_SECRET`'s default is refused.

### M4. Any pong acknowledges a push, so a client that stops reading pins server memory — CONFIRMED

**Fixed 2026-09-17** (`505e0a488d`): pings carry 16 random bytes and only a pong echoing one counts, with a 32 MiB buffered ceiling as the second bound.

`packages/server/src/ws/pacing.ts:88-111`, `ws/gateway.ts:255-263`, `ws/blobs.ts:229-283`. In the tree
since `6862a25546` (8 September); neither later review recorded it.

`acknowledged` resolves on any `pong` event and the heartbeat sets `alive` on the same event. RFC 6455
allows unsolicited pongs. No `bufferedAmount` ceiling is left anywhere in the server. A signed-in
client that opens its 32 sockets, asks for `containersSince {since: 0, blobs: true}` and for its
largest files, stops reading, and writes a pong every few milliseconds is never paced and never
timed out: once the kernel buffer is full, every frame queues in the Node process, up to 64 MiB a
file and 64 files a fetch frame.

Fix: `socket.ping(nonce)` and resolve only on a pong carrying that payload, the heartbeat likewise;
and put a hard `bufferedAmount` limit back as the second bound, terminating the socket past it.

### M5. Two compactors on one blob delete the live object, and the original follows a day later — CONFIRMED

**Fixed 2026-09-17** (`2e9b329a3c`): the losing compactor re-reads the row and deletes its key only when the row does not name it.

`packages/server/src/blobs/service.ts:900-921, 791-810`, `src/cli/compact-blobs.ts:93`. New in
`8a052d76e0` (ADR 0181).

`compactOne` writes to the deterministic key `<storageKey>.zst` and repoints the row conditionally.
A second compactor writes the same key, loses the update, and deletes `key`, which is the object the
winner just made live. The winner's row then names nothing, and `collectSuperseded` removes the
original after the grace period. The queue's keyed job prevents two instances racing; the CLI calls
`compact()` directly with the flag forced on, and nothing stops it beside a sweeping instance or a
second CLI. The runbook's order avoids it and the code does not. L6 below is what happens next.

Fix: in the losing branch delete `key` only if the re-read row's `storageKey` differs from it; or a
per-attempt key; or an advisory lock on the blob id around read, compress and repoint.

### M6. Offline writes are refused while the message says they were queued — CONFIRMED

**Fixed 2026-09-17** (`e93661b58c`): the three write paths run in the offline-token branch with the network attempt switched off, so the write is queued and the invented token still never leaves the machine.

`packages/desktop/src/origin.ts:752-775, 970-1076`, `src/store/offline.ts:458-459`. New in
`45e7d86ab9` (ADR 0175).

Every `/api` request carrying the app's invented offline token returns from `answerWithoutServer`,
which holds the read paths only. `deferIfSend`, `structureOffline` and `layoutOffline` sit after
that return. A page created, a folder renamed or a chat reply sent while the window holds the
invented token is a 503 whose text is "This was queued and will be sent when there is one", with
nothing in the outbox. That is every launch without a network, and every offline session once the
15-minute access token lapses. No test posts a write with an offline bearer, and the offline e2e
suite runs inside the real token's lifetime. Not a confidentiality finding; it is ADR 0043 and 0046
no longer holding, and the edit is lost.

Fix: run the three write paths in the offline-token branch with the network attempt skipped, then
fall through. Add a test that POSTs `/api/containers` with `Bearer note-offline.x` and asserts an
outbox row.

### M7. A revoked share stays in the desktop copy, and the copy now holds more — recorded twice, still open

**Fixed 2026-09-17** (`56ba7ff256`, `cdbcdf5015`, `ccfd187fa2`, `12b77ad7b3`, ADR 0195): a narrowing is pushed as `unreadable`, the copies forget it and re-ask for what is beneath, and a reconnect sweeps what was missed while disconnected.

The 8 September review's L3 and the 11 September review's L6. What is new: the copy now keeps pushed
rows, text, file bytes and documents in every mode, and the two mechanisms believed to cover it do
not. `store/permission-refresh.ts:28-33` says in its own header that it never forgets a row a batch
leaves out. `store/backfill.ts:821-851` diffs the list of share ids only, so a document moved out of
a shared folder is never noticed, and it runs only from the walk, which `main.ts:713-734` starts in
"Everything" mode and at most every six hours. `ws/containers.ts:210-221` still sends a reader who
lost access nothing at all. Three reviews have now named the same fix: on `moved` and `aclChanged`,
send the readers whose `get` fails a list of ids they may no longer hold, and have the desktop forget
each with its descendants.

## Low

Server.

- **L1. Re-authentication before a passkey is waived for an account with no password.** _Fixed (`52eb6b47ec`): a passwordless account must be on a session family younger than five minutes, so it signs in again before adding a passkey._
  `auth/service.ts:663-679`: `if (!user.passwordHash) return`. A stolen access token on a passkey-only
  account enrols an attacker's passkey. Ask for a recent passkey assertion instead. M4's fix is
  otherwise in place.
- **L2. A steer onto a running turn is not checked against the chat's ACL.** _Fixed (`f0d67df758`)._ `agent/turns.ts:324-346`:
  `queueSteering` matches chat id and user id only; `acl.require` runs only on the fallback that
  starts a turn. A grantee revoked mid-turn keeps steering it. Each tool still checks its own
  container as that user, so the residue is writes into the transcript. Verified in the code.
- **L3. The steering queue has no bound.** _Fixed (`f0d67df758`): 16 entries and 1 MiB, enforced in the update's own condition._ `turns.ts:337-346`, `protocol/src/agent.ts:363`: 100,000
  characters a frame, no count, no pacing, all of it handed to the model at the next round. Only the
  turn's own user, or a plugin in their page.
- **L4. The trash listing shows ancestor titles unfiltered, and defaults `permission` to `edit`.** _Fixed (`4d519b8c4b`)._
  `containers/trash.ts:90-134, 256-271`. A `view` grantee who trashes a page sees the titles of the
  owner's private folders above the share; after a revoke the entry still lists title, type and
  `config`. `restore` re-checks. Older than this period and in no earlier report.
- **L5. A live push frame resets the desktop's watermark to 0 and marks every level listed.** _Fixed (`cdbcdf5015`, `ccfd187fa2`)._
  `ws/containers.ts:219` sends `watermark: 0, complete: true`; `desktop/src/main.ts:603-615` takes
  both at face value. Every reconnect then costs a full ACL-scoped copy, and a copy cut short is
  marked whole, against ADR 0135 and 0136.
- **L6. Re-uploading a file whose stored object is missing wedges a compacted row.** _Fixed (`2e9b329a3c`), which also points a row back at its original when only the compressed object is gone._
  `blobs/service.ts:181-270`: the bytes are written to the `.zst` key and `encoding` is not reset, so
  every read fails in the decompressor and every later upload is a 409. M5 produces the precondition.
- **L7. Compaction holds a whole file in memory, twice.** _Fixed (`2e9b329a3c`): a 64 MiB ceiling, and the undo path streams._ `blobs/service.ts:900-901, 983-985,
1278-1296`, bounded only by `MAX_UPLOAD_BYTES` (256 MiB) on a 2 GiB API pod. Skip rows above a
  ceiling or stream.
- **L8. Catch-ups sit outside every rate limit and a client-chosen `since` drives full scans.** _Fixed (`cdbcdf5015`): 30 a minute per account with a burst of 20, delayed rather than refused._
  `ws/gateway.ts:466-481`, `ws/containers.ts:54-57, 116-136`. 32 sockets looping `since: 1` is about
  64,000 feed pages a cycle. A per-account budget across sockets.
- **L9. The plugin RPC timeout went from 10 s to 120 s for user-facing calls too.** _**Left open**, deliberately; see above._
  `plugins/registry.ts`. Keep 120 s for the export job and a short budget for the route.
- **L10. The 7 September M1 is unchanged and the batched text read widens it.** _Fixed (`2d0ba60119`): random tickets, bound to the plugin they were issued to._ `containers/text.ts:599`
  still mints `pt_<counter>_<8 hex>`, and `projectMany` keeps eight walks' tickets live at once.

Desktop.

- **L11. The download program list has gaps, and any type off it can be remembered as safe.** _Fixed (`933428806b`)._
  `desktop/src/downloads.ts:108-190, 252-258, 416-427`. Missing: `.chm`, `.iqy`, `.slk`,
  `.appinstaller`, `.rdp`, `.library-ms`, `.search-ms`, `.theme`, `.mst`, `.wsc`, `.sct`, `.xbap`,
  `.terminal`, `.tool`, `.webloc`, `.inetloc`, `.mobileconfig`, and `.html`, `.mht`, `.svg`. Offer
  "don't ask again" only for an allowlist of viewer formats, so the default does not rest on a
  denylist being complete.
- **L12. Bidi override characters survive `safeFilename`.** _Fixed (`933428806b`)._ `downloads.ts:530-537`.
  `report‮fdp.exe` reads as `reportexe.pdf` in the list and the dialog. The gate still classes it
  a program. Strip the `Cf` code points.
- **L13. A plugin can drop files into Downloads unprompted, and open a "known" type with no dialog.** _Partly fixed (`933428806b`): the five viewer formats now ask once. No download cap was added._
  `main.ts:296-301`, `downloads.ts:290-367, 416-419`. ADR 0194's model, and a browser's; `.rtf`,
  `.epub`, `.tif` and the video containers have enough viewer history to be "unknown" at no cost.
- **L14. A plaintext server URL stored before the H1 fix is never re-checked.** _Fixed (`de466e7dff`): such an app opens the setup page instead of that shell, and the updater never dials it._ `main.ts:1132-1134`
  refuses `http:` inside `note:configure` only; `session.ts:112-114` returns what `session.json` holds
  and the shell source and the updater use it. Check at `start()`.
- **L15. `clock.ts` runs `reg` and `defaults` by bare name** _Fixed (`38a11c3b0a`)._ on every window load
  (`clock.ts:60-76`). Use the absolute paths. The Windows search order was not verified.
- **L16. A server change leaves the outbox, and the outbox follows the person to the new server.** _Fixed (`915de211ff`): the queue, the set-aside database and other accounts' copies go, and the dialog says so._
  `main.ts:1091-1093, 1192-1201`, `sync/courier.ts:65-87`. A message queued for one instance is posted
  to the next one's plugin RPC. Other accounts' copies and the set-aside database also survive a
  dialog that says the copy is deleted.
- **L17. The log and `downloads.json` are written at the default mode** _Fixed (`7ea66eb84c`, `933428806b`)._ and carry the account's email,
  profile paths and the server origin (`logger.ts:38`, `downloads.ts:450, 517`); `session.json` is
  0600 on purpose. No token or password reaches a log line.
- **L18. `note:quit` and `note:update {install}` are one unchecked call from any plugin.** _**Left open**, deliberately; see above._
  `main.ts:1513-1536`. Nuisance; the feed is still the configured server's alone.

Plugins.

- **L19. The mail sanitiser does not cover `xlink:href`.** _Fixed (`afc51e0c20`), with `srcset` and remote media taken off too._ `mail/src/lib/html.ts:123-165`. An SVG
  anchor keeps any scheme and navigates the reader frame in place, in a browser. No script runs.
  Treat it as `href`; strip `srcset` and media `src` while there.
- **L20. MediaWiki picture mirroring follows redirects off the checked origin, with no size bound.** _Fixed (`1b85908f54`): five hops, each re-checked, and a 64 MiB ceiling._
  `mediawiki/service/mediawiki.ts:895-917`, `mirror.ts:1245-1290`. The 7 September L9's class, new in
  `2acbef95d6`. The bytes are stored `safety: "safe"`.
- **L21. A RocketChat import destroys what people filed under a mirrored message, past the trash.** _**Left open**; see above._
  `rocketchat/service/mirror.ts:1296-1297`, `server/src/containers/service.ts:1199-1235`:
  `discardChildren` seeds on the service's types and destroys every descendant of any type. The
  manifest allows `file` and `table` under a message, and `reimport` is undeclared, so `edit`.
- **L22. A plugin's `toMessage` HTML reaches the sent mail unsanitised.** _Fixed (`d9a44e8bb5`): an allowlist sanitiser at the splice._
  `plugin-api/src/plugin.ts:20-30`, `editor-document/src/editor/outbound.ts:350-358`,
  `mail/service/imap.ts:843-846`. The two shipped implementations escape correctly, and headers
  cannot be injected. The contract is prose only.

Pipeline.

- **L23. The registry cleanup token is now advised "masked", not "protected".** _**Left open**: the fix is a GitLab setting, not a change here._ `.gitlab-ci.yml:325`,
  `infra/tofu/README.md`. It is a Maintainer `api` token and the pipeline runs on any `v*` tag, so
  whoever can push a tag can read it. Protect the release tags and the variable together.

## Info: decisions, recorded so they stay decisions

- `read_workflow` returns a graph's full node config at `view` (`agent/operations/workflows.ts:153-160`).
  That is what the canvas already shows a `view` grantee. Whether any step config can hold a
  credential constant was not traced.
- A plugin view decides what is "on screen" for read-when-opened (`ctx.ui.showing`, ADR 0192), and any
  page code can raise an OS toast with its own text, clamped and rate-limited; a click carries an id
  and never a URL. Both are inside "a plugin acts as the user".
- An `edit` grantee on a shared calendar changes when the owner's reminder workflow fires
  (`calendar/service/reminders.ts:60-79`); the run is the owner's. The 7 September M10 in a new place.
- The quota and the storage accounting disagree about whom they charge: `USER_QUOTA_BYTES` is keyed on
  the uploader and checked at ticket time only; `storage_usage` is keyed on the owner and limits
  nothing; CRDT bytes are counted and never limited.
- The export page's requests pass through a loopback proxy that keeps `X-Forwarded-For`
  (`render-service/src/shell-proxy.ts:203-228`), and the render pod is inside `TRUSTED_PROXIES =
pod_cidr` (`infra/tofu/env.tf:60`). Only the instance's own plugin code runs in that page.
- The sealed local database defends against reading a stolen disk, not against rolling a block back
  (`sealed-fs.ts:499-568`). Snapshots are plaintext into a directory a native dialog chose.
- Any page script can obtain the remembered offline session for 14 days (ADR 0175). The token never
  reaches a server, and the refresh cookie is in no answer.
- The desktop's TLS verifier takes every code Node reports as `UNSPECIFIED`, not only the IP
  name-constraint case, and does not check key size, a CA's `keyUsage` or revocation
  (`tls/verify.ts:85-189`).
- No IPC handler checks `event.senderFrame`; the 7 September L13 stands, and the bridge behind it now
  also carries `notify`, `downloads`, `quit`, `update` and `clock`.
- The SMTP fallback's "remembered" mode lives on a provider built per send, so it is never
  remembered, and no downgrade can be either.
- Source dates (ADR 0184) are display and ordering only, and writable at `edit`.

## Dependencies

`npm audit`: 15, of which the two highs are the `lodash-es` and `nanoid` under `@excalidraw/excalidraw`
that the audit left open for want of a fixed release. New since then and fixable: `@vitest/mocker`
(moderate, path traversal in the redirect mock, test-time only, `npm audit fix`). `esbuild` under
`drizzle-kit` is a development server advisory. The linter swap to `oxlint` dropped one custom rule,
the ban on secure-context APIs, deliberately and with the shims it guarded.

## Checked and sound

Sync socket: the first copy, the feed and `announce` filter per reader; render tokens are refused
every new frame; blob bytes check `view` on the named container per item with caps at both ends;
socket writes use the route's schema, re-check `edit`, take `ownerId` from the parent, and answer
only the connection that asked; batched reads keep a verdict per id.

Notifications, workflows, agent: every notification route and query is keyed on the principal; an
emit re-checks the recipient's `view`; sources are filtered through `filterReadable`; bodies are
text. A reminder's user id is the platform's own row. Steer, abort and finalize are keyed on chat and
caller. Memory is read as the prompting user and refuses a shared folder. Document operations and
`write_workflow` check as the user first. The model name goes in the body, the URL comes from config,
retries are bounded at three.

Search, storage, exports: the path counts only where the searcher owns the root, the indexed path is
never returned, and the shown path is cut at the highest readable ancestor. Every `sql.raw` wraps a
constant; no regex is built from a query. The marking helpers escape and the client re-splits on its
own marker; nothing reaches `v-html` anywhere in the tree. Only bytes the server compressed are ever
decompressed, digests are over plain bytes, and no `Content-Encoding` is set. The render token is a
signed, expiring token bound to user, container and job, so the ticket weakness does not apply; the
loopback proxy refuses `/api/internal` after decoding. `exportedFrom` closes the trashed and self
cases. Release pruning is admin-only and cannot leave its prefix. The server does not know the
offline token and its verifier rejects it. The error handler echoes server-built details only.

Desktop: the launch secret is checked before routing and on upgrade; the H1, M5 and M6 fixes are
intact; the offline token is never forwarded and the refresh cookie is in no response; the shell
cache is keyed by server; downloads open by id of a completed entry only, the program dialog cannot
be remembered, and the trust file is re-validated on load; the local database key is random, wrapped
by `safeStorage`, and every block including the WAL and the set-aside copy is AES-256-GCM with the
file id and block index as AAD; the setup page has a strict CSP and goes through `note:configure`.

Plugins: the custom SMTP socket keeps nodemailer's verification, SNI and hostname check; nodemailer
strips CR and LF from headers and refuses them in envelope addresses; the 7 September M2 fix holds
and now covers inline parts and RocketChat uploads. The mail reader's sandbox, CSP and image blocking
are unchanged by the dark surface, and its `srcdoc` interpolates computed colours only. RocketChat
tokens are sealed or in memory, the session cache is keyed on the credential, the upload room comes
from the checked container, and nothing in its views renders HTML. Wikitext becomes a typed AST with
`https?` and `mailto` links only.

Infrastructure: Redis has a generated password that rotates with its clients; every job, backup and
plugin service runs non-root, read-only, capabilities dropped; the instance has a private CA with a
critical name constraint, whose key goes into the Secret and a private temporary directory only.

## Not verified

Electron's escaping of a toast body for libnotify; the Windows search order for a bare executable
name; Chromium's handling of reserved device names in a download's filename; whether Electron sets
the macOS quarantine attribute; whether Chromium blocks a `javascript:` popup from a sandboxed frame
without scripts; whether a stopped workflow run interrupts a model step between retries; PGlite's
`loadDataDir` extractor. Nothing was run against a live stack, and no Electron window opens on this
machine.

## What is left to do

1. **Smoke-test the desktop app on a real machine.** No Electron window opens on this box, so M6,
   L11 to L17 are typechecked and unit-tested only. Worth driving by hand: a write made in a window
   launched with no network, and the queue draining on reconnect; the new dialog for a `.html` or
   `.svg` download and the "don't ask again" path for `.rtf`; an installation whose stored address is
   plaintext opening the setup page; a server change emptying the queue.
2. **Rebuild and sync the plugins** before the dev stack shows any of the mail, calendar, mediawiki or
   chat changes.
3. **L21** needs a decision about how a mirror marks the children it made, then the fix.
4. **L23** needs the release tags protected in GitLab, after which the cleanup token can be protected
   too.
5. The Info items above are decisions, not defects, and stay as they are.
