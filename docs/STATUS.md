# Status

What actually exists, as opposed to what is planned. Update this at the end of every session.

**2026-09-10 (last): the five-minute restart is gone, and the retry with it.**

The DGX LiteLLM proxy was being restarted every five minutes at `:04` past, ~20s each time, ~7% of
the clock — measured, reported, and now fixed on their side. Verified before touching anything: 1339
TCP probes over 16 minutes across four `:x2:04` boundaries, zero failures on all three targets, and a
238-second streaming agent turn that completed without a single retry firing. Ollama's one-second
stall at `:04` is gone too, which is the tell that the periodic job itself went rather than the proxy
merely surviving it.

So ADR 0149's retry is removed whole (ADR 0150): `ProviderError.retryable`, the status
classification, the `open`/`read` split, the attempt loop, its three constants, the test seam and the
`retrying` wire event. Every one of those numbers was cut to fit that cron — 25 seconds is the length
of one restart, not a general backoff — and the wire event was a permanent obligation on every client
for a fault measured once. ADR 0149 keeps the measurements if it ever comes back.

**What to watch for:** `TypeError: terminated` / `SocketError: other side closed`, or `500 upstream
command exited prematurely`, in the server log. Either means the fault returned, and the response is
to re-measure it rather than reinstate the old constants.

**2026-09-10: a round the gateway cut is asked for again, three times at most.** Removed the same day — see the entry above.

The institute's DGX proxy closes the HTTP response mid-generation when a vLLM backend behind it
exits, and a bare `curl` gets the same treatment — `curl: (18) transfer closed with outstanding read
data remaining` at 265s, cut mid-`reasoning_content`. `qwen-35-122B` names the cause in an error
document: `500 upstream command exited prematurely`. `ollama_chat/gpt-oss:20b` is not a vLLM
deployment and finished the same prompt every time.

The turn used to die with it, and the expensive part was not the failure. One user's turn lost eight
completed tool calls and 112 seconds of thinking to a single FIN, with the tool results still sitting
in `state.messages`, un-lost — the loop had no way to say "ask that again". It says so now: ADR 0149,
three attempts at any one round and four retries across a turn, `ProviderError.retryable` deciding
which failures are worth it, and a `retrying` event so the client drops the half-streamed reasoning
before it is said a second time.

**The backoff is 3s then 25s because it was measured.** Polled once a second through one of these:
the proxy stopped accepting connections at 17:52:04 and answered at 17:52:35 — 31 seconds, the whole
proxy — and the streaming client did not notice until 17:52:14. The first numbers (1s, 3s) retried
twice into a dead proxy both times. Verified live afterwards: a turn that would have died at round 5
waited, landed its third attempt on a recovered gateway, wrote its workflow and answered.

What it does not fix is a gateway that is down, deliberately — 28 seconds is too short to ride out an
outage measured in minutes, and a turn that takes twenty minutes to discover a dead proxy is worse
than one that says so.

**2026-09-10: an app _launched_ with no server still never dialled.**

The announcement added earlier that day was necessary and not sufficient — there was no change to
announce. An app that starts offline signs the window in itself, and that placeholder is what a
window says `hello` with; the gateway is right to refuse to dial with it, and nothing replaced it,
because an access token is swapped when something refuses it and offline nothing refuses. The
reporter's log says it exactly: reachable at 11:32, still not dialled at 11:37, no
`dialling the server` line in between, while the copy walked the instance happily over HTTP.

`state/probe.ts` does it now. It already learns the moment the server is reachable and already spends
that proof on the socket — `reconnectNow`, which is the browser's half and does nothing here, because
the desktop window's socket ends in the main process and never went anywhere. The app's socket is the
one that is down, and the window is the only party that can obtain a credential. `ApiClient` grew
`sessionIsOffline` (read from `x-note-offline` on the answer that carried the session) so the trade
happens once and only when there is a placeholder to trade.

**The settle is the test**, and it is why the first attempt looked fixed and was not: a page still
holding failed work retries it the instant the network returns, gets a 401 on the placeholder and
refreshes by accident. The regression test in `e2e-offline` leaves the window alone for twenty
seconds first. A/B with an explicit rebuild each way: thirty seconds holding no credential with the
fix out, three seconds with it in.

`connectUpstream` also says when it is not dialling and why. It returned in silence, and in a log
full of detail the only evidence was the _absence_ of a line — which you have to already suspect to
notice.

Green: lint, typecheck, 457 unit tests across client and `sync.test.ts`, and the new spec. **The dev
stack died at 13:49** during the release build and was restarted; a `test:offline` failure that looked
like the fix was the stack being down, which is worth checking first.

**2026-09-10 (later still): win-x64 1.0.5 is published.**

Carries the three main-process fixes of the day: the projection's blob dedupe and its row-by-row
retry, and the walk warming the five answers the shell asks for on every launch. `Note Setup
1.0.5.exe`, **130,665,055** bytes, sha512 `307np6WW…`, `nativeContract` 3, build about two minutes.

Verified before the token was minted rather than after: `grep -aF` on the asar for `launchRoutes`,
`a batch of blobs went in one at a time` and `could not keep which blob a container references`, and
for the notification URL carrying the shared page size — `url("notifications", { limit:
String(NOTIFICATION_PAGE_SIZE) })`, which is the one that would silently warm a row nothing reads if
the two sides disagreed. The 1.0.4 artefact's digest was recorded before `rm -rf dist/desktop`, so
the new one differing is evidence rather than an assumption. Feed sha512 matched the bytes, and a
download **through 4242** came back byte-identical. Token revoked; no live tokens remain.

The gate before it: 1753 unit tests across server, ui, plugins and container-model, 835 across
desktop, client and protocol, and `npm run test:offline` at **24 of 24**. The browser e2e suite was
not run — it owns the stack and deletes fixtures, and a desktop app was attached to this one.

**2026-09-10 (later): two more offline faults, found behind the first one.**

Both were reported while checking the blob fix below, and neither is related to it.

**The app relaunched with no server and never dialled again.** From the log: not one
`dialling the server` line after a relaunch, while the copy caught up from the change feed three
minutes later — HTTP perfect, the socket never attempted. The desktop gateway holds no credential of
its own and signs in upstream with whatever a window last said `hello` with; a window that starts
offline says hello with an **offline token**, which it is right to refuse to dial with, and
`serverAnswered` returns early for the same reason. The window then refreshes over HTTP the moment
the server answers and had no way to say so: `reauth` was only ever sent in answer to
`reauthRequired`, which comes from the server this gateway is not connected to. The window's socket
ends in that process and stays open, so it never says hello twice either. A deadlock that ends only
by restarting the app while the server happens to be up — and `gateway.ts` already named the accident
that used to hide it, the shell rebuilding its socket every six seconds. The shell announces a changed
credential now; the gateway's `reauth` handler was already written for it and nothing there changed.

**A copy emptied and refilled leaves the shell without its own bootstrap.** Five routes are `copy`
and unwalked, because their URL never varies and an online launch stores the identical key — true
while the copy is only added to, false the moment `LocalStore.clear()` runs, which is what setting
the offline copy to Nothing does. Relaunch before the window has been online again and there are no
container types, no instance settings, no layout and no notifications. The walk warms them beside
the plugin registry, which had been doing exactly this alone; the notification page size moved to
`@note/protocol`, because a URL-keyed copy needs both sides to name the same number.

Green: typecheck, lint, format, and 835 tests across `packages/desktop/test`, `packages/client/test`
and `packages/protocol`. Both fixes are `packages/desktop` and `packages/client`, so the socket half
reaches installed apps at their next launch and the walk half needs a release.

**2026-09-10: a PDF that would not open offline, and one blob in two roles.**

Reported against the desktop app on a machine holding the whole instance: click `sample.pdf` with no
server and get "There is no server, and this has not been copied to this machine yet", after
switching the offline copy to Nothing and back to Everything and watching it finish. It was neither
the copy nor the app. `blob_reference` is unique on `(blob, container, role)`, so a container
legitimately references the same bytes twice — a mirrored RocketChat channel holds each avatar as
`content` and as `avatar:<name>`, a file holds one as `content` and `export` — and the listing names
no roles, so it served the blob once per role. 43 rows and 26 blobs for one channel here.

The reader that could not survive it is the copy. `Projection` writes a listing into `container_blob`
keyed `(container_id, blob_id)` as one `insert … on conflict`, and Postgres refuses a conflict key
that appears twice in a statement (`21000`). The drain deletes every listed container's rows before
inserting any of them, so **one repeated id emptied the attachments of its whole batch** and threw
past the search bodies after it. The copy then reported `state: "done"` over 10,120 containers with
no files in it, and `GET /api/blobs/:id` — which `FileView` reads for the safety flag before it will
fetch a byte — answered "not copied yet" for every file on the disk. One `warn` line in
`desktop.log` was the entire evidence, and the settings panel said the copy was complete.

Fixed at both ends, and each was verified by putting the bug back. The listing is distinct now, in
the single and the batched shape. And the copy deduplicates by its own key rather than trusting the
answer, because it is the side that has the constraint — plus the write now follows the rule the
container rows in the same method already followed: a batch the database refuses is retried a row at
a time, so a row it truly refuses costs itself and not the twelve thousand around it. That second
change is the one worth keeping: it is the difference between the bug and the outage it caused.

The server half alone rescues an already-installed 1.0.4 — verified by copying the offending channel
and the file together through the real `LocalOrigin` with the desktop fix backed out. No release is
needed for it; the desktop half ships with the next one.

Green: typecheck, lint, format, and 1042 unit tests across `packages/server/test` and
`packages/desktop/test`. The browser e2e suite was not run — it owns the stack and deletes fixtures,
and a desktop app was attached to this one at the time.

**2026-09-10: an unread badge that would not go away, and the ordering behind it (ADR 0148).**

Reported as a chat bug — open a room with unread messages and the number stays on it until the page
is reloaded — and it was not in the chat plugin. The plugin does the right thing: opening a room calls
its service, which tells RocketChat and then zeroes `config.unread`, and the rail redraws when the
container change arrives. What arrived first was the wrong frame.

`containerChanged` and the row that carries the new state were sent **side by side**, two
fire-and-forget tasks started in the same tick. The nudge costs one ACL resolve and the push costs a
row read per user, so the nudge won — measured over a real socket against the development instance,
by 2–4ms, every time. That was harmless while a nudge meant "go and ask the server". ADR 0141 is what
made it a bug: the shell answers a plugin's `containers.children` out of the copy those rows fill, so
a plugin doing exactly what a nudge tells it to do re-read the state the change had just replaced.
The row landed two milliseconds later with nobody left to look at it.

So the fix is one line of ordering in two places — `http/app.ts` for a local change,
`ws/sync.ts` for one off the bus — and the rest is saying why. One socket carries both frames and the
shell applies a row synchronously, so ordering the sends orders the effects. `onChanged` now documents
the guarantee it always should have had.

**Every plugin that refreshes on a nudge had this**, not only chat; the rail is where a human noticed.
Verified the way ADR 0137 was: a real unread message posted into the development RocketChat, driven
with Playwright, badge on screen before and gone on the click after — and identified in the first
place by a second, content-free `PATCH` to the same room clearing a badge that the room's own zeroing
had not, which is what distinguishes an early read from a lost update.

Server 699, client and shared 488, plugins 858, the rest 947 — all green, with the ordering regression
test checked by putting the bug back. The browser e2e suite was not run: the user's dev stack is up
and `test:e2e` attaches to it and deletes its fixtures.

**2026-09-10, win-x64 1.0.4: the copy is 3,900 containers a second (ADR 0146, 0147).**

Asked for more, and there was more — measured with a V8 CPU profile and route-by-route attribution
rather than guessed. Four things, in the order they were the bottleneck:

- **`GET /api/containers/blobs`** was the last route paying per container: sixteen concurrent
  `listForContainer` calls at a time, each a permission walk to the root and a join. The batched form
  already existed for the socket push (ADR 0140), whose comment said a route "making requests over a
  network" was right to pay the per-item cost. **338ms → 6ms** for a hundred containers. The push and
  the route need opposite meanings for absence, so the shared query is private: `listForContainers`
  omits a container that references nothing, `listEachContainer` keeps the empty list, because the
  copy stores that under the container's own URL and would otherwise ask again every pass.
- **A commit per cached write.** `node:sqlite` is synchronous, so this was not merely time spent, it
  was the app not doing anything else: 30,703 writes, 4,244ms. Grouped into one transaction per turn
  of the event loop → 1,549ms (ADR 0147).
- **The key re-derived on every seal.** `createCipheriv` makes a `KeyObject` out of raw bytes each
  call, 60,000 times a copy: 1,549 → 710ms.
- **`match` splitting two hundred route patterns per call**, 30,000 times — 5% of the client process.
  Prepared once, bucketed by method. Pooled nonces took the writes to 584ms.

The copy of the 10,111-container account, end to end with a real store and index: **2.7s, about 3,900
a second.** It was 14.5s and 690/s at the start of the day, and 90s and 112/s before any of this.

`Note Setup 1.0.4.exe`, 130,662,647 bytes, sha512 `5O7/H/HW…`, `nativeContract` 3. Cleared
`dist/desktop`, checked inside the artefact both ways — the asar carries `this.grouping`,
`createSecretKey`, `noncePool`, the statement cache and `byMethod`, and has lost
`randomBytes(nonceBytes)` and `createCipheriv(algorithm, this.key`. Feed against disk, byte-identical
download through 4242, token revoked.

Everything green: desktop 341, client+protocol 488, server 698 (2 skipped), typecheck, lint, format.
`test:offline` 23 of 24 — the same "keeps the new row across a reload" as yesterday, which passes on
its own and fails in a full run because **Home now has more top-level rows than the virtual list
mounts** (38 in the DOM, the newest fixture below the window). That is the accumulation this file
describes further down, and it is now permanent rather than intermittent: the instance's Home level
wants clearing, or that spec wants a fixture that does not sort last.

**Where the time goes now**, for whoever picks this up: `/api/blobs/:id/content` and
`/api/blobs/:id/source`, one request per blob each. Pricing `source` out of a copy on this instance
changed nothing measurable — there are 81 file containers — so it is left alone, but on a file-heavy
instance it is one request per file per copy and the same defect class ADR 0146 is about.

**2026-09-10, no release needed: the batched reads batch their lookups (ADR 0146).**

The entry below made the copy six times faster and turned the question into "what is the bottleneck
now". It was `GET /api/containers/texts` — 40% of a first copy's wall clock — and the cause was a
`for` loop calling the single-container path once per id. ADR 0133 batched the wire and left the work
alone.

Per container, before any of the actual work: an ACL walk to the root, the container's row, and (for
the two exactly-keyed layouts) the CRDT log position. Measured: **2.91 queries and 3.3ms**, and a
warm projection cache saved **none** of it, because two of those three exist to build its key —
twenty identical requests for the same hundred documents cost 329ms each. It was not the plugin
services either, which is what the loop was written to protect: `document` (never leaves the process)
3.2ms, `rocketchat-message` (a real RPC) 3.4ms. Same hundred containers: 318ms as one request, 45ms
as ten concurrent requests of ten.

`GET /api/containers/crdt` had the identical fault — 2.47 queries and 2.4ms per container — under a
byte-budget loop that is worth keeping serial.

Both now do the guard (`resolveMany`/`resolveActorMany`), the rows (`ContainerService.rows`) and the
log positions (`CrdtService.logPositions`) once for the batch. Text projections then derive eight at
a time — the burst concern was answered, not dismissed — and the snapshot loop stays one at a time so
the budget can decide where to stop.

Five consecutive copies of the 10,111-container account after a server restart, same box, same
account:

|                             | cold      |      |      |      |          |
| --------------------------- | --------- | ---- | ---- | ---- | -------- |
| a loop of `project()`       | 513/s     | 540  | 752  | 695  | 677      |
| texts batched               | 623/s     | 868  | 1036 | 1101 | 1073     |
| texts and snapshots batched | **823/s** | 1182 | 1175 | 1225 | **1268** |

Server-side only, so it reaches every installed app on its next launch — 1.0.3 is still the installer.
Server suite 698 passing, 2 skipped. The two ACL tests fail if the row map is bypassed with an
unguarded read, which is how they were checked.

**What is next, measured rather than guessed.** On a warm server the copy is now 9.9s for 10,111
containers, of which the client's own synchronous SQLite writes and AES sealing are **5.0s — half the
wall clock**, up from a third, because it no longer overlaps with waiting for the server. The
snapshot exports are the largest remaining server-side item.

**2026-09-09, win-x64 1.0.3: the first copy is a pipeline (ADR 0145), and the files bar stays.**

The denominator above showed the rate, and the rate was **112 containers a second** — "why is copying
the containers so slow… in the end I need performance to be able to sync hundreds of thousands of
containers". Nothing was broken; the shape was wrong in three places, and none of them is visible in
any one method.

`copyEverything` paged the whole readable set into an array and _then_ fetched bodies for it, so the
bar sat at zero for the whole of the paging (a second on ten thousand containers, a minute and a half
on a hundred thousand — the other half of the same report, "the copying containers for a while did
show no progress"). A chunk's four requests were awaited one after the next, one chunk at a time:
measured per thousand containers, 5.3s of texts + 0.5s of blob listings + 2.7s of content snapshots +
0.5s of tree snapshots = 8.9s, which is exactly the 112/s that was reported. And every projected row
was its own round trip to PGlite — five per container on a first copy, plus `markManyListed`, which
`copyEverything` calls once with _every id in the copy_.

It is now a producer, a bounded queue and eight consumers: a page's bodies are fetched while the next
page is being listed, a chunk's four requests go out together, and the projection writes two hundred
rows per statement (a batch the database refuses is retried row by row, so the per-row error handling
is unchanged). Measured end to end on the same box — the real `Backfill`, the development instance's
10,111 readable containers, a real store and index underneath:

|                                 | containers/second | 10,111 containers |
| ------------------------------- | ----------------- | ----------------- |
| before                          | 112               | ~90s              |
| pipelined, requests in parallel | 493               | 20.5s             |
| and projection writes batched   | **708**           | **14.3s**         |

Six times faster; a hundred thousand containers is about two and a half minutes. The extrapolation to
three hundred thousand is an extrapolation — the largest account this repo can measure holds 16,733 —
and ADR 0145 says what to watch when somebody has one that large.

**And the files bar stays for the whole sync**, which was reported again: "the files progress bar
still disappeared, even though the copying the contents is still doing sth". `waiting` is a queue
depth, so it is legitimately zero whenever the queue drains, and dropping the _track_ on that was the
same mistake as dropping the row. A drained queue is genuinely 100% of what the file copy knows
about, so it is drawn that way and the count says what stops it meaning "done": "105 here — more come
with the containers". Verified in a browser rather than in a test: both tracks drawn, the containers
indicator at 36% of 10,111 and the files one full.

`Note Setup 1.0.3.exe`, 130,659,946 bytes, sha512 `pSVgbOk7…`, `nativeContract` 3. Built on a cleared
`dist/desktop`, checked inside the artefact in both places — the asar carries `queuedChunks`, `class
Signal`, `rowsPerStatement` and the `uuid[]` cast, and has lost `all.push(...answer.rows)`;
`resources/shell` carries "a few batches of up to" and "more come with the containers" and has lost
"Now on a batch of up to". Feed against disk, byte-identical download through 4242, token revoked.

`test:offline` was 23 of 24: "keeps the new row across a reload" failed on `expand` not finding the
_fixture root_ after a reload, and passes on its own. That is the accumulation flake this file
describes two entries down — the sidebar is a virtual list and the fixtures pile up — not this
change, which does not run in that suite's copy path.

**2026-09-09, win-x64 1.0.2: the copy has a denominator (ADR 0144).**

Everything the panel reported counted what had already happened, and on a first copy `containers` and
`discovered` are the **same number** — `copyEverything` reports both as `all.length` — so the bar read
`10111 of 10111` at 100% from the first page. No arrangement of two past-tense numbers answers "how
much is left", which is why three shell-side attempts each said nothing in a different way.

The number was there and being discarded: `ChangesService.firstCopy` materialises `readableSet` in
full to slice a page out of it, so `readable.length` is the whole job. It now rides both paths that
fill a copy — `firstCopySchema.total` for the walk, `syncContainersSchema.total` on every frame of a
first copy for the push — optional at every hop, with absent kept distinct from zero.

A second fault underneath it: `copyEverything` set the numerator to **rows fetched** (eleven requests
for ten thousand containers) and then ran the loop that fetches every text projection, document and
file byte in silence. That loop is where a first copy spends its minutes. The numerator counts
containers _finished with_ now, as `walkFrom` always did, and the body loop names its batch and
carries a `bodies` phase.

Verified against the live instance before publishing: `GET /api/containers/all?limit=2` answers
`total: 10111`, which is the same number that account had been showing as its numerator.

`Note Setup 1.0.2.exe`, 130,655,948 bytes, sha512 `EbYJQSql…`, `nativeContract` 3. Built on a cleared
`dist/desktop`, checked inside the artefact (`answer.total`, the `bodies` phase, `batch.total`, and
the reworded phases in `resources/shell`), feed against disk, byte-identical download through 4242,
token revoked. **An app on 1.0.1 is offered this one**, which 1.0.0-over-1.0.0 never was.

**2026-09-09, the copy panel drew two instantaneous numbers as if they were totals.**

Reported from a real first copy: the files bar "disappeared, probably after it finished", the
containers line read **10111 of 10111** while still walking, and "Now at “Delta”" sat there twenty
seconds. One mistake, three faces.

`discovered` is not a total — it is what the pass has heard of, and `Backfill.initial` (ADR 0136)
reports it as `all.length`, the _same number_ as `containers`. So the bar was pinned at 100% for the
whole of a first pass. A ratio is drawn only when something is known to be ahead now; otherwise the
count is the report and the bar is indeterminate.

`waiting` is a queue depth, not a remaining count: it hits zero every time the file queue drains
before the next listings arrive, so the files row blinked out and then vanished. The row stays now;
the bar is what goes when nothing is outstanding.

And "Now at X" was naming `chunk[0]` of a chunk of up to `CONTENTS_LIMIT`, which then spends that
whole chunk's cost — children, texts, blob bytes, documents for all hundred — before the name moves.
Twenty seconds was a hundred containers, not one.

All three are shell-side, so they reach an installed app on its next launch with no installer.

**2026-09-09, win-x64 1.0.1 published — a version of its own, so it actually arrives.**

1.0.0 was republished over itself twice today and both times reached only fresh installs, because
electron-updater compares versions. 1.0.1 is the same main process as this evening's 1.0.0 build
(`packages/desktop/src` unchanged between them) plus the panel fix in the bundled shell; the number
is the only thing that makes any of it reach an app that is already installed.

`Note Setup 1.0.1.exe`, 130,651,900 bytes, sha512 `SRJbgQ9S…`, `nativeContract` 3. Built on a cleared
`dist/desktop` so the dry run's line meant something, verified inside the artefact before publishing
(`blob: "model"`, the new `container_blob` read, `content-disposition`, `BlobCopy`, and — in
`resources/shell`, not the asar — the reworded file-copy sentences), then the feed's sha512 against
the bytes on disk and a byte-identical download through 4242. Token minted, used, revoked.

**Nothing → Everything is covered now, and it was not.** Both halves of what somebody exercises when
they toggle the setting: `LocalStore.clear()` drops every `meta` row, which is where both watermarks
live, so the push restarts from `since: 0` and every listing is re-announced; and given those
listings against a copy that no longer holds the bytes, `BlobCopy` asks for them again — it keeps no
record of having asked, so `has()` reading an empty store is the whole of it. Left behind, those
watermarks would have told the push its work was done: no listings, an empty queue, and nothing
visibly happening to somebody who had just asked for everything.

**2026-09-09, the file progress never reached the panel, and had not since ADR 0140.**

Reported as "I did not see any progress for the blob download, and there was no progress bar at all".
Three causes, and the first makes the other two invisible.

`apply()` in `lib/offline.ts` builds `offlineState` by listing the IPC answer's fields **by hand**,
and `files` was never added to that literal. So every app has reported its file queue since ADR 0140
and the shell has dropped it every time: the "Files: N still to come" line that ADR added never
rendered once, and neither did the two-bar UI built on it. The comment beside that literal warns
about this having already happened to `shell`. `packages/client/test/copy-plumbing.test.ts` is the
check that a comment was not — it reads the field back out of the state instead of handing it to the
function that formats it, which is what all fifteen green `copy-progress` tests were doing.

Two more, found while proving the first: the section was gated on `backfill`, the **walk's** progress,
so a machine whose rows came over the container push had the whole block hidden while files streamed
in; and the containers bar took the _combined_ stage, so a finished row queue drew a bar at 100%
under "the containers are all here, the files are still coming".

Verified in Chromium against a stubbed `window.note`, because the symptom is "nothing is drawn" and
no unit test can see that: the files bar now draws at `translateX(-735.3)` of a 774px track — 5%, for
40 of 852 — where before it was absent and the panel said "this app is too old to say whether their
files came too" on an app that had just said so.

**This half is the shell**, so it reaches every installed app on its next launch with no installer.

**2026-09-09, win-x64 1.0.0 republished with the offline fixes in it.**

The main-process half of the fixes below reaches nobody without an installer, so one was built and
published — **onto 1.0.0 rather than a new number**, at the user's request, which is the same call as
the 2026-09-07 republish and has the same consequence: `ReleaseService.publish` upserts on
`(version, platform)`, so the row keeps its id (`6bb6c6c0`) and there is one 1.0.0 win-x64 in the
listing, and **electron-updater compares versions, so an app already on 1.0.0 is offered nothing.**
Fresh installations only.

The build directory on this box held a `Note Setup 1.0.0.exe` from 2026-09-07, and with the version
unchanged the new artefact has the **identical filename** — so the dry run naming it would have looked
correct while pointing at the old build. The check that actually settles it is the digest: the stale
file was `5jTjrAKJ…`/130,611,712 and the feed was serving exactly that, the new one is
`yrSGIroL…`/130,650,683, and the feed now names the new one.

Verified further **inside** the artefact rather than only around it, because that is the thing a hash
cannot tell you: `dist/desktop/win-unpacked/resources/app.asar` carries `blob: "model"`, the new
`container_blob where blob_id = $1 and container_id = $2` read, and the reworded search refusal, and
no longer carries the old one. Then the feed's sha512 against the bytes on disk, and a 130,650,683-byte
download **through 4242** that is byte-identical to both. Token minted, used, revoked (`live=0`).

`nativeContract` is **3**, unchanged — no preload change in any of this.

**2026-09-09, a copied PDF would not open, and the reason arrived as `Request failed with 503`.**

Reported as "I set the desktop app to store everything offline, it said it completed, and a PDF
attached to a paper is a 503". Three faults, and the first is the one that broke it.

`GET /api/blobs/:id` — the blob's own row, which carries the safety flag — was classified `copy` in
`store/offline.ts` and **nothing has ever written it**. The walk fetches a container's listing and
each blob's bytes; the file push (ADR 0140) writes the same two. So it was a route declared copyable
that nothing fills, which is the failure that table's own comments warn about and which `blobSource`
and the batched reads were each rescued from in turn. This one was left behind, in front of every
file the product draws: `FileView` reads the row before it will fetch a byte, so `previewable` never
opened and the bytes — which were on the disk, in full — were never asked for. It answers from
`container_blob` now, which already held the object.

The 503 **read** as a bare number because `offlineError` in `origin.ts` returned `{ code, message }`
while `lib/api.ts` reads `error.error.message`. Every sentence the app composes about being offline
was discarded at the last hop, in every surface, for every route — the three reasons `store/offline.ts`
exists to distinguish, flattened back into one string at the end. The flat fields are still written
beside the envelope, because this main process is installed and the shell is fetched.

Save was a third 503: it asks with `&download=1` and the copy is keyed by the whole URL. Answered
from the plain bytes with a `content-disposition` this process writes itself.

And the panel: the rows finish before the files, so "Finished — everything this account can read is on
this machine" sat above "Files: 812 still to come". `describeCopy` takes both queues now and makes the
claim once, with a bar each while each is moving. An app too old to report files says so rather than
implying a yes.

**None of the desktop half reaches an installed app until an installer is built and published**, and
`packages/desktop/package.json` is still 1.0.1 — the release section's step 1 has not been done. The
client half (`FileView`, the panel, `describeFailure`) reaches every app on its next launch.

**2026-09-09, win-x64 1.0.0 republished, because what was on the instance predated the fixes.**

No code changed. The instance was carrying a `Note Setup 1.0.0.exe` built on 2026-09-08 at 12:11,
while `b32035cd` (the durable offline edit) and `34ed12e5` (the read path with no server) landed at
20:00 and 22:19 that evening. So the published installer was a main process without the ADR 0143
durability work in it — the half that reaches nobody until an installer is built, exactly as the
release section of `CLAUDE.md` says. Rebuilt from `34ed12e5` and republished; the row is an upsert on
`(version, platform)`, so 1.0.0 now names the new bytes and there is one answer to which one it is.

**An app already running 1.0.0 will not be offered this**, because electron-updater compares versions
and this one is unchanged. It reaches fresh installations only. That was the deliberate cost of
republishing rather than bumping, and it is the reason a fix that has to reach an installed app needs
a version of its own.

**`desktop:build` takes its server from `PUBLIC_ORIGIN`, which a plain shell does not have.** `.env`
is read by the server through `--env-file-if-exists`, not exported into the environment, so
`npm run desktop:build` with nothing else said builds an installer that asks on first run rather than
one pointed at this instance — it says so on the last line, and that line is the only place it shows.
The first build of this session was thrown away for it. Pass `--server` explicitly, or `set -a` the
file first.

Verified the way the release section asks: `sha512` and size in
`/api/desktop/updates/win-x64/latest.yml` against the bytes on disk, and the installer downloaded
**through 4242** rather than 8080 — 130,643,081 bytes, hash equal to the build's. The publish token
was minted for a day and revoked; `GET /api/tokens` lists revoked rows too, so a revoked token still
appearing there is not a token that is still live — `revoked_at` in the row is the thing to read.

**2026-09-08, the offline half asked whether it converges, and answered no five times (ADR 0143).**

`test:offline` and `sync.test.ts` between them ask whether an offline edit reaches a server that comes
back. They do not ask the harder question the same design makes: after _any_ interruption — a network
that goes, a socket that dies without a word, a process killed with work in it, a relaunch over the
same store — does every peer end up holding the same thing, and is nothing that was accepted lost?

Two new suites ask it. `packages/desktop/test/convergence.test.ts` names each case;
`convergence-random.test.ts` is a seeded random walk over three peers and every way of interrupting
them, plus a second walk with **two machines moving things in one tree**. The invariant is stated
once: a token is _accepted_ the moment the main process's own document holds it, and no accepted token
may be missing from any peer at the end. 140 walks of 100–140 steps each were run while the fixes
landed; the committed lists are eleven fixed seeds, because a seed that finds something has to be
runnable again.

**Five faults, four of them data loss.** All fixed, all with the bug put back afterwards to prove the
test would have caught it:

- **A crash lost up to five seconds of offline typing.** `LocalDocuments` wrote a debounced snapshot
  and nothing else, so between the two the edit existed only in memory — while `gateway.ts` said in a
  comment that it was persisted. There is a short update log beside the snapshot now, which is what
  `CrdtService` does one layer down.
- **A relaunch stranded whatever was on disk.** Upstream subscriptions live in the gateway's memory,
  so a fresh process watches nothing and never offers anybody a week of offline work. Worse for a
  tree document, which no window ever subscribes to: a move or a trashing made offline had no path
  back across a restart at all. There is a durable `crdt-unsent:` mark now, read on every welcome.
- **A structural edit was not written down and had no carrier.** `OfflineContainers` mutated the tree
  document through `open()`, which `LocalDocuments` never heard about — so `flush()` on a clean quit
  skipped it too — and the only thing that ever sent a tree document was the reconcile after a
  subscribe. A move made while the socket was open (an HTTP write that could not be made for any
  reason other than the network being gone) converged with nobody. This is the one the random walk
  found on its own, as two machines agreeing about their whole history and disagreeing about where a
  container was.
- **The size limit could evict a document**, including one holding an edit no server had ever seen.
  Exempt now, like a plugin bundle — and `forgetContainer` drops a container's documents, which no
  prefix in it had ever reached.
- **Every reconnect sent one junk update per subscription.** `export({ mode: "update", from })` never
  returns zero bytes — an empty update is twenty-two bytes of framing — so `payload.length > 0` was
  the peer's test for "did anything change" and "is the server missing anything", and it is `true`
  always. Each junk update is a `crdt_update` row, a fan-out to everybody watching, and a settle that
  re-derives and re-indexes that container. The browser's peer has had `beyond()` for this since it
  was written; the desktop's now does too.

Desktop is 325 tests over 24 files; build, lint, format and **every** unit suite are green — desktop,
server (1,553), and the 925 across client, ui, plugins, protocol and container-model.

**`test:offline` is 24 of 24, twice, in five minutes — and getting there was the second half of this
session.** It was twelve of twenty-four when this began, and none of that was the durability work
above: bisected, not assumed (`git checkout HEAD~1 -- packages/desktop/src`, one spec, identical
failure). **It was ADR 0141, which landed the same day and whose own instruction is to run this suite
after anything that changes how the shell asks for data.** The shell moved its container reads onto a
store the push fills, and in this app three things about that were wrong; they are written up as an
amendment to ADR 0143 and are summarised here because they are the offline read path:

- **A window asks for the copy once per connection, and the frame was dropped.** The main process
  welcomes a window itself, at once, while its own socket to the server is still being dialled — so
  the request went to `toUpstream`, which drops what it cannot send, and the shell waits for frames
  rather than asking again. Every cold start was a race; losing it meant a four-row sidebar for the
  life of that window. Held per window and sent at the next welcome now.
- **The app and the window are two askers on one socket at different watermarks**, and every answer is
  relayed to every window. A window at `since: 0` handed the app's feed answer read its
  `complete: true` as "you hold everything this account can read". One frame goes out now, from the
  lowest `since` anything on the machine is waiting at.
- **With no server there was no answer at all.** The rows are on this machine's disk; nothing handed
  them to the window, so a reload on a train drew an empty tree beside a complete copy. The gateway
  answers from the copy now — provisionally: the request stays open for the server, because what this
  machine holds is not what the account can read.

Two smaller ones fell out of the same place: `OfflineContainers` read a parent out of the response
cache the shell no longer fills, so a container made offline took `""` for its `ownerId`; and a frame
is validated whole, so one row the schema refuses cost the two hundred it travelled with.

The suite itself had four faults of its own, each of which had been hiding behind those: its proxy
pushed the **server's** first bytes into the client→server direction (the server answered `1006`,
correctly, and nothing anywhere said why); its expands were unconditional, so an auto-expanded level
was closed by the test that wanted it open; `revealRow` was not used at all, and then not waited on;
and a page-wide `[data-selected]` count was only ever zero by luck. `test:e2e` was not run.

**2026-09-08, the copy measured at the scale it was designed for, and two costs it found.**

Run on the instance with the data — 63,294 live containers, 10,073 readable by admin, the one ADR
0139 measured the scan on — because ADR 0141's cost section had been an estimate, and a question about
lazily-loaded rocketchat rooms made the point that a mirrored message is a container and therefore in
the copy.

**The numbers are in the ADR now, replacing the estimate.** 10,107 rows in 51 frames, 5 MB on the
wire, level 1.5 s after `welcome`; heap 21.5 → 52.4 MB after GC, so **31 MB for the copy** — five
times the guess, about 3 KB a row once the reactive proxy and index entries are counted. A 143-message
room draws its first message about a second after navigation, copy included.

**Two things it found in my own code, both fixed.** `rebuild` walked every container held to find one
parent's children, once per parent a frame touched: 679 ms of main-thread stalls applying the copy,
in pieces up to 153 ms, while the sidebar was drawing rows as they landed. Indexed from the level's
own list it is 257 ms in three pieces, and a CPU profile of what remains is flat. And
`listChildrenPage` resolved, filtered and re-sorted the whole level on every call while
`Conversation.readMessages` calls it up to twelve times to read a room once; the index is already in
tree keyset order, so the default path is a slice of ids.

**The answer to the rocketchat question, for the record:** messages are _children_, ordered by
`sortKey` and keyset-paged, and that works exactly as before over the copy. Embeds are a different
relation whose `placement` is null throughout, which is the only place "first N" has no meaning.

**Measurement traps, saved to memory:** `performance.memory` is quantised and read 48 MB on both sides
of a 31 MB change — use CDP `Runtime.getHeapUsage` after `HeapProfiler.collectGarbage`; and
`document.querySelector` in `page.evaluate` cannot see a plugin's shadow root, so a wait on it times
out while a locator finds forty rows.

**2026-09-08, the embed prefetch: the second wave is gone.**

ADR 0142, and the design is yours: the client decides, the server states a fact.

**The copy carries the embed edges.** `container_reference` already records what embeds what and is
tiny — 23 rows across 22 sources here — so `sync/containers` and `GET /api/containers/all` carry a
`references` array. With the rows already in hand the client then knows what a page embeds and what
type each one is, and therefore which plugin bundles to start, before it has imported a single one.
Both ends are ACL-checked: an edge naming a container the reader may not see would say it exists,
which is the distinction `require` answers 404 to erase. Verified by deleting the filter and watching
the test fail.

**A hint, never the authority.** Embeds are still discovered by rendering. That is what makes it safe
for the projection to reconcile the edges _after_ a document is written: a stale edge costs a wasted
head start, a missing one costs nothing.

**The policy is in the manifest, not in plugin code** — `prefetchEmbeds: "none" | "all"`, and
`document` sets `all`. The registry listing arrives before any bundle is imported, so a container just
opened can act on it; a runtime declaration could only be read after the import it was meant to run
alongside, and would help the second document opened and never the first.

**Measured**, reload of a document with two embeds: the copy lands at ~460ms carrying three edges, and
the document and both embeds are subscribed within 50ms of it. The embeds used to subscribe at ~890ms,
after the first paint. The editor is unchanged at ~700ms.

**Two things deliberately not built, both recorded in the ADR.** There is no `first N`, because
`placement` is null throughout the product and opaque to the platform by design, so nothing outside a
plugin knows which embed comes first — a count without an order would mean "first N by id". And the
content bound is a count of twenty rather than the byte budget the ADR first claimed: nothing on the
wire reports a document's size before it is fetched, so a budget in bytes would guess at the number it
exists to enforce. It needs a size beside each entry in `documents` or `references`, and is worth
doing when a second type sets `all`.

**2026-09-08, three fixes after the copy landed: a reload went from about 3s to about 0.9s.**

Found by driving the real shell with Playwright and reading the socket frames, after the copy work
was already committed and reported as done.

**The copy was requested twice on every page load.** `copySettled` guarded on "has anybody asked";
`loadRoots` did not guard at all. Two `containersSince{0}` per load meant two ACL scans and two full
row sets, one after the other, because a catch-up runs one at a time per connection. The reconnect
watcher had the same fault from the other end: a read that starts before the socket is up queues its
frame and marks the copy wanted, so the watcher fired on the very transition that frame was waiting
for and called it a reconnect. The guard is now "have we been open before".

**Every first read waited for the whole copy.** A read resolves the moment its row arrives now;
absence is still only concluded at `complete`, which was the part that was right. And
`containersSince` carries `want` — a client names the handful it needs to draw and the server sends
those rows in a frame ahead of the scan. Same ACL as every other row, never `complete`, and it
carries the client's own watermark back so the shortcut is not mistaken for progress. Measured, the
document's `subscribe` now follows the copy by 16ms where it used to follow it by 180ms and the copy
itself was on the critical path.

**Plugin loading was changed and the change does not measurably help here — deliberately kept.** The
registry imported sixteen plugins in a `for` loop with an `await` in it. It is a pool of four now,
with `ContainerHost` naming the type it is about to draw so that plugin jumps the queue. An A/B on the
same stack — old strategy rebuilt and re-measured — put both within noise (95 assets in about 800ms
either way), and the editor was marginally _earlier_ under the old one. It is kept because localhost
cannot show what it is for: 95 sequential requests are 95 round trips, ~1ms each here and seconds on a
real link.

**The measurement lesson, because it produced a wrong claim first.** The 2.8s of plugin loading that
prompted all of this was a loaded machine and cold caches, not the loop — the early runs made 229
asset requests where later ones made 95. Numbers compared across runs on this box are dominated by
machine state; an A/B has to rebuild and re-measure on the same stack, in the same minute.

**2026-09-08, the shell reads its own copy: container reads are no longer requests.**

ADR 0141. The browser was the client ADR 0135/0137 never finished: the desktop main process grew a
store and answers `/api/containers/*` from rows, and the shell went on fetching — four of the forty
container routes were on the socket and all four were writes. `ws/requests.ts` says "reads stopped
being requests when the client grew a store of its own", which was true of one of the two clients.

**What the shell does now.** It sends `containersSince` on connect like the desktop does, holds every
pushed row rather than dropping the ones whose level nobody expanded, and answers roots, children,
by-id and batch out of the map. Paging, cursors, `loadedChildren` and the end-of-level row are gone;
a level is a filter over a map and is complete when the copy is. `complete` now gates exactly one
claim — that a level shown as empty is empty rather than not arrived.

**What it cost to find.** The start page was asking about sixteen containers on every mount, which is
where this started: the shortlist in `note.recent-containers` is ids, the dev database was rebuilt
this morning, and every id in it was from the 2 September seed. Sixteen 404s per mount, never pruned,
for the life of the browser profile. That call site is deleted rather than fixed.

**Two things worth knowing.** The export shell keeps its one HTTP read: a render token's socket is
refused a copy outright, and `welcome` now carries `scope` so the client knows which kind of socket it
holds before it asks. And the copy is emptied when the account changes — survivable while the map was
a cache behind a fetch, not survivable now that it is the answer.

**The first copy now overlaps its two halves.** A page is a recursive ACL scan (~245 ms per thousand
rows here) and sending one waits for the peer to acknowledge each frame; the cursor for the next page
is in the page that just arrived, so the next read starts before the current page's frames go out. One
page ahead, not two — two would hold a scan's worth of rows for a client that may have stopped
acknowledging.

**The pane's listing went the same way, and it was missed on the first pass.** Driving the real shell
with Playwright after the sidebar was migrated showed one container request left besides
`/containers/shares`: `ContainerListing` — the view for anything structural whose plugin has no view,
which is every directory — was still fetching a level per open, and `plugins.ts` handed every plugin
the same route for `children` and `many`. `listChildrenPage` now answers both from the copy with the
server's own rules. Its one inexactness is the title collation, Postgres's on one side and the
browser's on the other; they agree on ASCII, nothing pages across the two any more, and the default
order is collation `C` and therefore exact.

**Verified in a browser, not only in tests.** Fresh login and a reload with a tab open: sidebar drawn,
tab restored, the directory listing showing five rows against five live children in the database, no
console errors, and one container request over the whole session — `/api/containers/shares`, which the
ADR says stays. The only HTTP container read left in the shell is `ensureContainer`'s, reached when
`welcome` carries a scope.

**Two bugs got through on the way, both from moving quickly over this store.** Reads concluded "no such
container" from a map that fills asynchronously, so a tab restored at startup reported a live container
as gone — and `openContainer` dropped it from the shortlist for it, which is the fault this session
started from, arriving from the other direction. The waiters written to fix that then used
`watch(..., { immediate: true })`, which runs its callback _during_ the `watch` call, before the handle
it closes over to stop itself exists. The second was found only because a test was written for the case
that looked boring.

**Not done, and named in the ADR:** a container's _body_ is still fetched per view. Opening a document
that embeds four others is still four subscriptions issued after the first render discovers what it
points at. `container_reference` already records what embeds what and a subscribe frame names the
container, so the server could push one level of embeds unasked. That is a separate ADR because it
changes the sync channel's subscription model, and because "one level deep" wants measuring.

**2026-09-08, the pre-release sweep: what was left, and the two things that are still a decision.**

A whole-repo audit for legacy code, deprecated paths and migration residue ahead of the first
release. ADR 0130 took the big four on 2026-09-06; this is what it did not reach.

**The migrations are right and nothing needs folding.** `drizzle-kit generate` against the current
schema says "No schema changes, nothing to migrate", so `0000_init.sql` and `src/db/schema.ts` agree
and the baseline is the one a 1.0.0 instance starts from. The rule in CLAUDE.md now applies with no
exception left in front of it: `0001_*.sql` from here, never a fold.

**Twenty-five exports that nothing has ever referenced are gone**, found by counting each exported
name's occurrences across the whole tree and keeping the ones that occur exactly once. The
interesting three were `renameViewGroup`, `setViewGroupIcon` and `setViewGroupPinned`, superseded by
`updateViewGroupAppearance` and left behind; four of the twenty-five carried a doc comment naming
the caller that was supposed to read them. The `protocol` type aliases and the `db/schema.ts` row
types were left alone on purpose — 76 of those are unreferenced too, and they are a declared surface
kept as a set rather than orphaned logic.

Also fixed: `packages/plugins/disposable` was missing from the image's workspace manifest list and
built only because vite and the `@note/*` symlinks are hoisted from the plugins that are listed;
seventeen ADR cross-links named a file nobody ever wrote (right number, a slug paraphrasing the
argument rather than the filename); ADR 0007 was not in the index; six devDependencies nothing
imports; and the login route wrote the TOTP-required wire shape a second time instead of using
`totpRequiredSchema`.

**What is clean, so nobody audits it again:** no TODO/FIXME/HACK anywhere in the tree, no `.only` and
no unconditional test skips, every one of the 28 package manifests and 15 plugin manifests at 1.0.0,
no orphan variable in `.env.example`, no key in the server config schema that nothing reads, and no
insecure default reachable from a production path.

**Two things are still a decision, and both are the user's.**

_The fixtures ship in the production plugin-origin image._ `infra/docker/Dockerfile`'s origin loop
copies every `packages/plugins/*/dist`, so `probe` and `disposable` are served by a 1.0.0 instance.
Neither is **installed** — `sync-plugins.ts` gates on `NODE_ENV` and the tofu README says so — but
`probe` exists to be hostile, and "not installed" is a second line rather than the first. Skipping
fixtures in that loop is a three-line change if the answer is that they should not be there at all.

_`Note.md` and `PLAN.md` do not exist._ Not in the repo, not at `../`. CLAUDE.md §0 tells a session
to read `Note.md` §1 before deciding anything and to tick off `PLAN.md` when it finishes; README.md
links both; roughly fifty ADRs open with "Specification: ../Note.md". Every one of those links is
dead, and the specification the whole ADR corpus argues against is not in the checkout. Nothing in
the code depends on it and the release is not blocked by it — but a first release whose README points
at a missing spec is worth deciding about deliberately rather than discovering.

**2026-09-08, trashing a folder could put its contents back at the top level.**

Found by `trash.integration`'s "does not treat collateral as a region of its own", which failed
whenever another suite ran before it and passed alone. Not new — it reproduced on `f3be3e3f`, before
any of this session's work — and the full run had been green on the luck of vitest's file ordering,
which this session's new test files changed.

**The document names the subject of a delete; the columns hold its collateral.**
`TreeDocument.setDeleted` flags one node and says why: writing the flag onto every descendant would
make a restore depend on nobody having touched one of them in between. `ContainerService.remove`
therefore marks one node in the document and a whole subtree in the columns.

`TreeService.reconcile` compared the two node by node, so every descendant of a trashed folder looked
wrongly deleted — no flag of its own, a row in the trash — and the `!shouldBeDeleted &&
row.deletedAt !== null` branch took it back out. `purgeSubtree` then found live rows under a trashed
parent and _rescued_ them into the account root, which is what that code is for. So a folder went to
the trash, its contents came back at the top level a moment later, and the sweep left them there with
the folder gone. Whether it happened at all depended on when a CRDT settle landed, which is why it
looked like a flaky test.

Fixed by reading the absence of a flag under a trashed parent as **no information** rather than as a
disagreement: the document is not asserting the row is alive, it has nothing to say about it. A
genuine restore still lands, because a restore's subject has a live parent — `restore` re-homes to
the root rather than putting anything back inside the trash — and `tree.integration` now pins both
halves without waiting for a settle to land by luck.

**2026-09-08, the copy's files arrive with its containers.**

A copy could hold every container on the instance and none of their pictures, and nothing said so.
The rows moved onto the socket with ADR 0137 and their contents stayed on the desktop's
rate-limited HTTP walk, so a workspace filled in a minute and then spent hours fetching images —
and in between the app was confidently wrong: every folder opening, every image a 503.

**Files now ride the same socket, in the same catch-up** (ADR 0140). A peer that keeps a copy adds
`blobs: true` to the one frame it already sends; the server pushes each page's listings behind the
rows it just sent, the copy asks for the bytes it has not got, eight at a time, and they come back
as binary frames. Nothing is written until the last piece arrives, so a dropped connection leaves
no half file and the next one asks again. Files over 64 MiB stay on HTTP, which is the size above
which the local store already declines to keep a response.

Two things underneath it were wrong and are fixed. **Attaching a file is now a change to the
container** — `blob_reference` has no revision and the row was never written, so a file appearing
was invisible to every feed and every other client — and **listing a page's blobs is one permission
walk** instead of one per container, which is what the batched HTTP route still pays.

**2026-09-08, `resolveMany` climbs instead of recursing.**

The last place ADR 0139's argument had not been applied. A recursive CTE's cardinality is guessed at
ten times its seed, and the seed was a whole page — measured at 15.1 ms per page against 65,000
containers and 5.8 ms against 1,170,000, which is a cliff in the middle rather than a slope, and a
cost set by how much everybody else has. It ascends a level at a time now: an array of primary keys
per level, candidates that converge on a shared folder read it once, and an origin that reaches
`admin` stops. `filterReadable` is the same walk with fewer answers kept rather than a second copy
of the query.

**2026-09-08, `1.0.0` for win-x64 is published to the dev instance — and it is the only copy of it.**

Built and published from this checkout, carrying the desktop half of the protocol review (a file
served from the local copy is replayed with the server's `sandbox` policy), which reaches an
installed app no other way. Verified as ADR 0101 asks: the feed's sha512 against the 130,626,975
bytes on disk, and a full download of the same digest **through 4242** rather than the API's own
port. Token minted, used and revoked.

**Published as `1.0.0` again rather than `1.0.1`, deliberately.** Nobody has it installed, so there
is no update path to serve — and an app that _were_ on 1.0.0 would not be offered this, since
electron-updater compares versions. The next desktop change that has to reach an installed app needs
a bump.

**The release rows did not survive the database rebuild.** The win-x64 `1.0.0` recorded on 6 September
was gone: rebuilding the dev database from `0000_init.sql` earlier today took `desktop_release` with
everything else, and the entry above was the only record that it had ever existed. Worth knowing
before trusting any other "published to the dev instance" line in this file — the artefacts on disk
outlive the rows that point at them.

**`npm run desktop:build` does not load `.env`.** `--server` defaults to `process.env.PUBLIC_ORIGIN`,
which is unset in a plain shell, so the first attempt baked _no_ address and would have shipped an
installer that asks on first run instead of opening with the field filled. Pass `--server` explicitly,
or export `PUBLIC_ORIGIN` first. The Dockerfile puts that `ARG` after `npm ci` on purpose, so getting
it wrong costs the packaging step rather than the whole build.

**The published linux-x64 `1.0.0` (09:16 today) predates the fix** and is still what a Linux download
from this instance gets. `npm run desktop:package -- --linux` and a second publish is all it needs;
it has not been done.

**2026-09-08, the socket review's high and two of its mediums are closed.**

**A render token is refused the three frames that name no container.** `refuseIfScoped` in
`ws/gateway.ts` covers `containersSince`, `blobFetch` and `request`, which is where ADR 0006's
narrowing had stopped: HTTP allows that credential only GETs naming its own container and the hub
allows it only that container's documents, while the frames added for the push asked which _account_
the socket belonged to and nothing more. Refused rather than narrowed, because an export loads a page
and the page reads one container — none of the three has ever been sent by one.

**A copied file is replayed with the policy the server sends.** `blobPolicy` in `desktop/origin.ts`
puts `sandbox; default-src 'none'` and `nosniff` back on the blob routes. The copy keeps a status, a
type and bytes and has no headers to have kept, which was survivable while an HTTP walk filled a
bounded store and stopped being so when ADR 0140 started copying every file the account can read. It
needs a desktop release to reach anybody.

**One catch-up and one file stream per connection.** Both were dispatched outside the ordered chain,
which was right, and counted nowhere, which was not. The newest `containersSince` supersedes whatever
was waiting; fetch frames queue eight deep and the rest are answered `blobMissing` so the asker's own
queue keeps moving.

**And the live one, M1: a copy answers with the grants that hold now.** The first copy's readable set
is held for five minutes, and a row the ACL no longer returned was sent anyway with `permission`
defaulted to `"view"` — so somebody revoked a share, was told it was done, and that person's copy went
on being handed rows. It filters on the resolved levels instead: a level map that does not name a row
is the permission check saying no, which is how `since()` had always read it. Pages can now come back
short or empty, which both readers already tolerate because the cursor is a position and not a count,
and one of the two tests is there for that half specifically. Held sets are also dropped on an
`aclChanged`, so the rows stop being read at all.

The review had called that one latent for want of a sharing UI, which was a note from 2 September
carried across without being checked against the product: `ShareDialog.vue` shipped on the 4th with a
Remove button on it. The same correction applies to the finding beneath it, which is still open — a
desktop that held a shared folder keeps it, and now its files, after the share ends.

**2026-09-08, a security review of the socket protocol, and one hole it opened.**

`docs/security-review-2026-09-08-protocol.md` reviews everything that moved onto the socket since the
7 September audit — pushed containers (ADR 0137), writes (ADR 0138), the ACL-scoped first copy
(ADR 0136, 0139), the cross-instance row push, and files (ADR 0140) — plus the tree-settle guard that
is still uncommitted. **One high, confirmed by a test that was run and then deleted:** a render token
is narrowed to one container on HTTP and on `subscribe`, and not on `containersSince`, `blobFetch` or
`request`, so the credential the export renderer carries into a page running plugin code can pull the
whole account, every file in it, and rename, move or trash anything. Three mediums: the cached
readable set behind the first copy outlives a revoked grant by up to five minutes and defaults the
row's permission to `view`; the desktop replays a copied file without the `sandbox` policy the HTTP
route sets, which the file push now makes true of every SVG on the instance; and the two read frames
have no in-flight bound at all. Nothing in the tree was changed by the review.

**2026-09-08, the offline panel says when the copy starts and when it has finished.**

Two states drew no sentence at all: a pass in the seconds before its first answer (`running`, every
counter zero) and a pass that had finished (a bar at 100%, which is a picture of _nearly_ done).
`describeCopy` in `lib/offline.ts` owns the wording for all seven states and is tested against each;
the bar is drawn only while something is moving. The outbox says it is finished too.

**2026-09-08, the dev database on this box was rebuilt.** It had been left at a pre-1.0.0 schema —
no `rev`, no `deleted_by`, no `container_removal`, and an `inherit_acl` column removed long ago — so
every integration test failed at its first query. Dropped, migrated from `0000_init.sql`, and
`npm run plugins:sync` run against a plugin origin. One test had been reading the development
instance's accumulated history as a fixture (`since(owner, 0, 500)` expecting a page to fall short)
and now makes its own churn.

**2026-09-07, nine of the audit's findings are closed.**

`docs/security-audit-2026-09-07.md` is the whole review and now carries what was taken and what was
left. The short version, because two of them are half-fixed and the halves matter.

**The desktop app asks before it changes servers**, in a dialog the page cannot draw, and refuses
plaintext to anything but loopback. `configure` is on the bridge, and the bridge is reachable from
the page — which is where plugin code runs — so any injection could point the app at a server of its
choosing and, since updates install themselves, be running native code by the next quit. **The
builds are still unsigned**, so a hostile instance can still do that half; that was deferred on
purpose.

**A plugin service no longer sends a file because the payload named it.** The RPC route checks the
container the envelope names and nothing else, while a service token answers `edit` for any container
of a type it declares, whoever owns it. Mail and RocketChat now require an attachment to be owned by
the person sending, or to sit inside the account or channel being sent from.

**A token is only as live as its account.** `ApiTokenService.verify` reads `disabled_at` — the role
was already re-read on every request and this is the same kind of change — and a password change
revokes the account's tokens along with its sessions.

**A passkey costs the password.** The registration challenge re-asks it exactly as TOTP enrolment
does, and for a better reason: a passkey signs in on its own, skips the second factor, and survives
the password change that was supposed to end everything.

**Mail links are refused twice**: a scheme allowlist in the sanitiser, and another in front of
`shell.openExternal`, which will start `file:`, `ms-msdt:` and every registered application scheme.

**Redis has a password**, and every pod in the four workload files runs non-root and read-only with
all capabilities dropped. **Chromium's sandbox is still off in the render service** and was tested
rather than assumed: it will not start under that securityContext on this host, and separately
Playwright passes `--no-sandbox` itself unless `chromiumSandbox: true` is given, which
`renderer.ts` never gives. Turning it on is a code change as well as a config one.

**Electron 44.2.0 and nodemailer 10**, taking `npm audit` from five high to two. The two that remain
are `lodash-es` and `nanoid` under `@excalidraw/excalidraw`, whose latest release is the one already
installed — npm's suggested "fix" is a downgrade. **The Electron upgrade is not runtime-verified**:
no Electron builds a window on this box, 44 and the 38 it replaced both segfault under headless
Ozone, and `test:desktop` was already red for that reason before any of this. Six of its tests fail
identically on both versions. Smoke-test on a real desktop before publishing an installer.

**One thing to do by hand.** `infra/docker-compose.yaml` now starts Redis with `--requirepass`, and
`.env.example` carries the matching URL. A running dev stack keeps working until Redis is recreated;
at that moment a `.env` whose `REDIS_URL` has no credential gets `NOAUTH` from every queue. Recreate
the container and update `.env` together.

**2026-09-06, the desktop app says what it is doing.**

ADR 0132. Four long-running things reported a number and nothing else; every fact below already
existed in the process that had it and was dropped on the way to the window.

**The shell's own code had no line in the product at all.** `ShellSource.report()` now says where
this window's code came from — the server, this machine, the installer's copy, or a development
server — with the build the server declared, whether the stamp matched, what is on this disk for this
server, and **three counters of what has actually been served this launch, by source**. That last
part is the one that matters: "cached" was a claim about traffic nobody could see, and a launch
re-fetching everything looked exactly like one that was not.

**The plugin pass names the plugin.** A `phase` (asking, comparing, fetching, pruning), the pass's
own arithmetic — "Checked 15 plugins; none had changed", which is ADR 0131 made visible — the plugin
whose files are going out right now, and a row per plugin behind a toggle. `GET /api/plugins/bundles`
gained `name` so those rows read as "Table" rather than `dev.note.table`.

**The walk says which kind of pass it is** (`registry`/`changes`/`walking`/`shares`) and which
container it is on, and the panel computes a rate from the bytes it already polls. A first copy walks
an instance and a later pass reads a feed in a second; both said `running` with the same numbers
moving, so "it has been going ten minutes" had no answer. A restore names the container it is pushing
and whether it is on its files.

**And a bug the queue had all along.** Every row under "Waiting to send" began with nothing, because
the panel rendered `item.action` and the main process has never sent a field by that name — it sent
the raw database row, whose `label` ("New document", "Rename", "Message") has been a column since the
outbox was written. `Outbox.visible()` is now the window's shape: label, method, path, state,
attempts — and deliberately not the payload, which is somebody's message and which nothing in the
window reads.

**The panel polls while it is open**, not only while the state it last fetched said something was
moving — the old condition could not see a pass _start_, which is exactly what somebody watching it
is waiting for.

**One bug found by looking rather than by testing.** `lib/offline.ts` builds the panel's state field
by field from the IPC answer, and a new field added to the main process and to the type but not to
that literal reaches the panel as `undefined` — so the app drew "this app is older than this panel
and cannot say" while answering perfectly. Nothing typechecks that, and no test would have: it was
caught by driving the panel in a browser with a stubbed `window.note`, which is now how this kind of
work should be checked. ADR 0132 says so at the end.

**Gate:** typecheck, lint, format; 621 server tests serially, 664 across desktop/client/protocol
(desktop 219 → 233), and `npm run test:offline` **23 passed** — the whole suite, green.

**Published `1.0.0` (win-x64)** to the development instance, which is the first 1.0.0 installer and
carries every main-process change above — none of which reaches an installed app any other way.
`nativeContract` 3 is recorded on the release. Verified the way ADR 0101 asks: the feed's sha512
against the bytes on disk, and a full 112,876,011-byte download **through 4242**, the address the app
is actually pointed at. Token minted, used and revoked.

**An installed 0.1.29 app will not take it silently** (ADR 0130): a 0.x app refuses the 1.0.0 shell
by contract and keeps its own, so this one has to be installed by hand once. After that the silent
path (ADR 0104) works again.

**2026-09-06, a reply is encoded, so a transform in a response schema is a 500.**

The offline suite is **23 passed, 0 failed**. Both reds it carried were real and both are gone; one
of them was a product bug, not a test's.

**`GET /api/chats/:id` answered 500 for any conversation whose nodes had a single step**, which is
every conversation the agent has ever answered. `chatStepsSchema` became tolerant on 2026-09-05
(`67a7067c`, an unknown step kind costs a row rather than the message) and did it with a
`.transform()`. `fastify-type-provider-zod` serialises a reply by **encoding** it through the route's
response schema; a transform is one-way, zod throws `ZodEncodeError: Encountered unidirectional
transform`, and Fastify answers `internal`. So the schema was read backwards on every transcript
fetch and the route had been dead for a day.

Nothing was in a position to notice. `chats.transcript` — which every agent test calls — was
perfect: the failure is entirely in the serialiser, and there was no test that asked the _route_ for
a transcript. From the window it looked like a chat that would not open, and the offline suite met
it as "the prompt is not there after a reload", one assertion away from where the fault was.

The fix is `z.codec(z.array(z.unknown()).default([]), z.array(chatStepSchema), { decode, encode })`:
the tolerance is the `decode` half, and going the other way a step that parsed is already a step, so
`encode` is the identity. Two protocol tests encode a transcript, and a new server test asks
the _route_ for one through `app.server.inject` after a turn that ran a tool. All three were checked
by putting the `.transform()` back: all three go red with it and green without. The rule is now a bullet in CLAUDE.md §3, because the next one-way schema on a
response will look exactly as reasonable as this one did.

**The other red was the assertion, not the product.** "makes a directory with no server … opens
nothing" read `toHaveCount(0)` on the tab strip, and the account this suite signs in as had a pinned
`Workspace` with a `RocketChat (dev)` tab in it, restored from the server before the test did
anything. Deleting that would be the suite reaching outside itself —
`playwright.offline.config.ts` promises it never touches the layout, and those workspaces are a
person's — so the assertion is now the delta it was always about: nothing was _added_.

**2026-09-06, the plugin copy asks what changed instead of what it has.**

ADR 0131. `GET /api/plugins/bundles` (new, `requireUser`) answers `{id, version, fingerprint,
declared}` per enabled plugin, and adds `files` only for the plugins named in `?files=`. The
fingerprint is a truncated sha256 of the proxied paths, so it moves with a rebuild — the paths are
content-hashed — and stands still for anything else that bumps the registry version.

**Three things this fixes.** A pass used to read the whole registry and ask the store about ~1,200
paths on a timer; it now compares fifteen strings, and looks at files only for a plugin whose
fingerprint moved. One plugin's upgrade no longer sweeps fifteen bundles. And the route it asked —
`GET /api/plugins` — is **administrative**: on a member's machine it answered 403 every time, the
pass fell back to a stored copy of a response that had never been fetched, and the panel said it was
"waiting for a signed-in window" while no plugin code was ever copied. That machine works now.

**`verify` is the dev mode**: every file of every plugin checked whatever the fingerprints say, on
`app.isPackaged === false` or `NOTE_PLUGIN_VERIFY=1`. `e2e-offline/harness.ts` sets it too — a suite
that trusted a fingerprint it had just written would not be exercising the copy.

The watermark is now a record per plugin (fingerprint, files, held) rather than
`{version,total,undeclared}`, and it is what answers the settings panel with no server — which
replaced `readRegistry` in `main.ts`, a second path that re-read a stored copy of the registry.

One correction fell out of it: `declared` — the flag that licenses the prune to call a path
superseded — was true for a plugin that named a stylesheet and nothing else. Such a bundle has lazy
chunks nobody declared and pruning against that list would have deleted them; it is `frontend.files`
alone now.

The backfill and the outbox were asking the same administrative route for the same reason, so both
now read `/api/plugins/runtime`: it carries `deferrable`, every signed-in person may read it, and it
is the row the shell itself fills. Before this, no plugin action on a member's machine could ever be
deferred offline.

**Gate:** typecheck, lint, format, 620 server tests (serially), 648 across desktop/client/protocol,
and the plugin-asset suite grew from 14 to 18 — the two new ones that matter are "asks for the files
of the plugin that moved, and of no other" and the verify pair. Three new server tests cover the
route, including a member calling it and a fingerprint that stands still through a settings change.

**`npm run test:offline` is 21 passed, 2 failed, and neither is this change.** One is the documented
pre-existing red ("keeps a prompt written with no server"). The other — "makes a directory with no
server … opens nothing" — **fails identically with this work stashed**, and the cause is state rather
than code: the suite never resets the layout, the account has a saved `Workspace` view group
(2026-09-06T14:37Z) from some other run, and the shell restores it, so a tab exists before the test
does anything. The browser suite has `resetLayout` in `e2e/fixtures.ts` for exactly this; the offline
suite's sign-in does not call it. Left alone deliberately — it is not this change's to fix.

**2026-09-06, 1.0.0: everything is version 1.0.0, and nothing older than it is carried.**

ADR 0130. Four categories of pre-1.0 residue are gone, and the versions are reset.

**The native contract is 3, and that is the load-bearing part.** The mechanism refuses a shell that
`needs` more than the app `has`, so making 1.0.0 a floor meant raising the number, not resetting it —
lowering it to 1 would have let every 0.x app accept the 1.0.0 shell and then fail on the first field
it had never heard of. Every 0.x app declares 2 or less and is now refused, keeps its bundled build,
and says a new installer is available. **An installed 0.1.29 app therefore needs a manual install of
1.0.0 once**; after that the silent update path (ADR 0104) works again.

On the strength of that, six older-app branches in the shell are gone: `Partial<OfflineState>` is a
discriminated union, `backfill`/`plugins`/`account`/`others`/`restore` are required fields, the
`discovered` and `total` guards are ordinary arithmetic, and the plugin-copy panel's fourth state
("not in this app") does not exist. `RestoreProgress` in the shell is now the same shape the main
process declares, field for field.

**`comment` is out of the permission ladder** — `permissionLevels`, the `permission_level` enum, the
ACL's two rank `case` blocks, the dialog's label map, Note.md D5 and §3.5. It was enforced everywhere
it appeared and written by nothing, because nothing here has comments. The baseline was folded one
last time for it and proved by migrating a throwaway database (`note_100_check`, 34 tables, enum
`view/edit/admin`) and by `drizzle-kit generate` reporting no drift. **The dev instance's own database
still has the value** — dropping one from a Postgres enum means recreating the type — and nothing
writes it.

**Deleted:** `reindex` and `reproject` (both existed to re-derive data written under rules that
changed in August), `purge-trash --all`, the nullable `upload` on an upload ticket and the three dead
branches that read it (shell, plugin SDK, desktop restore), the `TRUST_PROXY_HOPS` refusal and its
test, and eighteen removed-name OpenTofu variables — including the block whose own comment said to
delete it once no tfvars in use still mentioned them.

**Versions:** 28 package manifests, 15 plugin manifests, the lockfile's `@note/*` entries and their
`^0.1.0` ranges, the health route's fallback, and the desktop app (0.1.29 → 1.0.0). `__NOTE_VERSION__`
comes from `packages/client/package.json`, so plugins see `1.0.0` on `globalThis.__noteRuntime`. The
_running_ dev server still reports `0.1.0` on `/api/health` until it is restarted: that value is
`npm_package_version`, read from the environment npm gave the process when it started.

**Gate:** typecheck, lint, format, `npm run build`, and the test groups — 617 server (serially), 1503
packages, 388 client, 215 desktop, all green — plus `e2e/files.spec.ts` and `e2e/sharing.spec.ts`
(14 passed), which are the two suites that touch the changed upload path and the changed dialog. The
full e2e suite was not run.

**Not done, deliberately:** `docs/proposals/` and the ADRs still name `reindex` and `reproject`, which
is history and stays. The `.env` on this box still has a dead `ENCRYPTION_KEY=` line; it is untracked
and was left alone.

**2026-09-06, reworked: the images come from GitLab, and an apply no longer builds.**

ADR 0129. The in-cluster `registry:2` Deployment, its PVC, its htpasswd Secret and the
`kreuzwerker/docker` provider are gone; `.gitlab-ci.yml` builds the twelve deployables with kaniko on
a release tag and pushes them to `CI_REGISTRY_IMAGE`, and `infra/tofu` deploys `image_tag`. The apply
host now needs `kubectl`, `curl` and `jq` — no Docker, no source tree.

**Not applied anywhere yet.** `note-prod` on k3d is still running the old arrangement, and its
`terraform.tfvars` will now fail the plan by name on `registry_password`, `registry_password_bcrypt`,
`build_images` and `image_revision` — deliberately, since a value for an undeclared variable is only
a warning and the apply after it would deploy something else. Redeploying it means a GitLab project
with its registry enabled, a deploy token with `read_registry`, a `v*` tag pushed, and then the four
`gitlab_*` variables plus `image_tag`. The images in the in-cluster registry are not reachable from
the new configuration at all.

What was verified: `tofu validate`, `tofu fmt`, and a full `tofu plan` from a scratch copy against
the live cluster — 52 resources, no in-cluster registry, image references rendering both as
`…/client:v0.4.1` (`pin_digests = false`) and as `…@sha256:…`. `scripts/image-digests.sh` was run
against `registry.gitlab.com` and Docker Hub, anonymously and with bad credentials, so the happy
path, the 404 and the refused-token message are all measured rather than assumed. The pipeline
itself has run nowhere — there is no GitLab project yet — so kaniko's cache behaviour and the
cleanup job's API calls are the parts still standing on reading rather than on evidence.

The retention rule is **two tags per image, by creation date**, with `latest` an alias that is never
counted. It deletes per tag and re-lists afterwards rather than using GitLab's bulk `keep_n`
endpoint, which is asynchronous and rate-limited to one call per repository per hour. It needs
`REGISTRY_CLEANUP_TOKEN` (a project access token, `api` scope, Maintainer, masked **and protected**);
without it the job fails loudly.

One behavioural change worth knowing beyond the deployment: a plugin manifest now names its backend
by a **short** Service name (`http://note-svc-mail:4311`), because the image is built by a pipeline
that cannot know the namespace. Changing `namespace` no longer rebuilds the plugin images.

**2026-09-06, settled: Tab walks the rows.**

Asked for directly, after two guesses: Tab should step row to row, the way it stepped chevron to
chevron before the chevrons left the tab order. So **every drawn row carries `tabindex="0"`** and the
roving stop is gone.

The ARIA tree pattern — one stop per section, Tab in and Tab out, arrows inside — is what was built
first and is not what this sidebar is for: the rows are the product's main index and people move
through them with Tab. `SidebarRows` answers Tab for the same reason it answers the arrows (past the
rendered window there is no next row to tab to, and native Tab leaves the sidebar six rows early), and
deliberately does **not** answer it at the two ends, so Tab escapes rather than trapping the focus.
Shift+Tab is backwards, not "extend the run".

**The scroll box no longer takes a press.** reka gives `ScrollAreaViewport` `tabindex="0"` so a
keyboard can reach a region it otherwise could not; here it can, and what the stop did in practice was
swallow a Tab and show nothing — once immediately before the tree. Set from `SidebarRows` rather than
in `components/ui/scroll-area`, which is the CLI's file.

**Two more found while measuring.** A named `<svg>` is a tab stop in Chrome with no `tabindex` of its
own, so the two share badges on a row were stops _inside_ a row — `role="img"` and `tabindex="-1"`
now. And **Right on a folder whose children had not arrived jumped to its next sibling**: the line
below an open level is the "loading…" placeholder until the fetch lands, and the walk skips what it
cannot land on. Depth tells a child from a sibling; a level still loading moves the focus nowhere.

**2026-09-06, correction: a roving tab stop needs a row that exists.**

"Arrow keys now work, but Tab no longer works." Both halves true, and the cause is the pair of changes
below meeting the virtual list.

One row per section carries `tabindex="0"`. Scroll the tree and that row is unmounted, so the section
carried **no** tab stop — and the chevrons had just been taken out of the tab order (which is what
stopped Tab ringing the icon), so there was nothing left in the whole tree to tab to. Measured on a
scrolled sidebar: **thirty Tab presses reached no row at all.**

`tabStop` is now a _preference_, and the answer is clamped to the rendered window: the row last
focused while it is in view, otherwise the first row in view. Better on its own terms as well — Tab
enters the tree at the top of what you are looking at, not at a row eight hundred lines above it. The
list shortening under it falls out of the same clamp, so the watcher for that goes.

**What this cost, stated plainly:** it was introduced and shipped in the same afternoon because the
browser check for the keyboard work started from a row that had been _clicked_, which sets the tab
stop as a side effect. A check that starts from a fresh load and walks Tab from the top of the
document is the one that finds this, and it is now an e2e test — the count of `tabindex="0"` rows
inside `container-tree`, before and after scrolling.

**2026-09-06, then: the tree has the keyboard it was already claiming to have.**

"The focus ring is now only around the icon, which looks incredibly weird with tab navigation. I want
that ring, but only when I use tab/direction key navigation." Both halves were true, and the second
one did not exist.

The rows say `role="tree"`, `aria-level`, `aria-posinset`, `aria-setsize` and answered **none** of the
keys that vocabulary promises. Tab did not reach a row at all: the row was `tabindex="-1"` and the
chevron beside it is a real `<button>`, so tabbing landed on one chevron after another — hence a ring
around the icon.

- **A roving tab stop.** One row per section carries `tabindex="0"`, the one last focused; the chevron
  leaves the tab order. Tab enters the section once and Tab again leaves it. One stop per row would be
  two hundred presses to cross the sidebar, which is why the rows were unfocusable to begin with — the
  answer is one stop with arrows inside it, not none.
- **Up/Down/Home/End/Right/Left/Enter**, the ARIA tree pattern, plus Shift+arrow extending the marked
  run the way Shift+click does.

It lives in `SidebarRows`, not in the row, and that is forced: the list is virtualised, so a row cannot
focus its neighbour because the neighbour is exactly what may not be in the DOM. Moving is scroll by
index, re-render, then look the element up. Verified walking 45 rows down through rows that were
mounted nowhere beforehand.

**The ring now asks the right question.** `pointerLeftRecently()` was a 300ms clock and it was too
blunt — Tab out of a row and back within a third of a second of the click that focused it drew
nothing. `focusWasWalkedHere()` (ADR 0109) is exact: the last key pressed was one that moves the
focus.

**And a tooltip no longer flashes on every row a walk passes.** ADR 0109 opens one _immediately_ for a
walked-to focus, which is right for a control Tab arrives at and wrong for a row somebody is arrowing
through: measured as a label over the row above at every keystroke. `v-tooltip.delayed` gives those
rows the delay the pointer already gets — pausing shows a clipped title, walking past does not.

**A note on the e2e runs of that afternoon.** `shell.spec.ts` failed 1–2 tests in each of three full
runs, a _different_ set each time, always `toBeVisible()`. Nothing in it uses arrow keys. Another
session was rebuilding the excalidraw plugin in the same checkout throughout (`[drawing]` in
`dev.log`), which rewrites a served bundle mid-run. Not chased. `containers.spec.ts`, which covers
everything changed here, was green three runs running.

**2026-09-06, after that: the blue border was two different things.**

Reported twice, and they were not the same bug. The first was a stale drop indicator (below). The
second — "I have a thing selected and then I press Shift, why do I get a drop indicator" — is the
row's **focus ring**, which is the same blue because `--ring` is `var(--brand)`.

Chrome re-evaluates `:focus-visible` the moment a **bare modifier** goes down: its heuristic is "was
the last input keyboard-like", and a lone Shift is. So a row focused by a click grew a 1px inset ring
when Shift was pressed and kept it after Shift came up. Measured: no `box-shadow` after the click,
`… 0 0 0 1px inset` in the brand colour while Shift was held, and unchanged afterwards. Shift is half
of the range selection, so it appeared during the one gesture it was most confusing during.

The row now records how it was focused — `pointerLeftRecently()` at `focusin`, the same pointer clock
the rename box uses — and applies the ring's classes only when the answer is no. A focus the keyboard
really moved still rings.

**Two things worth carrying forward.** The e2e guard asks for `boxShadow` rather than a class name, so
it fails if _any_ rule turns a ring back on. And it **deletes its own rows**: `Tests` is emptied only
at the start of a run, so three extra rows added this early in `containers.spec.ts` put two later
fixtures below `revealRow`'s sweep and failed them — twice, in different tests, which reads exactly
like a flake and was not one.

**Still open, and it is a product decision rather than a bug.** `Shift Shift` opens the command
palette. A mouse press now cancels a half-finished tap, so Shift-click → Shift-click is safe, but
_tapping_ Shift idly and then Shift-clicking within 400ms still opens it — the palette fires on the
second press, before anything can know a click is coming. Deferring it to the second _release_ would
close that and would change when the palette appears for everyone.

**2026-09-06, last: a drop indicator that nothing took down.**

Reported as "that weird blue border" on a sidebar row, with a screenshot. It is a **stale drop
indicator**, and it was in seven places.

The ring and the line are per-target state, cleared by three things: a `dragleave`, a `drop` on that
target, and a `dragend` — which fires on the element the drag _started_ from and on no other. So every
way a drag can end while the pointer is still over a target left that target painting: Escape
mid-drag, a drop outside the window, a drop into another application. Reproduced by hovering a folder,
hovering the top edge of another row, and firing `dragend` on the source: ring and line both still
there.

`dropIndicator(idle)` in `state/drag.ts` is a ref that resets when `dragging` goes false, which the
window's own `dragend`/`drop` listeners already cover. Three indicators on a sidebar row, the top
level, the favourites, the two rail tiles and the tab strip's pair now use it — all seven had the
fault, because all seven were written the same way.

Worth knowing for the next report of this shape: it was **not** the focus ring. `focus-visible` never
matched on a click in the probe, and the row's ring and the drop ring are the same colour
(`--ring: var(--brand)`), which is most of why one reads as the other.

**2026-09-06, later: the sidebar draws one insertion line, and a selection can be more than one row.**

Two reports about the tree, and the second one was not a bug in a feature — it was a feature that had
never been written.

**"There seem to be two slightly different insertion positions."** There were, and they were 2px
apart. "After this row" and "before the next one" name one place, and each was drawn against the edge
of whichever row claimed the pointer; a row is 32px inside a 34px stride, so the line jumped as the
pointer crossed the middle of the gap. Measured in a browser before the fix: centre y=742.0 from
above the boundary, y=744.0 from below it. `DropLine` takes the `gap` now and centres itself on it —
half the gap plus half its own thickness. The old constants were that formula for a gap of 0 and a
gap of 4, which is why **the tab strip was right by accident** (its tabs really are `gap-1`) and why
the rail's tiles, which used the horizontal pair against a `gap-1` column, had the same fault at
twice the size.

**Ctrl-click and Shift-click "worked every second time or so".** Neither had ever done anything: the
sidebar had no selection set. `selectedContainerId` is not one and must not become one — it follows
the panes, so it names whatever the active tab shows and moves for reasons nobody chose.
`components/sidebar/selection.ts` is the set somebody builds by hand, and the rows are drawn from
both.

A plain click is a selection of one, so the next Ctrl-click has something to add to. Shift-click
draws the run from the anchor and a second one adjusts _that_ run rather than leaving the first
behind. A range never crosses a section: Files, Favourites and Shared are three orders with no
boundary between them anybody could point at, so each publishes what it is drawing — the whole list,
not the virtualised window, because a range routinely spans rows that are not in the DOM.

**What makes it a feature rather than a highlight** is the two gestures that read it. A drag carries
every marked row (`ContainerDrag.containerIds`, optional, the grabbed row still first so a target
that has never heard of it does the right thing), and Delete deletes them all after one question that
names the count. Dropping between two rows recounts the index per container and adds the offset only
on the `after` side — before a row, the row moves down as things pile up in front of it; after a row
it does not, and the selection would arrive reversed.

**And a collision only the browser could show.** Double-tap Shift opens the command palette, and that
state machine only ever saw keydowns. Two Shift-clicks are two bare Shift presses well inside the
400ms window with a mouse press between them, so selecting a range opened the palette — which is
almost certainly what "every second time or so" was. A `pointerdown` now ends a half-finished tap,
which is what the machine's own first rule already said about the keyboard.

**Left deliberately.** The drop indicator during a drag is still computed against the row that was
grabbed, so a mixed selection whose first row a destination refuses shows no line even where the
others would land; the drop itself asks per container. The context menu's other items — cut, copy,
favourite, share — still act on one row, and there is no Ctrl-A and no keyboard movement in the tree
(there never was).

**2026-09-06: the copy has a clock, and it forgets things.**

Three observations about the desktop app, each turning out to be true: the offline copy holds more than
the server does, the sync at startup loads the server heavily on several cores, and while it does the
app shows nothing except a counter saying nothing is waiting to be sent.
[ADR 0124](adr/0124-one-clock-and-what-it-cannot-tell-you.md).

**The walk asked for 80,000 documents to find 563.** `Backfill.document` used `request` rather than
`fetch`, so every launch fetched a full CRDT snapshot of every container — twice for anything with
children — and the server answered each by loading a Loro document out of Postgres and exporting it.
Measured here: 54,812 live containers, **563** with any CRDT update at all, and one snapshot request
timed at 47 ms. About 99.3% of the expensive half of every pass constructed and exported an empty
document.

**`crdt_update.seq` was already the right idea and nobody used it** — a global `bigserial` whose own
comment says it is global "so that a reader can ask for everything after this watermark with one index
scan". So: one sequence, `note_change_seq`, drawn on by that column _and_ by a new `container.rev`,
which a **trigger** sets because more than thirty places write a container row and one of them
forgetting would make a copy quietly miss that container. `GET /api/containers/changes?since=` is the
feed over it. A launch on a quiet day is now **two requests**; measured against the running instance,
the feed answered empty in **8 ms**.

**`Projection.forget` was written, correct, and called by nothing**, which is why the copy only ever
grew. Rows are harvested out of any stored answer — mostly listings — and a deleted container just stops
appearing in one; nothing revisited the row left behind, and `GET /containers/:id` would not have helped
because a soft-deleted container still answers 200 with the whole body. Offline search returned things
that were gone. It is now called from the socket (a delete while the app runs) and from a sweep at the
end of a complete pass — at the end and not per listing, because a container that _moved_ is missing
from the listing it left before it appears in the one it joined.

**What a clock cannot do, written down rather than discovered later.** A row deleted outright is not
there to carry a `rev`, so no feed can report it; since ADR 0123 almost every deletion is a _soft_ one
and those are ordinary updates the feed does report, and the rest is what the daily full pass is for.
A sequence also has gaps that can commit out of order, so the watermark is taken from committed maxima
and read _before_ a walk rather than after — which narrows it; the full pass closes it.

**Found while writing it:** the feed went through `fetch`, which answers out of the copy for anything
held and less than a day old — and the feed's URL is stable exactly when nothing is changing, so a quiet
launch would have re-read yesterday's "nothing has changed" off disk forever. It has its own `live`
helper now, with a test that asks twice and requires two requests.

**And the copy is visible from outside the settings dialog.** The rail's settings tile already carries
the connection dot; it now also says when a copy is running and how far it has got. Verified in a
browser with a stubbed bridge: a blue pulsing dot and "Settings and account · Connected · Copying 1241
of 5000".

**2026-09-05, last: the trash ends, and two of the things that make that safe were only found by
running it.**

Asked for a trash people can restore from, an immediate delete for what makes no sense to restore, **no
soft delete beyond that**, a week's retention, in Settings, and a confirmation on the deletes that
warrant one. [ADR 0123](adr/0123-the-trash-is-a-week-long.md); the proposal is
`docs/proposals/the-trash-is-a-week-long.md`.

**Most of the classification already existed.** The first draft proposed inventing a field for the
mirrored types; `derived: true` is already declared on all fifteen of them and the shell already
withholds the delete from those rows. What was missing was the server enforcing it — and the gap was
reachable: a trashed `mail-folder` is invisible to the mirror that made it, so the next poll creates a
second one and "restoring" gives two folders with the same IMAP path. It is refused for a **user** and
allowed for the **plugin that owns the type**, because a mirror deleting a message the remote dropped is
the mirror doing its job. One genuinely new field, `deletion: "immediate"`, with one user: `link`.

**Deleting a mail account destroys its password now**, not when the trash empties, and the dialog says
so before it happens.

**Two things this got wrong, and how.** Both were found by measurement, not review.

- **The sweep cannot key on `deleted_by`.** That column says whose trash _listing_ a row belongs in, and
  the development instance held 21,053 trashed containers with **none** of them carrying it — so the
  sweep would have collected nothing at all on the one instance it was written for. Worse forward:
  every delete a plugin service makes leaves it null, so a mirror's delete would have been a soft delete
  with no end, which is the single thing the design exists to prevent. It collects the top of every
  trashed _region_ instead.
- **A purge must rescue anything still alive under it.** A delete marks its whole subtree, so there is
  ordinarily nothing live under a trashed folder — and this instance had **29,937**, 28,286 of them
  under one trashed folder called "Tests" left by the e2e suite. They are unreachable in the sidebar and
  findable by search, so deleting them is not free. Live descendants are lifted to the nearest surviving
  ancestor now, and past fifty of them the purge refuses by name rather than making a second mess.
  `move` also learned to refuse a trashed destination, which was the last way into that state.

**The first purge ran against the development instance and cost more than it should have.** 32,504
containers from 3,971 regions — roughly 15,400 trashed and roughly **17,100 live**, in exactly the state
the rescue now prevents. The rescue exists because of that number. The database was consistent
afterwards (no dangling `parent_id` or `root_id`, no orphaned search rows or blob references) and 267
blobs correctly fell to a zero refcount.

**Verified in a browser as well as in tests.** The subtree confirmation, the credential confirmation on
the real GreenMail account (cancelled — the account and its secret are untouched), the Settings panel
showing one entry per delete with its count and "deleted in 7 days", and a restore emptying it. 22
integration tests, one of which puts the old restore back and shows the row survives anyway now that
there are two independent guards.

**2026-09-05, last: the backup moved off the API that was pinning the operator, and the operator moved
too.**

Asked why the CNPG 1.28 deprecation was being left for later, and the honest answer was that the
version arithmetic had not been done. Doing it: the operator's warning says `barmanObjectStore` "will
be completely removed in CloudNativePG **1.28.0**", which reads as a deadline and is a fact about the
past. **1.30.0 is current.** 1.27's last patch was 1.27.4, in April 2026, five months ago and none
since. So the deployment was running an out-of-support operator, and the reason it could not be
upgraded was the backup configuration — the one component whose entire job is to still work on the
worst day was holding the cluster on a control plane that gets no more fixes. Deferring would have
meant doing the migration later, under a database with real data in it, to escape a problem that was
already present.

**Migrated to the Barman Cloud plugin.** An `ObjectStore` (`barmancloud.cnpg.io/v1`) holds what
`spec.backup.barmanObjectStore` held; the Cluster names it in `plugins` with `isWALArchiver: true`;
the ScheduledBackup takes `method: plugin` and `pluginConfiguration`; `externalClusters` takes a
`plugin:` block with `serverName` inside it. **Retention moves onto the ObjectStore** — the one
non-mechanical part of the translation, and leaving it on the Cluster gives an archive with no
retention while the configuration still appears to name one. cert-manager (v1.21.1) and the plugin
(v0.14.0) join the operator as cluster-wide prerequisites in the README; the plugin must live in the
operator's namespace and needs CNPG ≥ 1.26.

**Continuity was the thing to prove, and it was measured.** Segments `…2E` through `…33` were written
by the in-tree implementation and `…34` by the plugin, into one unbroken sequence under the same
`note-pg/wals/` prefix with the same base backup beside them. Then the whole rehearsal again from the
far side: a marker written after the switch, archived by the plugin, restored out of
`note-pg-restored`, read back — with row counts, `datcollversion` and `pg_trgm` checked and the
application's own `-app` secret answering a trigram query. Then the operator to **1.30.0**, after
which `ContinuousArchiving` stayed true, a forced segment archived cleanly, and `/api/health` still
answered 200.

**`v0.14.0` rather than the newest plugin**, which was two days old. It is pre-1.0 and releases about
monthly, and this is the piece that is read exactly once, on the day everything else has already gone
wrong — `.npmrc`'s cooldown reasoning, applied to a cluster component.

**2026-09-05, after that: the backup was rehearsed on the real cluster, and the rehearsal found a
fault in its own runbook.**

The user said to experiment with `note-prod`, so `backup.tf` went on with `tofu apply` rather than
staying configuration. Staged, because two things had to be true in order.

**The credential rotation first, and rustfs survived it** — which was an open question. Generating the
object-storage pair means the first apply rotates it, and rustfs holds that pair as its _root_
credentials on an existing volume. It restarted at 16:28 with a new key and served its existing
object straight back, 966 bytes, byte-for-byte. So rotating rustfs's root credentials on live data is
safe, and the `note/secrets` annotation added an hour earlier is what made the pods pick the change up
at all.

**Then archiving.** `ContinuousArchiving: True`, `LastBackupSucceeded: True`, and — the part worth
doing rather than trusting — 4.2 MiB of real bytes in the bucket: `base/20260905T163159/data.tar.gz`
and four WAL segments. `immediate: true` on the ScheduledBackup is what meant there was a base backup
within seconds rather than at 02:30, which is the window that would otherwise have had archived WAL
and nothing to replay it onto.

**Then the restore, made rigorous on purpose.** A row was written into the live database _after_ the
base backup, a `pg_switch_wal()` forced its segment out, and only once `last_archived_wal` reached
`…31` was `note-pg-restored` bootstrapped from the archive. The row came back — so WAL is replayed,
not merely unpacked, which is the difference the whole design rests on. `container` matched at six
rows, `datcollversion` was identical at `153.14`, `pg_trgm 1.6` was present, and the generated
`-app` secret connected **as the application** and answered a trigram query with the `<->` operator.

**And the fault.** The recovery manifest written earlier that day omitted `bootstrap.recovery.database`
and `owner`, whose defaults are `app`. Restored without them — measured, by putting the fault back in
a second cluster — CNPG reports `Cluster in healthy state`, creates an **empty** `app` database
beside the restored `note` one, and writes an `-app` secret whose connection string _works_. 0 tables
in it, against 33 in `note` sitting beside it untouched. The earlier note said it "points at nothing",
which would at least fail; it points at a real empty database, and a migrate Job aimed there would
build the schema in it and bring the instance up blank with every row present and unreferenced. The
README and ADR 0122 now carry what was measured rather than what was reasoned.

**One thing to plan for:** the operator emits an admission warning on every apply saying
`barmanObjectStore` "will be completely removed in CloudNativePG **1.28.0**". Upgrading the operator
past 1.27 is therefore a blocking change for this configuration, not a routine bump — it becomes an
`ObjectStore` resource plus a `plugins:` entry, with the bucket, credentials and schedule unchanged.

Both rehearsal clusters and the marker table were deleted afterwards; `note-prod` is left with
archiving on, a nightly ScheduledBackup, and the blob CronJob.

**2026-09-05, last: a pre-production pass — the fixtures, the credentials, the hop count, and backups.**

A read of the tree against "what has to be true before the first production deploy", and then the
items it turned up. Six things, of which two were live faults, two were configuration that shipped
the development answer, one was a dead variable that read as a promise, and one was M11.3.

**The hop count was the unsafe mode, not the safe one.** `npm audit fix` took fastify to 5.12.1 and
the build stopped compiling, because 5.12.1 removes `number` from `trustProxy`'s type. The reason it
was removed is the finding: a hop count **cannot validate the immediate peer**
(GHSA-3m5p-2c4r-xxw2). `config.ts` had a long comment arguing that skipping a known number of hops
reads the `X-Forwarded-For` entry only our own gateway could have appended — and it does not follow,
because nothing in a count asks who connected. Anything reaching the server pod directly, which on
Kubernetes' flat pod network is every other pod, could send its own `X-Forwarded-For` and have it
skipped back through identically. The deployment ran `TRUST_PROXY_HOPS = 1`. It is `TRUSTED_PROXIES`
now — a list of addresses or CIDR blocks, `pod_cidr` in the cluster — and the old name is _refused_
at startup rather than ignored, because silently dropping it would key every address-keyed limit on
the gateway's own address and give the world one bucket.

**The hostile fixture shipped to every deployed instance.** `probe` reaches for an external origin
and ships `* { color: red !important }` on purpose, so that `connect-src 'self'` and the shadow root
are proved against something that fights back, and its manifest has said "must never be installed on
a real instance" since it was written. It said it to nobody: `sync-plugins.ts` had one list, probe
was in it, and the deployment's `note-plugins-sync` Job runs that file. Nothing ever looked wrong,
because the CSP and the shadow root are exactly what it exists to fail against. Fixtures are their
own list now, behind `NODE_ENV`; the e2e suite was never affected, having always carried its own.

**The object store's credentials were `noteaccess` / `notesecret`** — `infra/docker-compose.yaml`'s
values, published in this repository — as tofu _defaults_, while `terraform.tfvars.example` opened
with "everything without a default is required" and did not mention them. Generated now, like the
render service token and for the same reason; the old pair fails the plan by name. **Note for an
existing instance:** applying this rotates rustfs's root credentials, and the plan says so.

**`ENCRYPTION_KEY` is gone.** The config schema declared it and no code has ever read it, so the one
thing it looked like a promise of — `.env.example`'s "32 bytes, base64. Used for CRDT blobs and
attachment payloads" — was wrong twice: an instance that set it was deriving from `AUTH_SECRET` and
had no way to find out, and neither CRDT blobs nor attachment payloads are encrypted here at all.
`SECRETS_KEY` is documented in its place, and D3 in `Note.md` now says which half of "volume +
column-level" this platform implements and which is the deployment's.

**Two legacy shapes went, and one stayed.** The withdrawn `settled` chat step (ADR 0074/0091) is out
of the protocol union — and the note that sat on it saying removal "means a migration over every
stored turn" was wrong about which half was at risk. `chat-document.ts` has always parsed steps row
by row, so the store never cared; the **wire** did, because `z.array(chatStepSchema)` fails the whole
array on one bad element, which fails the node, which is the entire message. `chatStepsSchema` keeps
what it recognises, which matters forward rather than back. `setAclRequestSchema` was narrowed to
`shareableLevels` — no behaviour change, `SharingService` has always refused an unshareable level,
but the schema is the OpenAPI and advertised four levels where two are taken (ADR 0116 amended, and
its "view, comment and edit are offered" sentence corrected: `comment` never was). The calendar's
`notes`-as-characters field was **checked and kept** — it is not legacy, it is where an invitation's
`DESCRIPTION` still arrives.

**And backups exist** (ADR 0122, PLAN.md M11.3). The design note is that "CRDT snapshot integrity"
had no ordering problem in it — the oplog is `bytea` in the same database — and that a restore is
**not a rollback**: peers heal the server forward on reconnect, which also means a delete does not
stay deleted and the desktop outbox replays. Blob half verified against the running cluster; the
Postgres half is written and unrehearsed, and is now PLAN.md item 35.

**Two things a next session should know.** `npm audit --omit=dev` is down to nodemailer alone, whose
fix is a semver major published 2026-09-04 — inside the two-day cooldown, so it is not installable
until 2026-09-06; the six advisories are checked one by one against `mail/service/imap.ts` in a
comment there, and five concern options that file never sets. And **folding a migration into
`0000_init.sql` stops being safe at the first deployment**: drizzle's migrator compares the journal's
`when` against the last applied `created_at` and never compares the hash it stores, so an edited
baseline is a migration the database believes it has run — `Migrations applied.`, Job green, column
absent. CLAUDE.md §5 has it.

**2026-09-05, later: inheritance no longer breaks, and `container.inherit_acl` is gone.**

The flag stopped a permission walk climbing past a container — the private pocket inside a shared
folder. **Nothing could set it.** `PUT /acl` took an `inherit` field, `SharingService.setInherit`
enforced that only the owner could send it, and no caller in `packages/client` ever did; the sharing
dialog read inherited grants and offered no control over them. Nothing said when it _was_ set either:
a folder's dialog promises "everything inside this is shared too", and a break made that false with no
marker on the parent and none on the row. On the development instance, 92,593 containers and not one
with it set. ADR 0118 has the reasoning; what a share means now is the whole subtree, and something
that should not be shared is not put in a shared folder.

What went with it: the `where chain.inherit_acl` stop condition in every recursive walk,
`AclService.setInherit`/`onInheritChanged`, `SharingService.setInherit`, `TreeService.resplit`, the
`inherit` field of both ACL DTOs, and `AclService.aclRootOf` — whose replacement, `TreeService.rootOf`,
is not a walk at all but a read of `container.root_id`. The `admin` requirement in
`assertMayReparent` went too: with one root per account and no break, every move that passes the
cross-tree refusal (ADR 0116) is a move inside one set of grants, so there was nothing left for it to
protect. The column was dropped by folding the migration into `drizzle/0000_init.sql`, and the folded
baseline was proved against the live database through `information_schema` — 297 columns, 89 indexes,
79 constraints, identical.

Two tests were deleted rather than rewritten, because their subject was the break: the listing that
omitted an unreadable child, and the search that stopped at a sealed document. Neither case can be
constructed any more — which also settles the last line of the audit entry below: an `edit` grantee
can no longer trash a subfolder they have never seen, because there is no longer a way for one to
exist inside a folder they can read.

**2026-09-05: sharing was audited the day after it shipped, and two doors beside it were closed.**

`SharingService` held — only the owner shares, ownership follows the tree, nothing crosses trees, a
revoked grant closes every open subscription. The two findings that were fixed were both _edges_ of
sharing rather than sharing itself, and both were confirmed with a probe against a real database before
anything was changed. ADR 0117 has the reasoning:

- **The text door followed a link without asking whether the reader may see the target.** A
  collaborator with `edit` on a shared folder could plant a link to a page a third person had shared
  with them alone, and the folder's owner read the page's text through it — after the share was
  withdrawn, too. `TextProjectionService.walk` now resolves the walk's own user against the target and
  otherwise reads the link as its title.
- **`edit` on an account could repoint it.** `PATCH` of `config` on a `mail-account`, `mediawiki-site`
  or `rocketchat-server` needed `edit`, and the stored password stayed attached to whatever `host` or
  `url` was written — so a collaborator could have the owner's credential delivered to a server of
  their own. For any type declaring `secrets`, `config` and `PUT /secrets` are now the owner's or the
  plugin service's; title, icon and colour stay at `edit`. The sidebar offers **Configure…** on such a
  type to its owner only.

Named in the audit and **deliberately left**: a triggered workflow run acts as the owner while `enabled`
lives in a graph an `edit` grantee may write (ADR 0112 left this open, and sharing makes it real); the
plugin RPC route answers 403 for an unreadable-but-existing container before the guard, where every
other door says 404; the sharing view and the container DTO disclose ids of ancestors the caller cannot
read. An `edit` grantee may still trash the folder shared with them, including a subfolder inside it
that broke inheritance and which they have never seen — soft, and the owner's to restore.

**2026-09-04, later still: sharing exists, and it cost an ownership rule rather than a dialog.**

`PLAN.md` has called the sharing dialog "a day's work, the only finished API in the tree with no
caller" since Milestone 1. The API was finished and wrong in three places, each of which only becomes
visible the moment something calls it. ADR 0116 has the reasoning; the short version:

- **`PUT /acl` asked for `admin`**, which is a level a _grant_ can confer. So whoever received a share
  could pass it on, indefinitely, and the person who made it would never be told. It now asks for
  **ownership**, which nothing can confer.
- **A collaborator's work in a shared folder belonged to the collaborator.** `create` set `owner_id`
  to the acting user, so sharing a directory at `edit` meant that the first page made inside it was a
  container its owner was not `admin` on — they could not share the folder and have it follow, and
  could not delete their own folder without leaving a foreign row in it. `owner_id` is now always the
  parent's owner, for a person exactly as it already was for a plugin service.
- **A move between two people's trees was a permission question.** It is an ownership question, and
  ownership does not move: the move is refused in both directions, for everybody, and the gesture
  leaves a **link** instead — which the sidebar decides before the mouse comes up.

`admin` is no longer offered as a share level. It was the grade that reads as authority and never was
one; grants written before this are still enforced and are shown in the dialog as what they are.

**The sidebar is three stacked trees now** (§6.2): Favourites, Files, Shared with me. Each collapses
from its header, the two at the ends carry a dragged height, `PanelResizer` learned the second axis
rather than growing a horizontal twin. Three things worth knowing about it:

- **Being open is keyed by the row, not the container** (`rowKey(scope, id)` in `state/containers.ts`).
  Without that, expanding a favourite opened the same folder in the files tree below — one row
  answering for another, which is the fault a link would have had if `expanded` were keyed by target.
- **The favourites take a drop.** Between two rows orders the list (it is a per-user setting, so
  "where" is an index rather than a sort key); into a row is the ordinary move into that container;
  the space below is "pin it at the end".
- **Shared roots came out of the files tree.** They used to be rows at the bottom of it; with a
  Shared section they were listed twice in one sidebar.
- **An empty section is not drawn**, header and divider and all. Two other arrangements were tried
  first and both were reported within minutes of being on screen: a fixed height on an empty section
  wastes a third of the sidebar, and shrinking one to its header takes its divider away, which reads
  as a control that has gone missing. Not drawing it takes the question away — at the cost of the
  first favourite having to come off a row's context menu, because a drop target for pinning cannot
  exist before there is a section to drop into.

**A document shared at `view` opened blank, and it was one flag asked twice.** `DocumentView` decides
what to _draw_ from "is this editable" and decided what to _fetch_ from "is this a tab". Those agree
for every document you own and disagree for exactly one case — somebody else's page, in a tab, at
`view` — so the markdown view was drawn with a source nothing had filled. The first thing anybody saw
of a read-only share was an empty pane: no editor, no text, no message. Both now ask `editable`.

**Nothing a share does should reach the console.** The platform answers "you may not read this" with a
404 and must (`AclService.require`: telling a refusal from a non-existent id tells a prober which
guesses were real). But every ordinary `GET` for a container that turns out not to be ours is then a
red line the person using the product sees and cannot act on — and a product with sharing in it has
three places that ask about a container they may well not get: the walk up from something shared, an
embed pointing at a page that was not shared, and a tab opening either. All three go through
`findContainer` now, which asks the **batch** route (ADR 0059): 200 with the unreadable ids left out,
so "not yours" arrives as a missing map entry rather than an error status. It falls back to the single
route when the batch one cannot be answered, which offline it usually cannot — the copy is keyed by URL
and holds `/api/containers/<id>`, never the batch URL that names it beside four others.

**And the offline copy walks the shared tree.** `Backfill` started at `containerRoots`, so a folder
somebody shared — which lives inside _their_ root, one this account cannot list — was never copied.
Offline that reads as nothing having been shared, which is exactly the failure mode ADR 0108 exists to
make impossible. The walk seeds itself from `containerShares` as well now, de-duplicated against the
roots so a shared _root_ is not walked twice.

**And a fixture that shares can un-share.** `seed:sharing` finds Robin's folders by title so that it
can be run twice; the first version then called `SharingService.share`, which **replaces** the grant
list, so seeding for a second person silently took the folder away from the first. Which is what
happened — running it for the e2e account left the development instance correctly reporting that
nothing was shared with it. It merges now, and the general shape is worth remembering: `share` is the
_dialog's_ operation, and anything that is not a dialog wants to read the list before writing it.

**Two accounts are now a fixture rather than a chore.** `npm run seed:sharing` makes `robin@note.local`
and wires shares in both directions with whoever you name (`--for`, default `SEED_ADMIN_EMAIL`); it is
idempotent, and goes through `ContainerService` so the tree document agrees with the columns.
`e2e/sharing.spec.ts` is the two-account suite, with `e2e-p<n>@note.local` provisioned per worker by
`globalSetup` — a **member**, because an administrator passing a check by being one proves nothing
about a grant.

**2026-09-04, later: the tree is a virtual list, and a delete does not stay cascaded.**

**The flaky e2e test is closed, and it was never about timing.** `shell.spec.ts` → "drags a tab onto
the tree as a link" failed once in a 4-worker run and passed alone in 1.9s, which is the signature
everything in this file says not to chase. Reproduced 1-in-10 at `--workers=1` with `--trace=on`, and
the call log is unambiguous: the drag pressed the mouse on the tab, then waited out the whole 30s
looking for `getByRole('treeitem', { name: 'Tests' })` — a locator that never resolved.

Since 2026-09-01 `ContainerTree.vue` renders **only a window of rows** (`rows.slice(first, last)`,
`OVERSCAN = 6`). So a row that is merely scrolled away is **not in the DOM**, and Playwright — which
scrolls an invisible element into view for you — has nothing to scroll to. Measured directly: a
directory with 70 children, scrolled to the bottom, and the parent's own treeitem count is 0, for
ever. The test reached for `Tests` cold, right after `openFixtures` had scrolled down to its fixture,
and whether that worked depended on how full `Tests` was — which is why it passed alone, passed early
in the file and failed late in it.

Six call sites across five specs reached for `row(page, testsRoot)` with no `revealRow`. All six now
reveal — and four needed a **second** reveal, because revealing scrolls the tree and takes whatever
the test looks at next out of the window. That is the trap in the fix: the reveal is not free.

Two assertions had to change with it. Counting treeitems is a statement about the scroll position as
much as about the data, so "there are now two rows named X" became a question to the API, the way
`agent.spec.ts` already asks it. And filtering that listing by _name_ finds nothing: **a link carries
no title of its own**, it resolves one from its target, so it is stored with an empty title and only
the tree knows what to call it. `linkTo` is the field that means "a second name for that container".
Filtering by name made a drop that had worked every single time look like a drop that never happened.
18 consecutive repeats green, where the original was 1-in-10.

**A soft delete does not stick to the descendants** (found while working out why the dev log grows
1.3 GB an hour). Deleting a directory over the API:

```
+   0ms : dir=deleted  child=deleted  grandchild=deleted
+1000ms : dir=deleted  child=live     grandchild=live
```

`ContainerService.remove` marks the whole subtree in the columns — a recursive CTE, verified correct
by hand — but `tree.setDeleted` marks only **that one node** in the tree document. `TreeService`'s
settle then writes the columns from the document, sees every descendant's placement still saying
`deletedAt === null`, takes the restore branch and calls `markSubtree(child, null)`. `remove`'s own
docstring is about a near-miss of exactly this and its write ordering fixes the container's own row;
nothing fixes the children.

**39,167 live rows sit under a deleted parent** on this instance, and `listByType` — the only door a
plugin service has for "what exists" — filters on the row's own `deletedAt`. So the chat mirror polls
**213 deleted RocketChat servers** every 30 seconds: ~20,000 API requests a minute on a stack nobody
is touching. That is the whole of the log volume, and it reads from outside as a noisy log and a busy
machine rather than as a delete bug. **Not fixed** — it is a change to delete semantics with data
behind it. The likely fix is in `TreeService.setDeleted`: mark the subtree in the document, the way
`markSubtree` marks it in the columns.

`.env` is now `LOG_LEVEL=warn` (was `debug`). Worth knowing before turning it back up: `debug` was
**1%** of the volume. The mix in an idle minute was ~10,000 INFO to 4,900 USERLVL to 136 DEBUG —
Fastify's `incoming request`/`request completed` pair, ~14 pretty-printed lines per request, plus the
`service.access` audit line. Nothing rotates the log; `truncate -s 0` reclaims it with the stack up.

**2026-09-04: a count can say All, and there is one number box** (ADR 0115).

Three things, from one look at the MediaWiki site dialog.

**The focus ring was cut off**, which is what was reported and reads as the _field_ being cropped.
`ConfigureContainerDialog`'s form is the scroll container and every field is its full width, so the
3px outset ring lost both sides — measured `left: 0, right: 0` against the form's box, where the fix
is a negative number. The icon picker's grid had the same shape on its top row and left column
(`0, 0` against the `ScrollArea` viewport). Both now carry 4px of room, a pixel more than the ring
because a dialog centred by a translate lands on a fractional pixel — 3px measured 2.9. Nothing else
in the shell has a control flush against a scroll edge: the settings sections are `p-5` inside their
`ScrollArea`, the workflow node panel `p-3`.

**`x-note-unlimited` makes an empty box an answer.** The wiki's `pages` and `categories` windows had
no way to say "all of it" — `0` was already taken on one of them and means the opposite — so the form
now draws an **All** toggle beside such a box. There is one piece of state, whether the box is empty,
so pressing All clears the number and clearing the number selects All, and neither can drift.
Stored as `null`, which is deliberately not an absent key: absent means "a site added before the
field existed, use the default". `readSettings` turns `null` into the listing ceiling, and that is
not the same as typing 5000 — a pass walks up to `MAX_SCAN` whatever the setting says, so All keeps
meaning "everything a pass reaches" if the ceiling ever moves.

**`<input type="number">` is gone from the product.** `@note/ui/number-input` wraps shadcn-vue's
`number-field` (added with the CLI) and wears `Input`'s own classes, so a column of mixed fields is
one design. It fixes three faults that only show up in a form with several: the **wheel** edited a
focused field, and this dialog _is_ a scrolling box full of them; Chrome draws its spinner only on
hover, so one control always looked unlike the rest; and `minimum`/`maximum` were read by nothing at
all — a schema saying `maximum: 5000` accepted 90000 and stored it. Verified in the browser: 90000
clamps to 5,000, the wheel over a focused field changes nothing, All round-trips as `pages: null`.
The other three number inputs in the product — token expiry, the offline limit, the recurrence
interval — went the same way.

Two consequences worth knowing. The input is `type="text"` with `role="spinbutton"`, so a selector
looking for `input[type=number]` finds nothing, and the value is locale-formatted (`5,000`). And it
commits on **blur and Enter** rather than per keystroke, which is reka's design and is right for both
callers with a save button.

**Left alone, and worth someone's time:** that form is a native `overflow-y-auto` div, which
`CLAUDE.md` says should be a `ScrollArea` — converting it needs the viewport bounded in an absolute
length, since the dialog is `max-h-[80vh]`. And the Wiki URL field is drawn as a three-row
`Textarea`, because `SchemaFields` picks a textarea for any string whose _description_ runs past 80
characters — a heuristic about the label deciding the shape of the value.

**2026-09-03: an export is a MIME type the container type offers** (ADR 0114).

The whole export path was one axis — `ExportFormat = "pdf" | "svg" | "png"`, `svg` refused
unconditionally — with one producer behind it, the render service photographing a container's
`toExportable`. Both consumers asked for the same thing, spelled at the call site: `format: "png"`.

That is right for a page and a table and **wrong for everything that is already a file**, and three
types had each grown a private channel to get round it. An event could write iCalendar, reachable only
from the invite button; a citation could write BibTeX, to the **clipboard**; a file was exported as a
_photograph of its viewer_, so embedding a PDF in a mail attached a PNG of page one. None was a bug in
the pipeline — the pipeline had one answer and it was wrong here.

Now `exportFormats(ctx)` answers per container, best first, and `toExportBytes` is the door for a
format that is not a picture of anything. The caller says what the far end takes (`["*/*"]` for mail,
`["image/*", "application/pdf"]` for chat) and `negotiateExport` takes the first offer that survives —
so an event mailed anywhere goes as an appointment and the same event posted to a room goes as a
picture, **with no special case in either plugin**. A person overrides it per embed from the card's ⋯
menu, which writes `!embed[…]{export=text/calendar}` into the draft's own source, so the choice exists
only on text that has not been sent.

Verified end to end against the dev stack rather than in tests: a mail sent through GreenMail arrived
carrying `Export probe standup.ics` (`text/calendar`, `METHOD:PUBLISH`) and `probe.pdf`
(`application/pdf`, 606 bytes) — **byte-identical to the upload**, because the platform stores by
digest, so the export job came back pointing at the blob the file already was. It also caught the one
bug tests would not have: the attachment was first called `probe.pdf.pdf`, since a `file` container's
title _is_ its file name.

**A diagram had never been exportable, in any format.** Found while making SVG real (PLAN item 22,
closed). Hylimo's `toExportable` returned the interactive view, which never sets `data-export-ready`,
so every diagram export waited out the page's twenty-second timeout; and the export page is a block
with no height, so `h-full` resolved against nothing, the canvas was zero pixels tall and sprotty's fit
divided by it — `transform="scale(0.01) translate(100000,NaN)"`. It now has a `DiagramExport.vue`, is
sized by its own aspect ratio the way an embed is, and reports readiness once the layout engine stops
changing its mind. PNG, PDF and SVG all verified; the SVG opens standalone with its subsetted fonts.

**An export is not an invitation, and two of the four properties that say so were wrong.** The same
`writeIcs` produces both over the same `UID` space, so `toExportBytes` was reviewed against
`invitationFor` line by line. `METHOD:PUBLISH` and the absent `ATTENDEE` were right; the first attempt
also dropped `ORGANIZER` — which RFC 5546 _requires_ for a `PUBLISH`, and which is a different
question from the guest list — and wrote `SEQUENCE:0` for an event whose real revision was 3, which
announces a copy _older_ than the invitation the recipient already accepted under that UID. At best
their client ignores it; at worst it replaces the meeting they are in with one that has no `ATTENDEE`
line and therefore no them. Both fixed, and pinned in `invitations.test.ts`. Nothing on the
invitation path changed: REQUEST, CANCEL, REPLY and the default are byte-identical to before
(checked by running the writer at both commits), and `applyResponse` hard-guards on REPLY/CANCEL so a
published copy is inert there.

**`ctx.platform.user` was empty for every plugin during an export.** `ExportView` called
`api.setSession`, which stores the access token and nothing else — the user lives in `state/auth.ts`,
whose `adopt()` was module-private — so the account fetched from `/api/auth/me` one line earlier went
nowhere. Pre-existing, and silent: an empty display name is a legal display name. It surfaced only as
a missing `ORGANIZER` line in an exported appointment. `adoptSession` is exported now, so the one
route that authenticates without anybody signing in goes through the same door as a login.

**RocketChat refused the first diagram sent to it**, and the accept list was the thing that was
wrong. `image/svg+xml` is in a stock RocketChat's `FileUpload_MediaTypeBlackList` — an SVG is a
document that can carry script — and the chat composer said `accepts: ["image/*", …]`, which matches
SVG by construction. A diagram offers SVG first, so the negotiation was right and the destination was
described wrongly; `rooms.upload` answered `400 error-invalid-file-type`.

A wildcard cannot have a hole in it, so `negotiateExport` now takes a `rejects` list too, and a
rejection beats a wildcard. Rather than hardcoding the raster types — a guess that is wrong on any
instance configured differently — the composer **asks the server**: both media-type settings are
public, and the mirror already stores `Message_AllowEditing` and `Site_Url` on the server container
the same way. Verified end to end: the ⋯ menu on a diagram now offers SVG in a mail draft and only
PDF/Picture in a chat composer, and the message arrived in the room as `SVG refusal probe.pdf`.

Two conventions to keep apart if this is touched. RocketChat's **two empty lists mean opposite
things** (empty whitelist allows everything, empty blacklist denies nothing) — and an empty whitelist
is still not a reason to post an `.ics` into a room, so the server's list narrows the composer's
intent and never widens it. And **the record of having asked is the array, not its contents**: an
empty `deny` is a server that really has no blacklist, a missing one is a server nobody has asked, and
only the second gets the stock default.

Two things this leaves standing. There is still **no user-facing "Export" action** on a container,
which `Note.md` §5.2 names — the two composers remain the only callers, and there is no workflow node
and no agent operation. And **`npm run test:e2e` was not run**: a second session's dev stack was live
on 4242/8080, and the suite attaches to a running stack and deletes its `Tests` directory. Everything
else in `check` is green. `e2e/files.spec.ts` was updated for the new request body but has not been
executed.

**2026-09-03: a mirrored message opens the chat client again, not itself.**

Reported as an embedded chat message that opens the message in a tab of its own instead of taking you
to it in the room — and true of a search hit, a reference badge and a pasted `/c/<id>` in exactly the
same way, so nothing about the embed was wrong. Capture (ADR 0087) resolved correctly at every one of
those doors: the client opened, was handed the message, and **answered that it could not show it**.
The shell believes that answer and opens the target as itself, which is why two tabs appeared and the
bare message was the one on top.

`ChatView`'s `reveal` was reading `paneWidth` before the pane had been laid out. It is taken on mount
and kept by a `ResizeObserver`, and a capture hands the view its target the moment the _instance_
registers — measured at zero, every time the client was not already open. `canSplit` was therefore
false, there was no conversation column to ask, and a room the view was one frame away from showing
was declined. It now waits for the measurement (bounded at 2s, for the pane that never gets a width),
and a pane that really is too narrow still declines — one frame later, which is what it always meant.

The wait is `settles`, moved out of `Conversation.vue` into `@note/ui/lib/reveal` where the rest of
the "answering a search hit" toolbox already lives: **a reveal arrives with the view, not after it**,
so every value one reads on its first line is a value that may not be there yet, and this is the
third fault of that shape (`docs/adr/0087`). `packages/ui/test/reveal.test.ts` covers it.

Two things this leaves standing. **Mail has the same shape and does not have the bug** — checked in a
browser, both ways: `MailAccount.reveal` awaits its first folder listing, and that round trip is long
enough that the observer has always fired by the time `canSplit` is read. It is masked rather than
absent, so a listing that ever answers from cache brings it back. And **nothing in the repo could have
caught this**: the capture e2e tests drive `probe-nest`, whose reveal has no layout to wait for, and
there is no component-mounting harness anywhere in the workspace. It was found by driving the real
shell against the dev stack with Playwright, which is the only thing that reproduces it.

**2026-09-03: a chat room being fetched says so, instead of saying it is empty.**

Adding an account mirrors no messages, so the first opening of a room is the request that fetches it
— and until it came back the transcript said _"Nothing has been said in here yet"_. Measured against
the dev container on a forty-message channel: seven seconds of that, on a room that was full. It is
not an empty state; it is a wrong answer about the only thing the pane is there to show.

`Conversation.vue` now says "Fetching this conversation from RocketChat…" for as long as it is
waiting with nothing to show — the first read, and the page `fillTheView` asks for when what came
back does not fill the pane — in the same words and the same place `PageView` says it for a wiki page
that has not been read yet. The moment the first messages land it stops claiming it, because the
transcript's own note ("Loading earlier messages…") is the honest one from there on. The state is the
room's id rather than a flag: the rail draws one room after another through this component, and a
fetch for `#backlog` still in flight when `#random` is clicked must not describe `#random`.

**2026-09-03: a wiki category is a page too — it opens, and it has what the wiki says in it.**

`mediawiki-category` was `structural`: a folder of links, no view, no content. But a category on a
wiki is also a page somebody wrote — what belongs here, what the neighbouring categories are for,
which member to read first — and the mirror was dropping all of it. It now reads the `Category:` page
as well as the filing, the type is no longer `structural` (a **single click opens** a category, like a
page, and the chevron still expands it), and `CategoryView.vue` draws the description with the members
underneath it. Four things to know:

- **The description lives in `config`, not in a `document@1`.** Declaring the CRDT layout would have
  been the obvious move and is wrong here: the projection door answers a type declaring `document@1`
  with that document _alone_ (`containers/text.ts`), and most categories on a wiki have no
  `Category:` page at all — every one of them would have projected as the empty string, and the ones
  with prose would have lost the member list. The service answers `container.toText` with both halves
  instead: the description, then up to 200 member titles and how many more the wiki has.
- **The update check is the description's revision.** One `titles=…&prop=revisions` batch per pass
  covers the whole window with no text; a description is fetched only when its revision moves, the
  same split `listPages`/`fetchPages` are. A category whose `Category:` page is deleted upstream
  loses its description — the folder stays, because the filing is still real.
- **`[[:Category:X]]` is a link, not filing.** The leading colon is MediaWiki's "point at this rather
  than doing what naming it usually does", and the parser was keeping it: descriptions came out as
  ":Category:Software" pointing at a page no wiki has. Stripped now, and `pageIndex` maps category
  titles to the folders mirroring them, so those cross-references — which is most of what a category
  page is made of — open the sibling category.
- **`ContainerList` grew a `lead` slot**, and with it the arithmetic to go under content: the window
  was `scrollTop / rowHeight`, which assumed the rows start at the top of the scroller. It measures
  where the list actually begins now. Everything else in the listing — search, paging, the windowing —
  is reused rather than restated, which is why the view is 250 lines.

The dev wiki's `Category:` pages are real pages now (`node scripts/seed-wiki.mjs`), with headings,
lists and cross-references, plus `Undescribed` — a category no page describes, which is what most
categories on a real wiki are and which has to open just as well.

**2026-09-02 (security review): three access-control fixes, and one thing left open.**

A review against three invariants — invite-only registration, nothing without sign-in, only your own
or shared content — found the first two holding and the third breaking once anything is shared at
`edit`. ADR 0112 records the rule and the three fixes; the review's other findings are listed at the
end of this entry as open items.

- **The tree reconciler believed any parent a peer named** (`containers/tree.ts`). A collaborator
  with `edit` on a shared folder could move the owner's document under a folder of their own and be
  `admin` on it by the ordinary walk. A placement is now written only when the parent is in the same
  region, not trashed, and takes the child by the containment rule; anything else is reverted in the
  document and a node naming a container from another region is detached. `PUT /containers/:id/crdt`
  no longer accepts `kind: "tree"` (protocol schema and SDK both narrowed; no plugin used it).
- **A shared workflow ran as its owner.** `POST /workflows/:id/runs` now runs as the person who
  pressed the button. Triggered runs still run as the owner — nobody pressed anything.
- **The desktop copy is per account** (`local/accounts/<user id>/`), opened at launch or at sign-in
  and swapped when another account signs in. **Nothing is deleted:** the previous account's copy
  stays on disk as a backup, and Settings → Offline copy says whose copy is open and how many others
  the machine holds. A copy from before this change is adopted by the first account that signs in.
  `Session.onUserChanged` is the hook; `LocalOrigin.attachCopy` is how the origin takes the swap.

- **Found on the way: delete and restore wrote the columns before the tree document.** A settle
  landing in the gap — the one from the container's own creation a moment earlier — read a document
  that did not know about the deletion, saw a row that did, and "restored" it. `deletedAt` came back
  null a millisecond after a 204, once in every few runs of `plugin-service.integration.test.ts`
  beside another file. `ContainerService.remove`/`restore` now write the document first, as `move`
  always has, so a settle in the gap can only agree with what the SQL is about to do.

**Node is `v24.20.0` / npm `11.19.0` via nvm** (`nvm alias default`), and `~/.profile` puts the
default's bin on PATH for non-interactive shells. That is what makes `deps:audit` — and so
`npm run check` — pass on this box at all: the earlier 24.11.1 bundled npm 11.6.2, which ignores
`min-release-age`. A shell that still reports 11.6.2 inherited a stale PATH. Playwright's Chromium
was also missing on this box (`npx playwright install chromium`), which is why one full `check`
reported every e2e test failed at `browserType.launch`.

Open from the review, not fixed here: projection tickets are a sequential counter and are not bound
to the plugin that received them (`containers/text.ts`); plugin RPC reads the row before the ACL
(`plugins/routes.ts`, an existence oracle); agent events fan out to render-scoped sockets
(`ws/agent.ts`); `walk()` follows a link without a service-type check; service tokens never expire by
default; `http://` origins are accepted by the desktop configure step and installers are unsigned.

**Why SQLite and PGlite both exist on the desktop**, since it was asked: SQLite (`node:sqlite`, no
native module) is the sealed **response cache** plus the outbox and the CRDT documents — bytes the
server answered, keyed by path, encrypted per value (ADR 0041). PGlite is the **projection** of those
responses into `container` and `search_document` rows, so offline search runs the server's own SQL
(`websearch_to_tsquery`, `ts_headline`, the subtree CTE) rather than an approximation (ADR 0061).
They could be one: ADR 0061 considered and declined "keep the cache and swap FTS5 for PGlite", and
the reverse — everything in PGlite — is blocked by PGlite being single-connection, in-memory, and
checkpointed rather than durable, which is fine for an index and not for the outbox.

**2026-09-02 (later): `chat-crdt` landed on `main`, and what landing it turned up.**

Merged `chat-crdt` (ADR 0110, ADR 0111, five commits) as `9877c71`; the only conflict was this file.
The live migration `docs/adr/0110-chat-document-live-migration.sql` was applied by hand to the dev
database after the user confirmed dropping its 1374 chats and 3780 messages (all test chats), the
two `Note.md` §3.2 edits ADR 0111 spells out are applied, and `note_chatcrdt` is dropped. Verified:
lint, format and typecheck clean; 92 client/plugin files, 1146 tests green; 42 server/container-model
files, 671 tests green after the two fixes below; `test:offline` and `test:desktop` run against the
merged stack; and a chat opened in a browser draws, takes a message, and still shows it after a
reload — the transcript is coming back over `sync` from `chat@1`.

**The `.sql` itself was deleted on 2026-09-05**, after checking that the dev database has neither
`chat` nor `chat_message` nor the three enums it drops: it was a one-off for one database, it had run,
and a script that must never be run against a fresh database is not a thing to leave lying in
`docs/adr/` beside the records. `git show 615e0dce:docs/adr/0110-chat-document-live-migration.sql` if
another instance ever needs it.

- **A `ready` blob whose object the store has lost made every later upload of that file a 500**, for
  ever. Two blob integration tests had been red on this machine since 2026-08-28 on exactly that:
  fixed test bytes whose objects vanished from rustfs while their rows stayed `ready` with
  `refcount 7`. `receiveUpload` compared the incoming bytes against nothing and never wrote. Now a
  ready row over a missing key takes the store-and-verify path with a warning in the log. Regression
  test in `blobs.integration.test.ts`; verified by stashing the fix.
- **The desktop image did not know about `packages/plugins/disposable`** — `desktop-image.test.ts`
  caught the workspace added this morning, and the COPY line is in.
- **`npm run typecheck` is the check; the `[tsc]` watcher's `TS6307` about `chat-document.ts` is
  not.** The supervisor's `tsc -b --watch` had not re-globbed for the new file; a fresh `tsc -b` was
  clean.
- **`dev.log` is 2 M lines after four e2e runs.** `LOG_LEVEL=debug` in `.env` logs every request
  with its headers; that, not the 22 `event stream socket error` lines from startup, is what made
  yesterday's log 950 MB. Worth an `info` in `.env` for a box that runs the suite.

**2026-09-02: the flaky e2e tests, round two — two of them were product bugs.**

Asked to "fix the flaky tests", after a day in which the full suite failed one to six tests a run with
a different face each time. Four full runs today on a freshly started stack: 127/2, 129/0, 129/0,
128/1 — and every failure was investigated from its trace rather than re-run.

- **A plugin is disabled for the whole instance, and the suite's isolation is per account.**
  `plugins.spec.ts` threw the switch on the isolation probe to test disabling, and for the second it
  was off every other worker had it off too: eight tests in `containers.spec.ts` and `shell.spec.ts`
  draw probe containers, and they failed with a pane unmounting mid-test and nothing in the failure to
  connect it to this file. `packages/plugins/disposable` (`dev.note.disposable`, "Disposable
  fixture") exists so the gesture is safe: one type, one line of text, and nothing depends on it. It is
  in `firstParty` in `e2e/global-setup.ts` and in the `build:plugins` and `typecheck:plugins` chains.
- **The container picker swallowed a typed `/` while the folder's listing was in flight** — a
  product bug. `Tests/Place/` typed without pausing arrived with the children of `Tests` still on
  their way, the walk judged the second slash against an empty list, stripped it, and the reader was
  left one level short of where they had typed themselves. `ContainerQuickPick.vue` now holds the
  slash while `listPending` and judges it again when the folder answers; only a folder that has
  answered and has nothing that matches gives the slash back. Made deterministic with a `page.route`
  delaying `children` by 800ms: 2/2 failed without the fix, 2/2 passed with it.
- **`Ctrl+F` in a PDF a moment after opening it answered "nothing", twice over** — a product bug in
  two layers. The reader is registered by `PdfViewer`, a fetch and a chunk after the container, so a
  search in that gap found no reader and said "only PDFs can be searched inside" about a PDF. And once
  the reader existed it was asked before pdf.js had parsed anything: `extract()` returned at once for a
  document still opening. `lib/readers.ts` has `whenReader` (bounded by the panel's signal and 15s),
  `search` waits on it for a PDF shown in full, `emptyMessage` says "has not finished loading" rather
  than "only PDFs", and the viewer's extraction awaits the open in progress. Delaying
  `blobs/*/content` by 1.5s: 2/2 failed without, 2/2 passed with.
- **`scrolls a long line sideways` read the line heights once**, right after inserting text, and
  caught CodeMirror mid-redraw: `22, 0, 22, 22`, once in four runs. It polls now.
- **Not reproduced today, and worth saying so:** `captures a plugin's open, and leaves the tree
pointing at what it names` failed two runs in four yesterday — `Tests` found in the tree and then
  absent for five seconds, eight seconds into the test — and passed four in four today. Nothing about
  it changed. What did change is the stack: yesterday's had been up for a day with a 950 MB `dev.log`;
  today's was started fresh. Treat a recurrence as a question about the stack's health before the
  test. `holds the reader's place while scrolling up past a card` also passed four in four; its
  residual (a card scrolled away before it was ever mounted, then regrown above the reader) is still
  the open question from 2026-09-01 and was not touched.
- **The technique that made the two product bugs certain** is in the commit messages and worth
  keeping: read the failing run's `trace.zip` (`*.network` names the request still in flight when the
  assertion ran), add a `page.route` that delays exactly that request, and the flake fails every
  time; stash the fix and it still fails, restore it and it passes. Remove the route before
  committing.

**2026-09-01/02: §3.2 has no exceptions, a rule about what a CRDT write costs, and one bound it turns
out we cannot have.**

Asked why the server's SQL still had chat tables when the agent looked like a plugin, and then — once
that turned out to be a face-versus-runtime confusion — whether at least the _storage_ could be like
every other container's. It could. ADR 0110.

- **A chat's content is `chat@1`, an ordinary Loro document.** `chat` and `chat_message` are dropped,
  along with three enums that only ever described a message. `container-model/chat-document.ts` holds
  the layout beside `workflow-document.ts`: maps keyed by id, plain values, reading is total. Both of
  ADR 0009's reasons for the exception had expired without anybody noticing — **ADR 0049 had already
  moved the durable write to the round boundary**, which is exactly a document's cadence, and
  `workflow@1` had already demonstrated the layout for a server-authored pointer graph.
- **Nothing on the wire changed.** `ChatNode`, `Chat` and `ChatTranscript` are untouched, so
  `runtime.ts`, `turns.ts`, the routes and the whole chat plugin are untouched too. `ChatService` is
  the only thing that was rewritten, plus the two other files that read the rows.
- **What stayed is what was never content.** `chat_turn` is a turn in flight and the three approval
  tables are a consent record; a `chat_turn` is to a chat what `workflow_run` is to a workflow. Their
  foreign keys point at `container` now, because that is all a chat is.
- **`serverAuthored`, and the guard on the wire.** ADR 0009 promised "nothing is ever deleted by
  editing" and held it up with an _absence_ — no route edited a past message. A content document has
  no such absence: `edit` on a shared chat would be a licence to rewrite somebody else's questions. The
  type declares it, `ws/sync.ts` refuses the frame, and the platform's own writes go through
  `CrdtService.mutate`, which does not pass that door.
- **A message's document id is derived** (`sha256("chat-message:" + chatId + ":" + nodeId)`). The
  projection used to claim a message with `update … where container_id is null` — a thing a row can do
  and a last-write-wins map key cannot, so two servers would both win in turn and leave an orphan
  page. Both compute the same id now, both insert, and the primary key refuses the second.
- **Two behaviour changes, stated rather than discovered later.** "Recent chats" orders by the
  container's `updated_at`, so a rename moves a conversation up the list; and a chat's text projection
  is keyed on the CRDT log position instead of a 60-second TTL, which is a correctness gain — the
  position makes `documentThrough` wait for this instance to have caught up.

**And the rule the whole thing turned on, now in `CLAUDE.md` §3: a growing value must never be the
unit of a repeated write.** A `LoroMap` key is a last-write-wins register whose op carries the whole
value, the log is append-only, and snapshots keep full history — so a value written once per round
costs `Σ k·S`. Measured: a 24-round rail of 2 KB steps is 602 KB as one array against 51 KB id-keyed.
The repository had found this four times before and named it none of them — twice from merge semantics
(`workflow-document.ts`, `table/model.ts`) and twice from frame rate (excalidraw's throttle, the
workflow canvas's `@node-drag-stop`).

- **Excalidraw was the one place still paying it.** A freedraw stroke grows _during_ the burst of
  writes, which is the one thing the 200 ms throttle cannot fix: a 20-second stroke cost 1198 KB of
  updates and 139 KB of permanent snapshot, against 33 KB and 46 KB. Splitting `points` out is wrong
  there — an element is one plain value precisely so `reconcileElements` picks one _whole_ element by
  `version` — so the element under the pointer (`appState.newElement`) is left out of the throttled
  writes and written whole on pointer-up, which is what `binding.ts` already said it was waiting for.
- **The regression test asserts the shape of the curve, not a byte count**, and was verified by putting
  the bug back: the array layout measures 3.83 where the assertion is < 2.6.

**And the thing that looked owed turned out to be declined — ADR 0111.** `crdt/service.ts` writes
**full-history** snapshots while §3.2 promises "shallow snapshots keep history bounded"; nothing in
the tree has ever called one. I recorded that as owed work worth more than either change above. Asked
whether it is even possible given unbounded offline support and no per-replica bookkeeping, and it is
not:

- A shallow snapshot deletes the **common ancestor** an offline peer merges against. Measured against
  a replica that forked, went offline and came back after a compaction: with local edits its push
  throws `dependencies of the import are missing`, and in both cases its pull comes back **silently
  stale** — a plausible small diff, imported without complaint, leaving it sixty versions behind. The
  desktop is a real Loro peer with durable offline edits (ADR 0042), so this is not theoretical.
- And it would have bought a **flat factor of two**. Additive growth is already linear: adding N × 2 KB
  measures 2.01× at every size, whether as map keys or appended text, with a per-op overhead constant
  to three digits (17.2 bytes at 1k ops, 17.8 at 8k). The second copy — the op beside the state — is
  the entire prize.

So history stays, `Note.md` §3.2's sentence is what needs correcting, and **the rule above gets heavier
rather than lighter**: with history kept, a rewrite is the only unbounded term, so "a growing value
must never be the unit of a repeated write" is what _makes_ additive growth linear rather than a way of
making it cheaper. The audit worth doing is for additions wearing a rewrite's clothes — which is what
both faults above were, and neither looked like one at the call site.

`exportFrom` keeps a latent trap and no guard, because nothing reaches it. Anyone reaching for
`shallow-snapshot` again adds the guard first; ADR 0111 says where.

**2026-09-01 (later): a place you can open, search, and reach the end of.**

Asked for three things about the same screens — "the double click to open does not work in these
special folders (it should, and have basically the same UI as the folder)", "an always on top search
bar for all these", and "nothing should just silently stop after a certain amount of messages".

- **A structural container whose plugin draws nothing now opens, and the platform lists it.** A wiki
  category, a calendar's month, a chat server's people: `openPermanently` and `openContainer` both
  refused the gesture, and the pane behind the refusal said _"its contents are in the sidebar"_ — true,
  and the shell declining what it was asked. A category holds hundreds of pages; the sidebar is a
  column four hundred pixels wide. `ContainerHost` → `components/listing/ContainerListing.vue` draws
  it now, with **the same component a directory uses** rather than one that resembles it. Not a core
  view: `core-views.ts` is keyed by type and names what the _platform_ creates, and this is the
  opposite question. A plugin that grows a view takes the pane back by existing.
- **One listing, in `@note/ui/container-list`** (ADR 0026's argument, third instance after
  `schema-form` and `time`): the shell and a plugin in a shadow root both draw it and neither can
  import the other. `ContainerList` is the screen; `usePagedChildren` is the paging, with the _fetch_
  left to the caller because the two reach the platform through different doors. A link is drawn as
  what it points at — title, icon, type, plus the chain badge the sidebar uses — and keeps its own id.
- **The search box goes to the server** (`?query=` on `containerChildren`). It has to: a listing is
  paged, so filtering the rows in hand searches however far somebody scrolled and presents that as the
  answer. Two things this turned up.
  - **It must match the title on the screen, not the one in the column.** A `link` holds no title of
    its own and shows its target's, and a wiki category is a folder of nothing but links — so a filter
    on `container.title` returns nothing for every row being displayed, while looking correct
    everywhere else.
  - **Reaching through a link in SQL reaches past the ACL**, so it is undone after the guard has
    answered: a link that matched only through a target its reader cannot follow is dropped. A filter
    that can be typed at repeatedly is otherwise an oracle — "acquisition", "acquisitions", and a row
    that appears and disappears has spelled out a word from a title nobody granted you. Both halves
    have a test and both were checked by putting the bug back.
- **Nothing stops at a round number any more.** `everyChild` in `@note/plugin-api` is the paging loop,
  once. A shelf stopped at 500 sources, an account at 200 folders, a conversation at 200 messages,
  four wiki `toText` projections at 500 titles — every one a plausible number that nothing on screen
  mentioned. Four of them were `toText`, where the damage is quietest: the agent reads a wiki that
  ends mid-alphabet and cannot tell.
  - **The mail folder was also the wrong 200.** Rows are ordered in the view, newest first, while the
    platform pages by sort key — so the cut was 200 arbitrary conversations with a plausible order
    imposed afterwards, and the filter above the list answered "No thread matches" for mail that was
    in the folder. It takes every page now, drawing the first immediately and sorting per page, and
    says "Still loading this folder…" at the bottom while it does.
- **The Tailwind `@source` globs were wrong, and had been for a long time.** Both builds scanned
  `components/ui` while the comment beside one said "everything the package ships". `schema-form`,
  `snippet` and `time` survived on coincidence — every utility they used was also used somewhere the
  shell compiles for itself. `max-w-4xl` in the new listing was the first that was not: the class
  landed on the element, `max-width` computed to `none`, and a listing meant to be capped at a
  readable column ran the full width of a 1500px pane. **Nothing fails when this is wrong**, which is
  the part to remember.
- Verified in a browser against the running instance, not only by tests: the wiki category opens with
  four rows drawn as their target pages, the search narrows it to one, the directory pane draws its
  first row in ~135ms, and mail's search box holds at y=56 with the list scrolled to the bottom.

- **Double-click in the tree no longer depends on being fast.** Reported as "very fragile — it only
  works if the thing did not decide to expand", and it was two faults, both of them the first click
  changing the page under a gesture that is not finished.
  - `click` fires twice in a double-click and `dblclick` once, so a folder ran **expand, collapse,
    open**: the tab appeared and the folder was shut again, having visibly opened on the way. Measured
    at every gap from 0 to 350ms — it collapsed every time. The second click is now recognised from
    `event.detail` and the single-click action skipped for it, which also drops the dependency on
    `dblclick` being raised at all: that needs the second click to land on the same element, after the
    first has fetched a level and re-rendered a virtual list.
  - **Auto-reveal moved the row out from under the pointer.** Opening a row sets off a reveal of that
    row, and `scrollIntoView({block:"nearest"})` moves one that is _clipped_ by the viewport edge —
    exactly the row somebody reaches for near the bottom of the tree. Reproduced at 22px: at 0ms the
    gesture landed; at 120ms and 250ms the pointer was over a **different row**, the tab stayed a
    preview, and a second preview opened on a neighbour nobody pointed at. The tree records its own
    clicks and the reveal leaves that row alone for 800ms.
  - The regression test spaces its clicks 220ms apart deliberately: Playwright's `dblclick` sends both
    within a few milliseconds, which is faster than the work the first one starts, so it never meets
    the state a person meets. `clickCount` on each press is what makes Chromium raise the gesture.
- **`scripts/builds.mjs` stopped rebuilding at 20:51** and did not recover — the supervisor process is
  alive and touching a source file produces no build. Everything since was built by hand
  (`npm run -w @note/client build`, and per plugin). Worth a `npm run dev` restart. It also cost one
  false verification: the literature shelf's pinned search box "held at y=56 while scrolled", which
  proved nothing, because that shelf has eight rows and never scrolls.

- **The flaky e2e tests, investigated rather than re-run.** Three had causes worth writing down, and
  one of them was a product bug rather than a test one.
  - **`holds the reader's place while scrolling up past a card` was not flaky — five failures in six.**
    A card is only written into `drawnSizes` once it has held still for `SETTLED` (300ms), so a card
    scrolled out of view before then left _nothing_, and nothing means `estimatedHeight: -1`, which
    CodeMirror reads as one line. A 414px card became 23px on leaving the viewport, and scrolling back
    up threw the reader twenty-three lines down. A provisional height is now written on every
    measurement, upwards only. **Five in six, to three in ten.** The residual is a card scrolled away
    before _any_ non-zero measurement lands — it fails at full size, never smaller, so it is binary:
    the height is recorded or it is not.
  - **The passkey fixture was a ratchet.** A constant name on an account every run shares, removed only
    on the success path: one failure left a credential, the next run matched two, strict mode refused
    to guess, and that failure left another. Found at nineteen. Stamped, and the list is emptied at the
    _start_, which is the only placement a failure cannot skip.
  - **`documents.spec.ts` used `revealRow` nowhere**, so its later tests reached for rows the virtual
    tree had not drawn. That is the whole of why the collaborative-cursor and slash-menu tests failed
    at 128 of 139 in a full run and passed alone.
  - **`drops into an open, empty level` is still unexplained** and still fails about one run in three.
    It is not fixture accumulation: revealing the rows before measuring changed nothing, and adding
    reveals _inside_ `expand` made it worse — revealing scrolls, and scrolling between an expand and a
    measurement moves every row the measurement is about, which broke the drag test beside it three
    runs out of three. Both attempts were reverted.
- **Three wrong turns on the anchoring bug, all measured and all reverted**, recorded because each one
  looked right: the browser's own scroll anchoring double-correcting (`overflow-anchor` appears nowhere
  in the repo — but disabling it made the test _worse_, 3/5 against 5/5); anchoring on a `cm-gap`
  giving a stale landmark (4/8 against 2/8); and an earlier "the CSS fixed it" reading that was
  confounded by a 300ms wait added in the same edit, on a scroller inside a shadow root that a
  document-level `<style>` could never have reached. Instrumentation is part of the hazard here: a
  `getBoundingClientRect` per frame in the probe slowed the loop enough to hide the race entirely.

**2026-09-01: a tree that does not pay for what it is not showing.**

Asked for a folder of ten thousand entries "to test that the UI scales well to this with virtual
lists etc." — and the seeding itself was the first finding, so this ended up being two pieces of work.
`Scale Test` in the development instance holds **8232** empty documents; the user stopped the run
early, and it is a fixture, not data. Delete that one directory to undo all of it.

- **Creating a container was O(the whole workspace), and none of it was the CRDT.** Seeding slowed
  from 6.9/s to 3.4/s as the folder filled. Loro was never the cost: `place()` and
  `export({mode:"update"})` are flat at ~0.1ms with eight thousand siblings. It was the wrapper —
  `ContainerTree.placementOf` walked every node in the document, calling `fractionalIndex()` on each,
  to answer a question about **one** node, and `TreeService` built the whole containerId-to-node index
  **twice** per create. Measured against the live 13 308-node document: **~120ms of tree work per
  create, now ~0.01ms**. End to end on the running instance, **146ms → 17ms**, and a create into the
  8232-sibling folder now costs the same as one into an empty folder — the cost no longer tracks
  sibling count or document size.
  - `placementOf` goes through the id map it already has (`packages/container-model`).
  - The eager `ensureDocument` is gone from `place`/`relocate`/the ACL heal: it built a full index to
    ask "is the root node there", and `placing()` already catches a missing parent, rebuilds and
    retries — its own comment says that is what it is for.
  - `CrdtService.view` keeps one `ContainerTree` beside the cached `LoroDoc`. **The invalidation is
    the design**: held across the server's own mutations, dropped by every import path, because a
    stale index would place a container under a node that is gone and say nothing. There is a test for
    that contract, and it was checked by putting the bug back and watching it fail.
  - **No migration, no schema change, no format change** — `packages/server/drizzle` is untouched, and
    an already-installed desktop build works against the updated server unchanged. The desktop store
    calls `placementOf` too, so it gets the faster lookup for free; it still builds an index per
    gesture (~25ms at this size), which is the same curve and worth the same treatment eventually.
- **Still open, and deliberately not touched:** the fractional-index sort key grows about one
  character per 63 appends and is **128 characters at 8000 siblings**, unbounded. It is on every
  Postgres row, in the `(sortKey, id)` index paging walks, and in every children payload. Changing it
  means changing `enableFractionalIndex(2)`, which affects convergence and every key already written —
  a decision, not a patch.
- **The sidebar is a virtual list.** It used to render one component per visible row, recursively:
  8249 instances of a thousand-line component with a context menu, drag handlers and a tooltip each.
  Opening the folder took **6.3s to the first row and 8.6s to settle**. Now `components/sidebar/flatten.ts`
  walks what is open and yields one entry per line, and `ContainerTree` renders only the window that
  fits. **826ms to the first row, 2.9s to settle, 36 rows in the DOM**, and scrolling went from a
  median 23ms frame (p95 32, worst 58) to a flat **17ms** — 60fps throughout.
  - Indentation was structural — a nested box per level with a rule down its left edge — and is now
    drawn: `INDENT` per level as a margin, and a hairline where each border used to be. Verified by
    measuring: rows land at exactly the same x (62, 83, …), the same 32px tall, 34px apart.
  - Depth is no longer in the DOM, so the rows publish it: `aria-level` with `aria-posinset` and
    `aria-setsize`, which is the ARIA arrangement for a tree that is not physically nested.
  - **A level arrives as it is read.** Opening one used to fetch every page of it before drawing any:
    at 500 per request (up from 200) that was still 17 round trips and about three seconds of nothing.
    `loadChildren` now takes **one** page and remembers the cursor; `flattenTree` draws a line at the
    end of a partly-loaded level, and the tree asks for the next page when that line comes within
    twenty rows of its window. **Opening the folder: 1 request, first row at 98ms** (from 830ms, and
    6.3s before any of this); scrolling to the bottom pulls the remaining 16 pages in and ends on the
    real last row. Pages **append** — `adoptChildren` prunes whatever it is not given, which for page
    two is every row above it — and a refresh re-takes the pages the level already had rather than
    dropping back to one, which would shorten the list under someone who had scrolled into it.
  - Two e2e tests asserted the nested DOM and were rewritten to assert what the flat tree publishes.
    One of them caught a real bug first: `overOwnChildSpace` still asked about `container-children`,
    the box that no longer exists, so **an emptied level had silently stopped taking drops**.

- **The directory view pages and windows too**, on the same reasoning: opening `Scale Test` in a tab
  was 1292ms and 43 requests, with 8232 `<li>` in the document, and is now **110ms and 2 requests with
  38 rows**. An embed is exempt from both halves — it has no viewport, so there is no window to compute
  and nothing that scrolling could ask for; it draws the first page at once and takes the rest in the
  background, which keeps the promise that an embedded directory shows all of itself.
- **Surveyed the rest, and two are capped rather than windowed.** `MailList` stops at 200 messages and
  `LibraryView` at 500, in both cases silently: no line at the end, no request for more, the listing
  simply ends. Neither is a scale fixture's problem today and neither was asked for, but a mailbox
  reaching 201 is ordinary. RocketChat pages its history already.
- **The window drag strip takes a drop.** In the desktop app the region beside the tabs is
  `-webkit-app-region: drag`, which swallows every event inside it, so dragging a container there did
  nothing. It now gives the region up for as long as something is being carried and takes the drop as
  "open in this pane". The desktop e2e asserts the property flips `drag` → `no-drag` → `drag`, checked
  by putting the bug back.
- **The e2e suite needed the same lesson the code did.** Ten shell tests, and the two spec files that
  open a fixture root, were reaching for rows that a virtual list does not put in the document until
  they are scrolled to; helpers reveal a row before touching it. One of those failures was not the
  suite's fault: `overEmptySpace` named the deleted `container-children` box, so the _tree_ claimed the
  line an empty level draws, both handlers ran, and a container dropped into an empty folder sometimes
  moved to the top level instead. Full run ends at 4 failures, which is the set this branch started
  from — three of them identical, the fourth (`shows two people editing one document, with cursors`)
  passes 3/3 alone and fails only under a loaded parallel run.

**2026-08-31: a copy asks which build, not which file.**

Asked for: "a bit stricter versioning — basically that it does not need to check anything, but that
this check is only required on new versions, and the regular check only checks if there is a new
version." Two caches had the same hole from opposite directions; ADR 0106 is the shape of the answer.

- **The shell names itself.** `native-contract.json` — the file the desktop app reads before anything
  else — carries `build`, a digest over every file in `dist`, path and contents. Not the version in
  `package.json` (identical between two development builds of two different trees) and not a digest
  of `index.html` (which would miss `public/`, where `theme.js` is loaded by an unhashed name).
  Deterministic: verified by rebuilding the same sources for the same stamp, touching `theme.js` for
  a different one, and reverting for the first one again.
- **A matching stamp means the whole cache is that build's.** Measured against the real preview server
  with the app's own compiled code: **first launch 5 requests, second launch 1** — and before this,
  one request per unhashed file on every request, for ever. A stamp that moved drops what a build can
  change silently and keeps `/assets/`, whose names are their identity. A server that names no build
  gets the old conversation, which is what a development server and any older deployment will get.
- **The plugins are re-checked only when the registry moves.** The platform has always announced
  `registryVersion` on the socket and the browser's service worker has always used it; the desktop
  app ignored it and swept 1167 files every five minutes to find them all present. The gateway now
  keeps that number across launches, and a pass whose watermark matches does nothing at all.
- **It also stops telling every window the registry is at `0`** before the real number arrives from
  upstream — which the service worker reads as a change, and answers by dropping its whole plugin
  asset cache. Twice per launch, for nothing.
- **`clear()` empties `meta` too.** Both watermarks describe the contents; a copy that was thrown away
  must not leave a note behind saying the work is done. That was already wrong for the walk's own
  watermark before this.

0.1.9 built and published for `win-x64`.

**2026-08-31: 0.1.8, and a panel that says when the app is too old to answer.**

Reported as "I waited forever and nothing appeared" — the plugin line was simply not drawn. Two
separate things, and only one of them was a bug in the app.

- **The panel treated "this app did not say" as "nothing to report" and drew nothing.** That is the
  worst possible rendering of ADR 0039's standing condition: the shell comes from the server and the
  main process does not, so an app that predates a field is the _normal_ case, and what it looked
  like from outside was a feature that had been announced and was not there. Absent now reads
  `not in this app` with the sentence that has something to do about it; a pass that has not run yet
  says `checking…` and the panel polls until it has.
- **The app was 0.1.7**, which has never heard of copying plugin code — the report was correct about
  its own installation. Diagnosed by finding no Note user-data directory anywhere on this machine:
  the app runs on the reporter's, reaching this box's ports through a forward.
- **0.1.8 is built and published** for `win-x64` (`Note Setup 0.1.8.exe`, 107.4 MB), with the shell
  fixes and the plugin copy in it. Verified after publishing: the feed's sha512 matches the bytes on
  disk, and the whole 112,622,785-byte artefact downloads through **4242** — the address the app
  actually talks to, which is a `vite preview` in front of the API today, not the dev server.

Before the release, the copy itself was proved against the running instance with the app's own
compiled main-process code: 1167 files, 35.5 MB, 2.3 seconds, and then, with the server pointed at a
dead address, `dev.note.document`'s `python-B_1Jd8HM.js` — a CodeMirror language mode nobody has ever
loaded — answered 200 with `x-note-offline: 1`.

**2026-08-31: the plugins' own code is copied before anything needs it.**

Asked: "this needs to store all the js for all the plugins, right? and it does need to do so in
advance, e.g. if some plugin dynamically loads some stuff — is this already correctly implemented?"

It was not. The walk fetched `/api/plugins` and nothing under `/api/plugins/:id/assets/`, so a
plugin's code was in the copy only as far as the browser had happened to load it — and a bundle
loads in pieces. The document plugin alone code-splits into 121 chunks, one per CodeMirror language
mode; a code block in Rust, offline, on a machine that had never opened one, was a rejected
`import()` and a container that would not draw. ADR 0105 records the shape of the fix.

- **The bundler declares what it emitted.** `scripts/vite-note-plugin.mjs` already writes
  `plugin.json` from `generateBundle`, where every chunk and asset is in front of it; it now writes
  `frontend.files` too — everything under `assets/`, source maps excluded. Nothing to maintain by
  hand, and all fourteen first-party plugins got it from one rebuild: 1167 files, about 37 MB.
  `frontend.assets` stays a prefix — a proxy needs to know what _may_ be served and cannot enumerate
  it; a copy needs the list and cannot use a prefix.
- **`PluginAssets` fetches all of it**, through the ordinary proxy door so the paths are the ones the
  browser will ask for (`/api/plugins/:id/assets/assets/…` — the doubling is real, and matches
  `registry.ts`'s own `assetUrl`). On every setting but "nothing", not only "Everything": the walk
  copies content, this copies the machinery that draws it, and a document copied without the document
  plugin cannot be opened. Its own five-minute timer; a pass over a bundle that is here is one
  indexed lookup per file, which is why `LocalStore.has` exists — `get` would decrypt 37 MB to learn
  there was nothing to do, and restamp the eviction order of every row while it was at it.
- **The size limit does not evict a plugin's code.** Everything else in the store is one thing a
  person can be without; this is what draws all of them. Skipped in the eviction sort, taken when the
  copy is switched off.
- **The panel says whether it is done**, which is what was asked for: `Plugin code — all 1167 files`
  and "Every plugin's code is on this machine, so what has been copied can be opened with no server."
  A bar while it fetches, and a plugin that declares no files is named rather than rounded away.
  Absent from an older app means "cannot say" and draws nothing (ADR 0039's rule again).

Verified: the panel in a real browser in all four states — copying, complete, complete-with-caveats,
and against an app that predates the field — with the bridge stubbed; the declared paths fetched
against the running server (200, right content types); and a desktop unit suite that drives the real
`LocalOrigin` and store, including the assertion that matters — a chunk **nobody triggered** answers
200 with the server gone.

**2026-08-31: the desktop app stops caching a development server, and stays signed in.**

Reported: opening the app with the server down showed a sign-in screen "even though I signed in
yesterday, which does not make any sense"; starting the server then gave a blank window and a console
full of 404s for `/node_modules/.vite/deps/vue.js?v=036c2404` and a Vite HMR socket to 4242.

- **A development shell is used live and never written down** (`shell-source.ts`). The app had cached
  Vite's `index.html`, `/@vite/client` and the whole `/src/*` module graph, so the second launch
  served yesterday's `main.ts` — which imports a dependency URL whose hash Vite had since moved on
  from — and a launch with no server served a page whose module graph _is_ the server. A cache that
  an older build already filled that way is recognised on the way out and dropped, so the app is
  fixed by being opened. With no server it now falls back to the installer's build, which works.
- **Everything that is not content-hashed is network-first.** The file's own comment said so; the
  code was cache-first for every path, which freezes a mutable name at whatever it said the first
  time it was ever fetched. `/assets/` stays cache-first for ever, because Vite hashes those names.
- **A contract that is not JSON is not a refusal.** Every single-page deployment answers an unknown
  path with `index.html` (`try_files $uri $uri/ /index.html`; Vite does the same), so
  `/native-contract.json` came back as HTML and threw out of `JSON.parse` — abandoning the refresh
  before `index.html` was ever fetched. And a `text/html` answer is no longer cached under the name
  of a file the server does not have.
- **The session survives the server being gone for a fortnight** (`origin.ts`, ADR 0045's "offline
  session grace period", which `lastOnline` was being written for and nothing read). `POST
/api/auth/refresh` with no network is answered by this process out of the refresh token in the
  keyring and the user it remembers from the last answer that carried one — sealed in `session.json`
  beside the token, because `/api/auth/*` is the one thing the local copy must not keep. The access
  token is a `note-offline.` placeholder: nothing offline reads a bearer, and the updater, the
  socket and the restore all treat one as not being signed in, so it is never spoken upstream.
- Refusals are separate and honest: no token, no remembered user, or a session last proven more than
  14 days ago (inside the server's own 30-day `REFRESH_TOKEN_TTL`) each answer 401. A machine with no
  OS keyring keeps no token and no user, so it signs in again every launch, as it always has — the
  log line is "no OS keyring".

Verified against the real app on the dev stack: a profile poisoned by the old build is purged on the
next launch and loads live; nothing is written to `shell-cache` while pointed at Vite; with the server
taken away the window is the bundled shell rather than a blank page. The desktop e2e suite is green,
and each new unit test was checked against the old code first.

**2026-08-30: the chat has two side panels, and can make a room.**

Reported: "there should be a button to open a side panel for all threads/discussions (only in the
applicable ones); the concrete one should then be a subpage with a back button in the top left, like
the rooms this should also be searchable; for the applicable ones, a button for a new discussion; I
guess I also need functionality for a new channel." Then, on seeing it: "threads and discussions
should be completely separate", "the tooltips should not explain what a discussion is", and "the new
discussion button in that sidepanel should be an icon button right of the search field".

- **Two panels, not one with two headings.** `panel` in `Conversation.vue` is `"threads" |
"discussions" | undefined`, keyed by room in view state beside `threadOf`. Two buttons in the room's
  strip, each with its own badge; pressing the open one closes it and pressing the other swaps, since
  there is one column and two half-width panels are two unreadable ones. `ThreadList.vue` and
  `DiscussionList.vue` are separate components with a search box each — a term typed into one means
  nothing to the other.
- **A thread is the threads panel's second page.** Reached from a row or straight from a message's
  reply count, and left by an arrow in the top-left corner, which goes back to the list and leaves the
  panel standing; the cross closes both. That is why `panel` and `threadOf` are two pieces of state.
- **Three things fixed on sight.** The dialogs' fields sat flush against the `ScrollArea`'s left
  edge, so each lost 3px of its outset focus ring and read as the _input_ being cropped —
  `pl-[3px]` on the column of fields, measured at `left: -3` afterwards
  (`docs/` has this pattern before, in the PDF viewer's toolbar). The strips' icon buttons are one
  group with no gap, so the header's `gap-2` separates the search field from the controls rather than
  the controls from each other. And the count badges on the two panel buttons are gone.
- **In a discussion, the mark in front of the name is the way up.** It said ↳ — "this hangs off
  something" — and left the reader to find the something in the rail; it is a button now, and it goes
  to the room it hangs off. Only when that room is actually mirrored: `parentRoom` matches
  `config.parentRoomId` (RocketChat's `prid`) against the rooms under the server, and an unlisted or
  left parent keeps the old mark rather than becoming a button that goes nowhere. `loadServerParts`
  reads all three sections only in that case — an ordinary room still costs one listing.
- **One way to make a discussion, not three.** The `+` beside the discussions list's search box, and
  the right-click menu on a message for the case where it is _this_ message the tangent is about.
  There was a third in the room's strip for an afternoon; two buttons three centimetres apart doing
  the same thing is what the reporter called it.
- **The lists come from the mirror, not from RocketChat.** A thread is a message with `replyCount > 0`
  and its replies arrive with the room's history, so the list covers what has been fetched and says so
  when the room has not been read to its start. Discussions are the sibling rooms whose
  `config.parentRoomId` is this room's `channelId`, read off the server's Discussions section.
  `src/lib/threads.ts` holds all of it as pure functions, tested in `test/threads.test.ts`.
- **`createChannel` and `createDiscussion`** are new RPC actions on the service (`channels.create` /
  `groups.create` + `channels.setTopic`, and `rooms.createDiscussion` with `prid`, `t_name`, `pmid`,
  `reply`, `users`). Neither is a tool or a capability: §8's rule is kept by absence, and
  `docs/agent/operations.md` lists both as 🔴 push, unreachable. A channel is made on the **server**
  container and a discussion on the **channel**, which is what each permission check is about; both
  answer with the container the mirror pass made, so the rail selects the new room instead of waiting.
- **`roomName` in `src/lib/rooms.ts`** applies RocketChat's `[0-9a-zA-Z-_.]+` rule while you type and
  shows the result, rather than renaming somebody's channel silently on submit. A discussion's name is
  a display name and is left alone.
- **The "check now" tooltip was wrong** and the user caught it: since ADR 0069 a connected server is
  _told_, so "the server checks on its own every half minute" described the fallback poll. Both tips
  are "Check now" and the `refresh` action's manifest description says messages arrive on their own.
- `chat-icon-button` is gone. It was a layout hook for one `ml-auto` variant, which the strip's new
  button group replaced; nothing anywhere had a rule for it.

Verified in a real browser against the dev stack: both panels, the search in each, the subpage and its
back arrow, the swap and close behaviour, the empty states, and a channel _and_ a discussion created
through their dialogs — the rail selected each new room and the discussion appeared in its parent's
panel. The four probe rooms were deleted upstream and locally afterwards. Gates: typecheck, lint,
format and the plugin/protocol/client unit groups green (1029 + 334 + 14). **e2e was not run** — the
user's `npm run dev` stack was up on 8080/4242 and the suite deletes its fixtures.

---

**2026-08-29: a notification looks like what it is about.**

ADR 0099. Reported: "there is this weird `Note itself · workflow.notify` below basically every one,
which is completely useless, as all notifications except a few exceptions are from workflows now."

That line is the mute key of §9. It was put on the row when a notification could plausibly come from
several places; ADR 0053 then left exactly one emitter, and the runner emits through a _user_ actor —
whose source is always `shell` — so every row said the same fourteen characters under the title
somebody had actually written.

- **It is gone**, and the timestamp is at the top right where it costs no line of its own. The mute
  key still lives in the settings dialog, which is where anybody acts on it. `notifications/source.ts`
  went with it; `sourceName` had no other caller.
- **A row carries an icon and a colour the emitter chose.** A lucide name and one of the eight
  `labelColors`, two nullable columns on `notification`, folded into `0000_init.sql` as usual (live
  database migrated first, ledger rewritten to one row, `information_schema` diffed against a fresh
  database from the baseline: 301 columns, 86 indexes, 80 constraints, identical).
- **They are input ports on the notify node**, not plain configuration — which is the point: how much
  something matters is what the step above just worked out, so a branch can wire `"red"` into one
  notify node and `"green"` into another. They are answerable in the properties panel too, as a glyph
  button and eight swatches. A colour outside the palette is dropped rather than failed on.
- **The default is the shell's and comes from `kind`** (`notifications/appearance.ts`): `workflow.*`
  gets the `workflow` glyph, anything else gets `bell`, and a name lucide does not know falls back the
  same way. `knownIcon` is new in `sidebar/icons.ts` because `resolveIcon`'s "no" is the `file` glyph,
  which cannot be told apart from somebody deliberately asking for `file`.
- **Unread is the left edge of the row now**, in the brand colour, rather than a dot. The dot and the
  glyph were two marks competing to be looked at first and only one of them says what the row is.
- **`UiApi.pickIcon` is new**: the shell's icon grid as a promise, hosted once in `App.vue`. It
  resolves to a name, `null` for "no icon", `undefined` for a cancel — a caller that cannot tell the
  last two apart wipes an icon every time somebody presses Escape. It is what the workflow panel uses.

Verified in a real browser against the dev stack, both themes: five fixtures covering a chosen glyph,
the kind default, an unknown name and a system notice; then panel → CRDT → runner → row end to end,
with `triangle-alert`/`amber` picked in the properties panel arriving on the row as
`lucide-triangle-alert` in `oklch(0.62 0.145 75)`. Unit and e2e coverage added in
`client/test/notification-appearance.test.ts`, `server/test/workflows.integration.test.ts` (both new
server tests confirmed to fail with the change reverted), `e2e/shell.spec.ts` and `e2e/workflows.spec.ts`.

`npm run check` in pieces, because the dev stack was up: build, lint, format, all unit groups green;
the full e2e suite is 123 passed / 1 failed, and the one failure is `containers.spec.ts` → "walks by
typing a path", the known whole-run flake, which passes alone.

---

**2026-08-29: a drop lands where it was pointed, and says so first.**

ADR 0098. Reported: "when dropping of a container on the agent chatbox, it has the annoying bug that
the cursor is shown when I enter the text field, but no longer when I move in there — documents had
this in the past, too."

CodeMirror's `dropCursor` asks `posAtCoords(coords, true)`, the **precise** form, which answers `null`
for a point on a line with no characters under it. A line with no characters on it is an empty
composer — which is exactly what somebody dragging a container in to ask about it is looking at.
Measured across the box on 2026-08-29: precise `null` at every x, imprecise `0` at every one of them.
The caret appeared on the four pixels of padding above the line, because a point _above_ the text
short-circuits to position 0, and went out again the moment the pointer was properly inside the field.

- **`dropPointAt` is the one call**, and it never answers nothing. The caret and the insert are both
  made from it, so what is promised and what happens cannot disagree — two drop handlers used to fall
  back to `state.selection.main.head` when the answer was null, which is to say they put the thing
  where the cursor was rather than where it was pointed, silently.
- **The caret is ours now** (`drop-caret.ts`), replacing `dropCursor()` in `editorSetup`: same class,
  so the base theme and the rule that hides it under a block promise (ADR 0081) still apply. It can be
  placed from outside an event the editor sees, which is what the margins need — `text-drag.ts` used
  to do that by dispatching a synthetic non-bubbling `dragover`, and that trick is gone. A `dragleave`
  between two elements inside the content is no longer treated as a departure, so it stops blinking.

Measured in a browser on the second stack, dragging a document over the agent's empty composer: before,
`.cm-dropCursor` absent at all sixteen sample points across the line; after, present at every one. With
text in the box, unchanged — it follows the pointer and clamps to the end of the text. Over a document
the plain drag still draws the block rule with the caret hidden, and shift still draws the caret alone.
Dropping at 1/16 of the width into "hello there" lands the chip between "he" and "llo".

**2026-08-29: an answer is rendered while it is half-written.**

ADR 0097. Two screenshots of one answer, the second taken after a reload: the live one had a whole
workflow canvas between two sentences, the reloaded one had the chip the sentence had asked for.

`!embed[019ff…]{mode=link}` is a reference. Halfway through it is `!embed[019ff…]` — to the parser a
_complete_ embed with no options, which means the container itself, full width — and `EmbedHost`
mounted once in `onMounted` and never looked again, so the first reading was the final one. A reload
parsed the finished string and drew the chip, which is why the bug looked like a mystery rather than
like a race.

- **Rendered markdown redraws.** An embed is drawn again when its container or mode changes, into a
  fresh element (the shell attaches a shadow root to the one it is handed, and a chip mounted into
  the same element afterwards is light DOM under a root with no slot: invisible). Generation-counted,
  because drawing is asynchronous.
- **A streaming source holds back its unfinished tail.** The renderer cannot know a string is still
  growing; the chat does, and cuts a trailing embed off the answer while the turn streams. So the
  container is never mounted for the space of a frame and taken away again.
- **The mock provider streams a long word in twelve-character pieces**, and names what it creates the
  way the system prompt asks a model to. Without both, no test below the browser could produce the
  intermediate state, and the whole thing was invisible to 2200 green tests.

Verified by putting the bug back: with the two fixes stashed, a browser probe watching every frame
saw a mounted container 162px tall while the answer streamed and a 16px chip after a reload — the
report exactly. With them restored, the chip and nothing else, from the first frame through the
reload.

**2026-08-29: a turn is legible while it is happening, and a quoted workflow is a workflow.**

Five reports from the running instance, four of them about the same screen.

- **"The answers the agent does in between are all rendered at the end."** ADR 0095. A round's _text_
  arrives on the same stream as the answer and was appended to it, so a six-round turn collected its
  whole running commentary — "Found the Samples directory. Now let me look up the steps I need." — at
  the bottom of the transcript, under the rail it was narrating, in the place where the reply goes.
  There is a **`said` step** now: a round that ends in tool calls did not answer, so its text is a row
  on the rail where it was said, and `state.answer` takes only the last round's text. The client
  flushes its own buffer into the same row at the same moment it flushes the thinking one — and
  **appends** it, which also fixed a smaller bug: the flush used to _prepend_, so the second round's
  reasoning sat above the first round's search until the next stored node put it back.
- **"The first thought block only appears after it is done", "it should be named thinking while it is
  happening, and have a spinner."** Measured on the second stack against `qwen-38-27B`: the rail said
  **"Working…" for 29 seconds** and then replaced it with a finished "Thought · 39s". That is the
  model's time to its first token. The trailing row is a **thinking row** now — empty, spinning,
  saying "Thinking" — from the first second, and the reasoning fills it in. Nothing is swapped for
  anything. With no text it is not a button and has no chevron.
- **"The stop button does absolutely nothing when an approve request is there."** The client's
  `abort()` was guarded on having a _live turn_, which is exactly what a parked turn does not have —
  so nothing was sent. It is guarded on the turn now. The server half was already right: a parked
  turn is settled as `aborted` and its question withdrawn. "Answer now" is hidden while parked, where
  it could never have done anything.
- **"The embed for a workflow is completely broken — this should be a readonly version of the
  workflow itself, not the whole UI"**, then **"it does not have to be that readonly: autolayout and
  manual start would be nice, as well as dragging node positions — just no content changes."**
  ADR 0096. A quoted workflow kept the canvas, Fit, the On switch, Run, Tidy and dragging; it lost the
  Add/Step/Runs panel, wiring, container drops, Delete and undo, and the run-history poll. It also
  supplies its own height (`aspect-[16/10]`, clamped) because `h-full` in an embed card resolves
  against nothing — which is what had squeezed the canvas to a sliver beside a 320px panel.
- **"The agent button should always open a new agent chat, not just the last one where I did stuff."**
  It does. The `note.agent-chat` local-storage key that remembered the last conversation is gone; a
  draft costs nothing, and a conversation is reached by name from the sidebar or the recent list. The
  one exception is the agent already on screen and empty, which is a request to focus the composer.

**The mock provider now narrates before its search** ("Let me look for that first."), because a `said`
row was otherwise unreachable from any test that runs the real loop. `e2e/agent.spec.ts` asserts it is
a row and _not_ in the answer — **not run this session**: the user's dev stack is up and `test:e2e`
attaches to it and deletes its fixtures.

Verified in a browser on a second stack (ports 8085/4243), both providers. Against `qwen-38-27B`: the
rail says "Thinking" at **0.3s** where it used to say "Working…" for half a minute; pressing Stop on a
parked turn cleared the question and wrote "Stopped." within 300 ms, with the composer back; the
corner button then opened an empty conversation. Against the mock: the rail reads Thought → _"Let me
look for that first."_ → Searched → Thought → answer, with the narration out of the answer. The
workflow embed measured 510×319 in a page, with no side panel and no Add/Runs/Run buttons in it. Every
probe container and chat was deleted afterwards and the second stack stopped.

Both new rules were checked by **putting the bug back**: appending the round's text to the answer
again failed exactly the three tests that are about it, on both sides.

Unit suites green with `--no-file-parallelism`: **510 server** (2 skipped) and **1709 elsewhere**.
`lint:check`, `format:check` and `typecheck` clean. `npm run plugins:sync` was run — the watchers had
rebuilt the chat plugin with a new stylesheet hash and the shell was 404ing on it.

**2026-08-29: a yes to a container is a yes to what goes in it, and an answered question no
longer freezes the transcript.**

Three reports, all from using ask mode in the running instance.

- **"When I gave the agent the permission to create a certain container, I do not want to need to
  provide permission again to then add stuff to that container."** ADR 0094. The `own` set ADR 0035
  already had — "what the assistant made in this conversation" — was per **turn**, on a row that is
  deleted when the turn settles, so the folder somebody approved thirty seconds ago was not a fact
  the next message had. It is now `agent_owned_container`, a row per (chat, container), and a 🔵 call
  whose **every** container argument is in it runs without asking. `move_container` names two, so
  moving something the assistant made into a folder it did not still asks; 🟡 is waved by nothing, so
  delete still asks; and the approval says "Yes also covers what the assistant puts inside it, in
  this conversation", because a consent that widens silently is not one.
- **"After I answer, it still shows waiting for permission and does not show further steps until the
  turn finishes."** Parking throws the client's live turn away — correctly — and every handler for a
  _fragment_ starts with "if there is a live turn", so every `tool`, `thinking` and `delta` of the
  rounds after the answer was dropped on the floor. The server now emits a **`resumed`** event when
  it picks a parked turn back up, carrying the node as `running`; the client rebuilds the live turn
  from it, and rebuilds one from the stored node for any fragment that arrives without one. Answering
  also flips the row optimistically, so the gap between the click and the frame does not say "Waiting
  for you to answer" underneath the answer somebody just gave.
- **The Tidy button in the workflow editor is grey.** It was drawn in the brand blue on the argument
  that it is the one control there that decides something for you; on a bar of three, colour reads as
  "press this" and the thing to press is Run.

Verified in a browser against a second stack with the mock provider (`LLM_PROVIDER=mock`, port 8085 /
4243): 120 ms after clicking Yes the step already reads "Created “Probe …”" and the answer streams
in. The probe's containers and chats were deleted afterwards.

**The migration was folded rather than added**, at the user's request: `agent_owned_container` and
`agent_approval.grants_contents` were generated, applied to the live database, and then written by
hand into `0000_init.sql` — the hand-written head (`pg_trgm`) and tail (`COLLATE "C"`) untouched,
because the file was edited rather than regenerated. `drizzle-kit generate` now reports no schema
changes. Proved the way every collapse before it: the baseline applied to an empty database and
compared with the live one through `information_schema` and `pg_*` — **514 rows identical**, the only
difference being `pg_enum.enumsortorder` (`chat_node_status.awaiting` is 0.5 in the live database
because it was added with `BEFORE`, and 2 in a fresh one; same labels, same order). The dev ledger
was rewritten to the one row it should have had since 2026-08-28:

```sql
DELETE FROM drizzle.__drizzle_migrations;
INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
VALUES ('2248c2bd288260fcaabd69f415a5b58bc9367787366c02c4469c17b8652a68d2', 1787649527962);
```

`npm run db:migrate` is a no-op against it now.

Unit suites green, run with `--no-file-parallelism` (508 + 1240; the whole-repo parallel run exhausts
Postgres connections and reports 33 unrelated `53300` failures). No e2e run: the user's dev stack is
up and `test:e2e` attaches to it and deletes its fixtures. `npm run plugins:sync` **was** run — the
watchers had rebuilt every plugin with new content hashes, so the published manifests were pointing at
files that no longer existed and the shell was 404ing on nine plugins.

**2026-08-29: the e2e suite was not what was running out of memory.**

Reported: "OOM crash again in the e2e tests, this happens all the time." It was not the tests.

`ps` found **39 `vite build --watch` processes holding 22 GB**, ten of them abandoned, with the swap
full and about 4 GB left on a 34 GB machine. A plugin's build watcher holds roughly a gigabyte; a
running dev stack legitimately has fourteen. The rest had accumulated over the session.

**Where they came from.** `scripts/plugin-dev.mjs` restarts a plugin's build when its manifest
changes, and did it by sending SIGTERM to the `npx` it had spawned — which killed the wrapper and left
the `vite` underneath it reparented to init. **Every manifest edit leaked a gigabyte.** This session
edited four manifests, several times each.

**And they were not idle.** An orphan goes on watching and goes on writing `dist/`, including the
`plugin.json` it read at startup — which is the "a plugin does not declare its own type" failure that
has been chased three times and never explained. `plugin-dev.mjs` exists to prevent exactly that, and
its own restart was causing it.

Three changes:

- **`plugin-dev.mjs` spawns vite directly** from `node_modules/.bin`, in its own process group, and
  signals the **group** — SIGTERM, then SIGKILL two seconds later. So the thing it holds a handle to
  is the thing doing the work, and whatever that spawns for itself goes with it.
- **`dev.mjs` does the same for every child**, and reaps strays before it starts fourteen more. Its
  shutdown used to SIGTERM the npm wrappers and wait 500 ms, which left every plugin's watcher running
  until the machine was rebooted — so Ctrl-C on the dev stack leaked fourteen at a time.
- **`scripts/strays.mjs`, `npm run dev:doctor`** lists them and `-- --kill` ends them. A stray is
  defined as a build watcher of this checkout that **no live supervisor owns**, computed from the
  process tree — not "its parent is init", which is wrong here because the dev stack is deliberately
  started detached. The first version matched a regex against the whole command line and listed the
  shell that was running it; it matches argv tokens now.

**Reaped 10 processes, ~10 GB**: available went from 4.2 GB to 14.4 GB.

****The suite afterwards: 122 passed, 9 skipped, 2 failed, all 133 accounted for**, with 13.6 GB free at
the end and no strays. The two — `passkeys.spec.ts:97` and `workflows.spec.ts:94`, each the first test
in its file — pass on a re-run (8/8), so they are flakes on a loaded machine rather than regressions.

Playwright's worker count is now capped by free memory** (`freemem() / 1.5 GB`, floor 2, ceiling 8).
That is a seatbelt rather than the fix, and it is there because of how this failure presents: a run
killed partway through reports **"N did not run" with exit code 0**, which reads exactly like a suite
that passed. Two runs today reported 86 and 27 passed out of 133, both exit 0, and the second was also
disturbed by editing a watched source file mid-run — which restarts the server under the tests.

**2026-08-29: a plugin can teach the assistant how.**

Reported: the agent "had considerable issues with e.g. creating a workflow, as it first needed to look
at examples to understand how stuff works". A proposal
([`docs/proposals/a-skill-is-how-and-the-plugin-writes-it.md`](proposals/a-skill-is-how-and-the-plugin-writes-it.md))
and then [ADR 0093](adr/0093-a-skill-is-how-and-whoever-owns-the-thing-writes-it.md).

- **The system prompt already had skills — two of them, hard-coded.** `instructions` in `prompt.ts`
  was 4,236 characters and eight lines of it were a workflow recipe, with `Remembering:` beneath it
  doing the same for `remember`. Both were sent to every conversation in the product, and no plugin
  could add a third. They are skills now, and `instructions` is 3,067 characters.
- **A skill is `skills[]` on a plugin manifest**, beside `triggers`: an id, a name, a one-line
  description saying _when_ to use it, and a markdown body capped at 8 KB. The platform declares its
  own in `agent/skills/platform.ts`, through the same registry, so it is not a special case.
- **Two levels.** `skillsBlock` puts one line per skill in the system message — a skill nobody knows
  exists is never read, which is the trade `rootsBlock` already makes — and `read_skill` hands over
  the body as an ordinary `read`. Measured on the running instance with seven skills: the index is
  1,306 characters (~327 tokens) against the ~293 tokens that left `instructions`, so a conversation
  pays about **34 tokens more** and has ~15 KB of instructions one call away.
- **It teaches and does not permit.** Nothing in a body reaches the gate. Bodies are fenced and
  attributed when handed over, and `manifests.test.ts` fails a body that restates a class — that is a
  fact with one home, and the second copy is the one that goes stale.
- **`Operation.platformOnly`**, read by `scope.ts` and nothing else. A confined `agent` step drops any
  operation with no container argument, because there is nothing to check — right for `remember`,
  wrong for `read_skill` and `list_workflow_steps`, which answer about the instance rather than about
  anybody's containers. A confined step is the one with nobody watching it and the one that most needs
  to look something up.
- **The `agent` step's prompt gets the index too.** `agentSystemPrompt` had no roots block, no memory
  and no context; it is the caller with a fixed number of rounds and nobody to ask.

**Writing the rot check found two real defects, before a model ever saw any of it.** A skill fails
silently — a body naming a renamed step produces a refusal about the step, hours later, never
mentioning the page that sent the model there — so `manifests.test.ts` checks that every `trigger:` a
body names is declared and that every worked example is valid JSON, and
`workflows.integration.test.ts` feeds the platform examples through `readSpec` and `build`, the same
two functions `write_workflow` calls, against a real catalogue.

1. The mail skill's worked draft was **not parseable JSON**: a template literal turned `\n` into real
   newlines inside a string.
2. The workflow example wired an operation's constant into `config`, where it is **stored and never
   read**. A port constant lives in `config.bindings`. `write_workflow`'s own description has said
   "`config` fills in … an operation's arguments" since ADR 0057 and was wrong; it and the skill now
   say `config.bindings`, and the example plans with no problems at all.

Seven skills ship: build a workflow, keep something for later (platform); write a reply, when a mail
arrives (mail); put something in the calendar; put a table on a page; read a wiki page.

**Not built:** a skill a _person_ writes. A `skill` container in their own tree has different trust,
different versioning and different failure modes, and should be argued on its own. Nor can a
deployment override a plugin's page.

**2026-08-29: approvals moved to where the decision was made, and a turn ends with its answer.**

Seven reports in one session — three on the workflow canvas, four on the chat. Two ADRs came out of
them ([0091](adr/0091-an-approval-belongs-where-the-decision-was-made.md),
[0092](adr/0092-a-turn-ends-when-the-answer-does.md)) and one bug turned out to reach eleven plugins.

- **A `confirm` step in a graph runs now** (ADR 0091). It parked and raised an approval, which for a
  workflow on a schedule meant a question nobody was awake to answer, a ten-minute lapse, and a run
  that came back refused — "tidy the drafts every Sunday" could not work. The person picked the
  operation out of the picker, wired it, and turned the workflow on; that is the approval. `never` is
  still refused. The `agent` node does **not** change: nobody wrote down in advance what it would
  call, so `scope.ts` goes on refusing `confirm` outright (ADR 0055). The one thing left that parks a
  run is the `ask` node, which is somebody having drawn "put this to me".
- **A chat's approval is a row on the turn's rail, not a modal over everything** (ADR 0091). The
  dialog covered the transcript that answers its own question, and people dismissed it to read
  what the agent had said — which the dialog takes as a no. The shell's `ApprovalDialog` now draws
  only requests with `chatId === null`, which after the change above is the `ask` node alone. The chat
  plugin owns its own list over the `agent` channel it already declares; `ShellEventMap` gained
  `shell.reconnected` so a plugin holding pushed state has the refetch hook the shell has.
- **`* { border-color: var(--border) }` never reached a shadow root.** It was in the shell's
  `index.css`, which is not the sheet adopted into plugin roots — the same story as the `cursor:
pointer` rule, one property along. Tailwind 4's default border colour is `currentColor`, so every
  bare `border`/`border-t` in eleven plugins drew a hairline in the _text_ colour. Reported as "the
  divider above the message box is far too bright"; it was never that component's. The rule is in
  `@note/ui/base.css` now.
- **`ScrollArea` under a `max-height` box, a third time** (after the palette and the notification
  tray). The chat's expanded tool output was `max-h-64` on the `ScrollArea` root, so the viewport took
  its content's height: measured, a 3591px viewport in a 3591px box that did not scroll, with a
  `list_workflow_steps` output running down over the conversation. `scroll-area-bounded` with
  `[--scroll-area-bound:16rem]` gives 256px and `scrollHeight` 3591. Putting the bug back reproduced
  it exactly.
- **A turn no longer ends with a settlement** (ADR 0092). ADR 0074's closing row restated what the
  answer had already said, in a slightly different voice, plus a "Left undone" line that reads as a
  to-do list handed back. It cost a second provider call per turn that changed anything; that call is
  gone. The `settled` step kind stays in the protocol so stored turns still parse, and
  `ChatMessage.vue` filters it out.
- **The thinking row shows no reasoning while collapsed.** It ran the last line the model had thought
  along the row, which changes on nearly every token — the calm version of the thinking was the most
  restless thing on screen. A spinner while it thinks, a brain when it has, and the text behind the
  chevron.
- **The canvas's tidy button is a sparkle**, in the brand colour, because it is the one control on
  that bar that makes a decision for you — and picking a step out of a replayed run now drops the run,
  so the panel and the canvas cannot describe two different moments at once.
- **Stale plugin manifests read as three unrelated e2e failures.** Two workflow specs and a plugin
  load failed in ways that pointed at the canvas; `npm run build:plugins` + `npm run plugins:sync`
  fixed all of them. Worth remembering that a spec failure naming a plugin you did not touch is a
  manifest before it is a bug.
- **Known failure, not from this work:** `e2e/agent.spec.ts` › "imports a markdown table in a message
  into a table container" fails against the mock stack. Confirmed pre-existing — it fails identically
  with these changes stashed and the chat plugin rebuilt from `main`.

**2026-08-29: the notification centre is a tray beside the bell, drawn with the components
everything else is.**

- **It was a `Dialog` wearing a panel's clothes.** Thirteen utility classes undid the component —
  `top-0 bottom-0 left-0 translate-x-0 translate-y-0 rounded-none border-y-0 border-l-0 p-0` — and a
  `DialogHeader` was forced from `flex-col` to `flex-row`. Three things followed that nobody chose:
  the whole shell went to 80% black behind a list of notices; the panel started at x=0, so it covered
  the rail _including the bell that opened it_ — measured, `elementFromPoint` at the bell returned the
  tray's own list, so the toggle its `aria-expanded` advertised could not be clicked and pressing
  there opened a notification; and the close control was reka's raw `DialogClose`, a bare 16×16 glyph
  at `opacity-70` with no hover surface, `absolute top-4 right-4`, 4px off the header's other buttons
  — which is why the header carried an `mr-6` to dodge it. It is a `Popover` now (`NotificationBell`),
  beside the rail, no overlay, no focus trap, and the close is a `Button variant="ghost"
size="icon-xs"` like every other close in the shell. Measured after: 24×24, a hover surface, 0.00px
  off its neighbours, and the bell on top and toggling.
- **The reason recorded for not using a popover was untrue on both counts.** The comment said
  `popover` was not installed and that only the project owner runs the shadcn CLI; it is installed and
  exported from the barrel, and CLAUDE.md §3 says to run the CLI. `badge` was added with it, and the
  three hand-rolled pills in this feature (the header count, the rail's, the row's `×N`) are one
  component now, brand-coloured wherever unread is counted.
- **A row is one button, not a button inside a button.** It was a `div` with `role="button"` and a
  `tabindex` containing the dismiss and up to four actions, each `@click.stop`-ing its way out of the
  outer handler. The title is the button now and stretches over the row with an `::after`, which is
  also where the focus ring is drawn; the actions are siblings lifted over it with `z-10`. The
  timestamp is lifted too, because its exact-moment label is a `data-tip` hover and a layer over it
  swallows every pointer. And `dev.note.document · export.ready` — the mute key — was the first thing
  read on every row; it is under the title now, with the plugin's _name_ rather than its id.
- **`ScrollArea` under a `max-height` box again** (`scroll-area-in-a-max-height-box`, the palette,
  2026-08-25). The tray is bounded by floating-ui's available height, so every height in the chain is
  `auto` and reka's `height: 100%` viewport took its content's: an 841px box holding a 2744px
  viewport, no scrolling, and — because the paging sentinel was inside the visible part of it — all 45
  notifications loaded at once, which is what the e2e caught. `scroll-area-bounded` with
  `calc(var(--reka-popover-content-available-height) - 2.5rem - 3px)` fixes it; the header is `h-10`
  so that subtraction is checkable.
- **One element cannot be both a `TooltipTrigger` and a `PopoverTrigger`.** Wrapped either way round
  the outer one wins the element reference and the inner is left holding nothing — the bell opened,
  `aria-expanded` flipped, and the tray parked at `translate(0, -200%)`, 1598px above the window. The
  bell's label is `data-tip` (ADR 0018) for that reason, and only that one.

- **A `data-tip` inside the tray drew underneath it.** The shell's own tooltip
  (`PluginTooltip`) sat at `z-50` with every popup and dialog, and it is mounted in `App.vue`
  — _inside_ `#app` — while all of those portal to the end of the body. Equal `z-index` is settled by
  document order, so it lost to all of them: hovering a notification's timestamp put the exact-moment
  label behind the tray, with only the few pixels past the tray's right edge showing. It is `z-[90]`
  now, above the whole ladder (50 popups, 60 a picker over a dialog, 80 the lightbox); a tooltip is
  `pointer-events-none` and always describes something that is already on top, so being topmost costs
  nothing. Verified by putting the bug back with an injected `z-index: 50` and screenshotting both.
- **Hovering a notification shows the rest of its body** (`hover-card`, added with the CLI). A body is
  up to two thousand characters and a row shows two lines. Un-clamping the paragraph in place would
  push every row below it down while the pointer rests on one, so the rest is a card to the right of
  the tray instead — where there is nothing but empty shell. It opens **only when there is more to
  show**: `clamped` is measured (`scrollHeight > clientHeight` on the clamped paragraph, re-asked on
  resize) rather than assumed, so a short body gets no card. Paragraph breaks survive
  (`whitespace-pre-line`), and the card's own `ScrollArea` is bounded in `vh` for the same reason the
  tray's is.

**2026-08-28: the reader keeps their place while the page around them arrives.**

- **Scrolling up past a card no longer throws the reader back down** (ADR 0089, `scroll-anchor.ts`).
  Reported as the position resetting while scrolling up a page of embeds, and measured at about a
  thousand pixels a pass. Three things were true at once: a card CodeMirror is not drawing is as tall
  as its `estimatedHeight`, which was "one line"; a card it has just redrawn is an empty strip for a
  hundred milliseconds and gets measured that way; and CodeMirror's own scroll anchoring never runs
  here, because it wants its own scroller, or focus, or a wheel in the last 100ms — and this editor
  scrolls in the pane's `ScrollArea`, a reader has clicked nothing, and a container mounts a beat too
  late. So an embed now remembers the height it **settles** at and answers `estimatedHeight` with it,
  a redrawn card holds that height as a floor while its container comes back, and the editor anchors
  its own scrolling: what is at the top of the window is marked on every scroll and put back whenever
  anything changes height. Written as a position rather than a delta, so it costs nothing where
  CodeMirror already corrects. Measured per frame over a full pass, in both directions: one throw
  before, none after.

**2026-08-28: the margin beside the text is the page, and CodeMirror knows how tall a card
is.**

- **A press in the strip either side of the text lands on the line beside it** (`margin-click.ts`).
  The content has a measure, CodeMirror listens on the content, and the page down each side of it
  reached nothing: to the left of a line nothing happened at all, and to the right of a **card** the
  browser's own answer — the nearest position it can hold — put the caret on the line _underneath_
  the table. A card is now selected from either margin, which is what a press beside one already
  meant inside the measure (`selectOnClick`), and a table is the case that had no gesture at all: it
  is as wide as its columns, so the space beside one is the margin and never the measure. A text line
  gets the press forwarded to the content with its x pulled to the edge, so drag-select, double-click
  and Shift keep working rather than being reimplemented.
- **CodeMirror was measuring an empty card and keeping the number.** A container arrives _after_ the
  widget that holds it, and `requestMeasure` on its own does not re-read line heights: the pass only
  does that when the view was redrawn or when `.cm-content`'s own height changed — and this editor
  stretches the content to the pane, so for any document shorter than the window it never changes.
  The height map therefore said 56px for a card drawn 172, and `posAtCoords` answers `doc.length` for
  a point past the end it believes in: **clicking in the middle of the paragraph under a table put
  the caret at the end of the document**, and the next character typed went there. `remeasureHeights`
  (`widgets.ts`) sets the flag CodeMirror sets for itself when web fonts load, from the card's resize
  observer and from a picture's `load`.
- **A search hit on a block of a page lands on the card, selected.** The reveal resolved to the
  `!embed[…]` line and selected it as _text_, which cannot survive: a ring and a two-pixel caret at
  the card's corner for a frame, then a caret parked on the line below it. `cardInRange` reads a
  range that is one card's line as that card.
- **A search for a word in a cell is one result, named after the page, and lands in that cell**
  (ADR 0088). Two halves of the same mistake: the row was called "Table" under a document that was
  often not in the list at all, and the click stopped at the card with the word still to find by eye.
  `RevealTarget` now carries the **words that were typed** — the index holds one row per container, so
  a hit on a table has no position and the search box is the only thing that knows what to look for —
  and a reveal into a page **carries on into the container the page embeds**, which is the only thing
  that can say which cell. The table walks its grid; the document looks in its source, so a hit on a
  page proper now lands on the words too rather than at the top.
- **A block of a page is drawn as its page in a result list**, with the block's snippet, and the list
  keeps one row per place: a word in a page _and_ in its table is one result, not two rows with the
  same name. Only where the type says it is part of a page, its parent is what a click would open, and
  that parent is not the container being searched.

**2026-08-28: tabs and workspaces close the way an editor's do, and a mail in a tab has a
margin.**

- **Middle-click closes a workspace** on the rail, the gesture a tab strip has had since Milestone 5.
  Only an open one: a saved workspace that is shut is a layout waiting to be opened, and the way to
  get rid of _that_ is Delete, which asks first.
- **"Close others" and "Close all" on both menus** — the rail's tile and, new, the tab's own context
  menu (Close / Close others / Close all). The pure operation behind them is `closeTabs` in
  `lib/layout-tree.ts`, one repair pass for the whole set rather than a fold over `closeTab`: the tab
  in front falls to the nearest **survivor** on its right, not through four intermediate neighbours on
  the way there. Closing every tab of the only pane empties the workspace, which closes it — the same
  §6.1 rule as closing the last tab one at a time.
- **Closing several workspaces asks first, once.** An unsaved workspace closing _is_ it being deleted,
  and a bulk entry names none of what it is about to take. Only above one: "Close all" with a single
  workspace open is what "Close" two entries up already does.
- **A mail or a thread opened as a container had no inset at all** — the subject against the tab
  strip, the sender's name starting at the very first pixel. `.mail-scroll-body` named only the
  embedded modes, so `full` fell through to nothing; it now has the page's inset (`1rem 1.25rem
1.5rem`, the same as the folder's reading pane) and the embedded modes keep overriding it.
  Measured in the browser both ways: 0px on all four sides with the rule taken back out, 16/20/24/20
  with it.

**2026-08-28: the card opens on the week, wherever it was asked for — and in a quarter of a
second rather than two.**

- **An embedded _event_ goes to the calendar too**, not only an embedded calendar's agenda row. The
  card is the width of the event's whole form; drawn over the document or the chat message somebody is
  reading it covers what they were reading to answer a question they asked about it, and it does that
  where the days either side — the rest of the answer — do not fit. `EventEmbed` now opens the entry
  the ordinary way and the calendar captures it. That leaves **one** route into `EventCard`, so the
  loop guard it used to have to dodge (a container may not embed itself, and an event's own embed
  rendering the card ran back through itself) is no longer reachable.
- **The card took 1.9 seconds to appear.** It waits on `revealIn`, whose defaults keep correcting the
  scroll for `atLeast: 1500`ms before they will call it an arrival — right for a transcript whose
  embeds mount one after another, pointless for a grid that is one render and then still. Measured on
  the same three routes, before and after: event embed **1871 → 269**ms, search hit **1848 → 229**ms,
  a click on a chip (which never went through `reveal`) 78 → 37ms.
- The chip poll also looks after a tick rather than after a 50ms sleep, so a calendar already showing
  the day is not charged for the case that is still mounting.

**2026-08-28: a cancelled event says so outside the grids, and an embedded calendar sends you
to the calendar.**

- **Grey and struck through wherever an appointment is drawn**, not only in the month, the week and
  the day: an event embedded in a page or a chat message, a row in an embedded calendar's agenda, and
  a search result. `CANCELLED_TITLE` in `chip.ts` is the one place that drawing is spelled, so the
  three of them cannot drift from the chip or from each other. Each also says **"Cancelled ·"** in
  front of the when, which the chip has no room for — a strike through one line of a paragraph is a
  font choice until something names it — and the embed's `aria-label` carries it for a reader who
  cannot see either.
- **An entry clicked in an embedded calendar opens the calendar, with the card on it.** A popover the
  width of the event's whole form drawn over the paragraph somebody is reading covers the page to
  answer a question asked about the page. So it opens the entry the ordinary way — _not_ `exact` — the
  calendar captures it (ADR 0087), and `reveal` goes to the day and opens the card there.
- **A search hit lands the same way**, which is the other half of the same sentence: the reveal now
  ends in the card rather than in a flash on a chip. Somebody who searched for a meeting wanted the
  meeting.
- **Two bugs on that path, both invisible until the card was the payload.**
  - `whenContainerShown` handed the reveal to **any** instance of the container, and an embed
    registers as one. Clicking the agenda in a page opened the calendar in a tab and then revealed
    into the embed _in the page_ — the tab sat on today. It now takes only a view-level instance; an
    embed's view key is nested under its host, which is the whole test. Proved by putting it back:
    the new e2e fails, and the browser shows the tab open with no card.
  - `reveal` sampled the DOM twice and gave up. That is enough for a calendar already on screen and
    not for the case capture exists for — a calendar with **no tab open**, asked to show an entry
    the moment it mounts, before it has read its entries. It now waits for the chip, up to four
    seconds.
- **The embedded agenda's rows had no styling at all.** `agenda-row`, `agenda-button` and
  `agenda-title` were the last of the hand-written stylesheet and matched nothing: three spans on one
  line, no hover, nothing aligned. They are utilities now.
- `e2e/calendar.spec.ts` is four tests; `createContainer` in the fixtures takes a `config`, so an
  event can be seeded already cancelled.

**2026-08-28: the card loses its chrome, and a one-line note stops being four screens tall.**

Three things from looking at the thing that was just built, and one repair.

- **The card's top strip is gone** (`EventCard.vue`). It was a bar of chrome above a view that begins
  with the event's title, so the card opened with a title, a gap and the title again. The one button
  that earns its place — "open in a tab" — is floated over the corner beside the name, and the title
  input carries `pr-9` so a long one does not run under it. No close button: this is a popover, and
  Escape and a click outside already dismiss it through reka's own layer stack, which is the gesture
  every other card in the product closes on.
- **A prose field no longer reserves scroll-past-the-end room** (`prose.css`). The editor keeps `40vh`
  under the last line so the end of a long document can be scrolled to the middle of the screen; in
  the eighteen-rem box a record's notes are drawn in, that is four hundred pixels of empty paper under
  one line and a scrollbar claiming the note is several screens long. `--note-editor-tail: 1.25rem` on
  the host — a custom property, so it inherits across the shadow boundary into the document plugin
  mounted inside — is the same value `.note-in-flow` uses for an embedded editor, which is the same
  situation. Measured after: `padding-bottom` 20px, the notes scroller 286/286.
- **Clicking an event embed does open the card**, including inside a chat message, where the
  invitation is drawn as the event: 1 embed in the room, one click, one card. What was reported was a
  tab open on the bundle from before the change — a plugin's `src` re-hashes on every edit and an
  already-open tab keeps the old registration silently.
- **The 24 unverified blob references are repaired**, which is what the 404s in the console were: for
  each one the bytes were read through a container that could read them and uploaded again against the
  one that could not, which is exactly the step `uploadBlob` skipped. 23 of 24 went through; the last
  belongs to an e2e worker's account and is invisible from here. The Nik room now draws all four of
  its invitations as events, with nothing left in the console.

**2026-08-28: clicking an appointment opens it beside the week, not instead of it.**

A click on an event put the event's page in a tab, which spends the days either side, the tab that was
there and wherever the reader had scrolled to on a question — what is this, who is coming — that is
about the week it is in. It now opens a card over the grid, and the tab is what the one button in it
is for. `Note.md` §7.9 says so.

- **The card holds the event's own view, not a summary of it** (`EventCard.vue`). That is the whole
  design: a card that restated the title, the time and the guests would be a second description of one
  meeting, drifting from the page from the day it was written. It is editable, because the view is —
  the same fields, the same autosave, the same Cancel-this-event button.
- **Two routes in, for one reason.** `CalendarView` holds the _calendar's_ context and a plugin cannot
  make one for an entry, so the grid mounts the event through `ui.embed` at `mode: "full"`
  (`EventMount.vue`) and the shell builds the context, with the same access decision every other embed
  gets. `EventEmbed` **is** the event's context already, and mounts `EventView` directly — it has to:
  the chain from its card's portal runs back through the embed, and a container that embeds itself is
  what the shell's loop guard refuses. Both hand the same component the same slot.
- **An embedded event opens the card too**, which is the other half of what was asked for: a reader in
  the middle of a document or a chat message has even less to gain from losing the page.
- **It is beside the chip, never over it.** `entryBox` measures what the grid drew — `data-entry` was
  already on every chip for `reveal` — and `sideForBox` puts the card underneath a wide all-day run
  and beside a tall block, the same judgement the quick-create popup makes.
- **The scroll was the one thing that did not work, and it failed silently.** The view scrolls in a
  reka `ScrollArea` whose viewport is `height: 100%`, and a card that shrink-wraps has no definite
  height for that to resolve against, so the viewport took the form's full height and the card's
  `overflow-hidden` cut the notes off with no scrollbar to notice: 749px of content in a 554px card,
  `scrollHeight === clientHeight`. `.scroll-area-bounded` is the fix and `--scroll-area-bound` is set
  from outside — a custom property, so it inherits across the shadow boundary into the event's own
  view, which is the only way to reach it from there.
- **Both routes are a browser test** (`e2e/calendar.spec.ts`, 2 tests): the card carries the event's
  title _input_, no tab is spent, it does not cover its own chip, its viewport really scrolls, and the
  button does open the tab. Verified by putting the bug back — with the old `ui.open` on either
  surface the matching test fails.

**2026-08-28: a mirror could not read back the file it had just sent.**

Reported as "an invitation shows an `invite.ics` now, it used to show the event". It used to show a
_link_ — until 2026-08-17 (`0a685ce`) an invitation carried a URL to its event and the chat
renderer drew the embed from that. That link was removed on purpose (it is noise to somebody with no
account here) and replaced by `InvitationCard`, which resolves the event from the `UID` in the `.ics`
through `calendar.readInvitation`. The replacement was fine. Reading the `.ics` was not.

- **`PluginServiceClient.uploadBlob` skipped the PUT whenever the ticket came back `ready`**, which
  is the case where skipping it is fatal. The platform records an upload ticket's reference
  **unverified** and promotes it only when the bytes arrive and match the stored object — a digest is
  a claim about a file, not possession of one — and `openContent` serves no unverified reference to
  anybody. So the mirror wrote a `content` reference on the file container and never earned it:
  `GET /api/blobs/<id>/content?containerId=<file>` 404ed, `MessageBody` caught it and logged at debug,
  `invitations` stayed empty, and what was left on screen was the attachment chip.
- **It is the dedup case, so it fired on exactly the files this instance had just written.** An
  invitation is uploaded here, posted to RocketChat and mirrored straight back byte-for-byte. Same for
  a mail attachment or an HTML body the mailbox had delivered before: 24 unverified references in the
  dev database, every one of them a plugin service's: 11 on files — `invite.ics` five times,
  `logo.png`, `invoice-2026-08-114.pdf` — and 13 on mail messages, which are the HTML bodies.
- **The browser's uploader never had the bug**: it branches on `ticket.upload`, which is what says
  whether there is anything to send, and the wire type's own comment says the "nothing to send" answer
  no longer arises. The service SDK branched on `blob.status`, which says whether _somebody_ has these
  bytes. One line, and the same two tests both ways: with the old line the new test fails on exactly
  the assertion it should.
- **Every service upload went through it** — mail (attachments, bodies), chat (attachments, avatars),
  mediawiki, literature — so the fix is in one place. Old references stay unverified; the messages
  already sent keep showing the file until their bytes are re-sent.

**2026-08-28: a cancelled event is drawn as not happening, and the passkey migration is gone.**

Two small things, neither of which needed a decision made for it.

- **Cancelled entries are marked in all three calendar views** (`plugins/calendar`). A meeting called
  off kept `STATUS:CANCELLED`, said so at the top of the event view, and looked in the month, the
  week and the day exactly like a meeting that is still on — the one place a person actually reads
  their week. It now keeps its place and its shape and loses the calendar's colour: grey, struck
  through, and `(cancelled)` appended to the tooltip, which is the accessible name of the chip and
  the only part of this a screen reader can hear.
- **The fill still means what it meant.** An all-day chip or a run of days stays a bar, because a bar
  is how a run reads as one thing across the days it covers, and a timed chip keeps the transparent
  background its live neighbours have. Washing that one grey as well was the first attempt and it
  inverted the emphasis — a cancelled 10:00 was the only boxed thing in a cell of plain ones, and the
  eye went straight to the meeting that is not happening. Seen in a browser, in both themes, rather
  than argued about: the components were mounted in a throwaway Vite harness against the shell's own
  token sheet and screenshotted, which is also what proved the arbitrary `color-mix` utilities are
  actually emitted into the plugin's stylesheet.
- **Three states, one `if`, as `chip.ts` already required** — pending beats cancelled beats all-day —
  and `TimeGrid`'s hour block became a function of the same shape for the same reason. `isCancelled`
  in `model.ts` is now the one place the string is spelled, and the event view uses it too.
- **`packages/server/drizzle` is one file again**: `0001_add_passkeys` is folded into `0000_init.sql`,
  regenerated from `schema.ts` with the hand-written head (`pg_trgm`) and tail (`COLLATE "C"`)
  re-added, as every collapse before it. One journal entry, one snapshot. The regenerated body
  differs from the old one by **only** the two `webauthn_*` tables and their five objects, so nothing
  else had drifted.
- **Proved the way the last two collapses were**: the baseline was applied to an empty database and
  compared against the live one through `information_schema` and `pg_*` — **295 columns, 85 indexes,
  77 constraints, 47 enum labels and both extensions, identical**, the two `C` collations included.
  `npm run db:migrate` is a no-op against the live database and the passkey tables are untouched.
- **The dev ledger still holds two rows**, and that is the one thing left. It is harmless — the
  migrator compares the newest `created_at` (1787696857997) against the baseline's journal `when`
  (1787649527962) and skips, which is what "no-op" above means — but one of those rows names a
  migration that no longer exists and the other's hash no longer matches the file. Rewriting it is a
  `DELETE` against the dev database, which this session was not allowed to run:

  ```sql
  DELETE FROM drizzle.__drizzle_migrations;
  INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
  VALUES ('2cd9653dce53d709e579d0179838364b9d614a9c138bd90851f8d3fb6dac933d', 1787649527962);
  ```

Unit suites green in the three groups: 967 + 483 + 311. No e2e run — it attaches to the running dev
stack and deletes its fixtures, and nothing here is reachable from a spec that was not already
covered.

**2026-08-28: a document is the application over its own blocks.** The first thing the new
capture rule was pointed at, and the case it was most obviously missing.

A section, a code fence, a table and an embedded page are containers in their own right (ADR 0084) —
ids, ACLs, backlinks, the whole contract — and every one of them **is a range of a document's
markdown**. Opening one gave a read-only slice with "Open the whole document" underneath it: a
paragraph with no page around it, which is precisely the shape a mirrored chat message with no room
around it was. `document` now declares `openCapture`.

- **`reveal` learned to place a block in its own source** (`src/lib/locate.ts`), and the three kinds
  are located three different ways because they are _identified_ three different ways: an embed names
  its container in the markdown (no request at all), a section stores an index path into the outline
  (ADR 0011), a code block stores an index into the fences. The ancestry is walked **innermost
  first**, so a table inside a section goes to the table rather than to the top of the section, and a
  block of an embedded page — which this document cannot place — falls back outwards to that page's
  embed line rather than to nothing.
- **The ordering bug arrived again, one level down.** Capture opens the page and asks it to go to the
  block; CodeMirror is mounted after the shell registers the instance, so the first reveal always
  landed before there was an editor. `selectWhenReady` holds the span and `registerEditor` applies it
  — the same shape as the shell's `whenContainerShown`, at the next seam in.
- **A located block is a success even with no editor** (an embedded or read-only rendering). Saying
  `false` there would leave the page open _and_ open the block beside it: two tabs for one click.
- **`ImagePreview` is now `exact`.** Its one promise is the file's own view — size, type, download —
  and pictures nearly always live inside something that captures, so capture answered "show me this
  file" with the page the reader had just come from.
- **The sidebar is untouched**, which is the half that keeps this honest: a section row still opens
  the standalone slice, and the existing outline test proves it.

Verified by putting the bug back: with `openCapture: false` on `document` the new browser test fails
on exactly the assertion it should, and passes with it on. 79 e2e across documents, shell, containers
and files; 571 unit tests in the packages touched.

**2026-08-28: opening a container is a gesture, and an application can capture it**
([ADR 0087](adr/0087-opening-is-a-gesture-a-container-can-capture.md), superseding
[ADR 0060](adr/0060-a-container-captures-its-subtrees-search.md)).

Capture — "a RocketChat message opens the RocketChat client at that message, not the message alone" —
was right and was wired to search only. The flag was `searchCapture`, it was resolved inside
`openSearchHit`, and ADR 0060 said in as many words that it was "ignored by a link, an embed, a
sidebar double-click and `ui.open`". Three of those four turned out to be the same failure: an
embedded appointment opened the appointment alone, a followed reference opened a bare mirrored
message, a notification's action likewise, and `ui.open` — which is how a plugin does all three — was
the exclusion that made it unfixable from a plugin's side.

- **The flag is `openCapture` and the resolution lives in `openContainer`**, which every door already
  led to. A search hit is now an ordinary caller of it; its only privilege is that it brings a
  `locator` and an ancestry that came free with the query.
- **`exact` is the opt-out**, and the default is capture — so a call site added a year from now is
  programmatic navigation until somebody says otherwise. Three kinds of caller pass it: the sidebar
  (a row **is** the container), a drag into a pane (which already went straight to the layout), and a
  plugin that _is_ the application putting one of its own insides out into a tab. About a dozen
  first-party sites are in the third group — a chat client too narrow to split, a mailbox's "open in
  a tab", a calendar's "Open" on a chip — and each would otherwise resolve back to the view it was
  called from and be handed the thing it just said it could not show. `UiApi.open` takes `{ exact }`.
- **`reveal` moved off the search interface** to `ContainerNavigation`, and takes a `RevealTarget`
  that `ContainerSearchHit` now extends. **No plugin's `reveal` changed a line**: every field they
  read was already there. What changed is what the name means — `reveal` is how a container is opened
  _into_, and a search panel is one of the two things that asks.
- **The ancestry is the cost.** ADR 0060 walked `SearchHit.path`, which only search has. Every other
  door has an id, so the shell walks up with `loadAncestors` — a request per uncached level, cached
  for the session, cut at the first ancestor the reader may not see, and **skipped entirely** where
  no installed type captures (`anythingCapturesOpen`).
- **The renamed flag needs the plugins refreshed.** A manifest is stored at install time, so until
  `npm run plugins:sync` runs, every installed manifest still says `searchCapture` and the new schema
  defaults `openCapture` to false — capture stops working silently. Verified against the live registry
  after the sync: `probe-nest`, `mail-account`, `rocketchat-server`, `calendar`.
- **`probe-nest` grew the fixture for the other half.** Its children now have two buttons — `open` and
  `open exactly` — and the new browser test asserts what nothing else can: the first leaves **one**
  tab and hands the nest the child, the second makes a second tab, and a double-click in the tree
  opens the child itself. Full suite: 113 passed, one PDF find-panel flake that passed on re-run.

**2026-08-28: saving a new event invites the people on it, and a button in a plugin looks
pressable again.** Six things reported by eye in the calendar, and two of them are not the calendar's.

- **`cursor: pointer` never reached a plugin.** Tailwind 4 dropped it from preflight and the shell put
  it back in `packages/client/src/index.css` — which is never adopted into a shadow root. So the _same_
  `@note/ui` `Button` had the arrow inside every plugin, and five plugins had been answering that by
  writing `cursor-pointer` onto each button by hand. That is how "does this use the shared component?"
  came to be a question the cursor answered wrongly. The rule is in `@note/ui/base.css` now, which the
  shell imports **and** which is the sheet adopted into every plugin root, so both trees get it once.
  It covers reka's `CheckboxRoot` and `SwitchRoot` too — they render real `<button>`s.
- **Saving a new event now sends its invitations** ([ADR 0086](adr/0086-saving-a-new-event-invites-the-people-on-it.md)).
  The quick-create popup asked who was coming and then filed the event without telling any of them; the
  only send was a second button on a second screen. Save says `Save & invite 2` and does it. ADR 0080's
  rule is unchanged — it is _send on a click_, not send on a timer, and this is a click. `sendPending`
  is the one sender now, with `EventView`'s button as the retry for anyone a save-time send missed.
- **The month arrows were text guillemets.** `‹` and `›` in a `sm` button — a glyph drawn by the body
  typeface in a box wider than it is tall, beside `Today`. Lucide `ChevronLeft`/`ChevronRight` in
  `size="icon-sm"`, which is `size-8` against `sm`'s `h-8`: square, and the same height as the word
  between them. Same in both pickers, as `ghost`.
- **The quick-create title was a hand-styled `<input>`**, a different height and a different focus mark
  from the two date fields directly under it. It is `@note/ui`'s `Input`, like everything else in the
  card. The `×` on an invitee row and the `+` on a month cell are `Button` at `icon-xs` with lucide's
  `X` and `Plus` — the shell's own dismiss button, exactly.
- Everything measured in a real browser: 32×32 chevrons against a 32-tall `Today`, `cursor=pointer` on
  Save, Cancel, the checkbox and the remove button, and two invitations that actually left the building
  on Save, with `sentAt` and a `messageId` written onto each row.

**2026-08-28: the platform works without a secure context, and the deployment provisions its
bucket.** Both came out of the first real apply, below. Three browser APIs are secure-context only
and `undefined` rather than denied outside one, so each call was a synchronous `TypeError`:
`crypto.randomUUID` (in a class-field initialiser, which is why the page was blank rather than
degraded), `crypto.subtle` (the content address of every upload), and `navigator.clipboard`. They now
go through `@note/ui/lib/{ids,sha256,clipboard}`, and an eslint rule refuses the raw APIs in browser
packages — the failure is invisible in development, because `http://localhost` _is_ a secure context.

The SHA-256 fallback is the one worth distrusting, so it is checked against the published vectors,
against node across the block boundaries, against WebCrypto, and against a deliberately broken copy
of itself. Reading the clipboard has no fallback anywhere and now answers with nothing rather than
throwing; Ctrl+V never went through that path.

Verified on the cluster over plain HTTP, not only in tests: the shell mounts with both crypto APIs
still `undefined` and no page errors, sign-in works, a file uploaded through the UI is stored under
the digest the browser computed and round-trips byte-for-byte, and a document exports to a real PDF.

**2026-08-28: the deployment was applied to a real cluster for the first time, and four
things were wrong with it.** Everything before this had been planned, validated and never run. A k3d
cluster, the CNPG operator, Traefik's Gateway provider, `tofu apply`, and then the application driven
through the gateway it publishes. What it found:

- **Every push failed, after every image built.** `registry_insecure = true` sets
  `insecure_skip_verify` on the resources, which skips certificate _verification_ — it does not make
  the client speak HTTP. The push itself goes through the Docker daemon and succeeds (all twelve
  repositories appear in the registry); the digest the resource reads back afterwards is fetched by
  the provider's own client, which used HTTPS: `http: server gave HTTP response to HTTPS client`. The
  scheme can only be stated in the provider's `registry_auth.address`, which now carries it. Isolated
  with a two-resource probe: with the scheme, push and digest both succeed; without it, only the
  digest fails.
- **Postgres never initialised.** `postgres_icu_locale` was `und-x-icu`, and `-x-icu` is the suffix
  PostgreSQL appends when it _names_ an ICU collation, not part of the locale. Alpine's ICU tolerates
  it — development has run on it for months and `pg_database.datlocale` says `und-x-icu` — and the
  ICU 67 in the CNPG operand image does not: `initdb: error: locale "x-icu" has unknown language
"x-icu"`. The Cluster sits in "Setting up primary" forever and the apply hangs on the wait with
  nothing that names the cause. It is `und` now, in both the tofu variable and
  `infra/docker-compose.yaml`; measured, the two produce an identical collation, where `C` does not.
- **Over plain HTTP the shell did not start at all.** `crypto.randomUUID` is secure-context-only and
  the client called it in a class-field initialiser while constructing the sync connection, so the
  bundle threw before the application mounted. `http://localhost` is a secure context, which is why
  development never saw it. **Fixed** — see the entry below; the deployment no longer requires TLS to
  function, though it is still the right thing to serve.
- **Nothing created the object storage bucket.** The server creates one only in development. Every
  upload, export result and avatar failed with a 500 (`NoSuchBucket`) on a deployment where every
  probe was green. **Fixed**, as a fifth bootstrap Job.
- **The renderer fetches the shell through `public_origin`**, so that name must resolve inside the
  cluster too. Not documented before; a split-horizon answer gives `ERR_CONNECTION_REFUSED` on every
  export and no other symptom.

What was verified working, end to end, through the Gateway: the shell, `/api` including a WebSocket
upgrade (101), `/api/internal` refused, the HTTP→HTTPS 301, migrations, the seeded admin logging in,
all **fourteen** plugins installed with their bundles resolving through the platform proxy at their
content-hashed names, **eight** service tokens issued one per backend, and every workload Running.
The export pipeline is verified up to certificate trust: the renderer launches Chromium, resolves the
origin, loads the shell and reports its console errors back through the queue; the last hop fails only
because the test certificate is self-signed.

Also found, and about the machine rather than the configuration: an apply holds three copies of every
image (build cache, local images, registry blobs, containerd), so on a 48 GB disk the kubelet crosses
its eviction threshold and evicts the registry — the one pod whose loss breaks the pull it is
evicting for. And `local.revision` hashes uncommitted changes, so a tree another session is editing
rebuilds all twelve images on every apply. Both are in the README now, with the way out.

**2026-08-27: the deployment catches up with the plugins, and the Ingress becomes a Gateway.**
`infra/` had drifted far enough that the images no longer built and the cluster config no longer said
what it meant. What was found and fixed, in the order it hurts:

- **The server image could not have started.** `@note/search-sql` is a runtime dependency of
  `@note/server` (`db/schema.ts` imports it, so everything does) and neither its `package.json` was in
  the Dockerfile's `manifests` stage nor its `dist` in the `server` stage. `npm ci` treats a workspace
  whose directory is absent as one that does not exist — it succeeds, installs a smaller tree, and
  leaves no `node_modules/@note/` symlink. Not a build failure; an image that throws on first import.
- **`chat`, `hylimo` and `workflow` were invisible to the build.** Their manifests were missing from
  the same stage (so the build had no workspace for them) and their bundles from the `plugin-origin`
  stage (so the origin served eleven of fourteen). `plugins:sync` has known all fourteen for a while,
  which is the combination where the sidebar works and every container of those types 404s. The
  origin's document root is now assembled by a loop over `packages/plugins/*/dist` in the build stage
  and copied once — the same discovery `scripts/serve-plugins.mjs` does in development — and a bundle
  with no `plugin.json` fails the image instead of the install job.
- **`ENCRYPTION_KEY` is not read by anything.** `SecretBox` reads `SECRETS_KEY`; the config schema
  declares `ENCRYPTION_KEY` and no code consults it. Every deployment that set it was still deriving
  the sealing key from `AUTH_SECRET`. The variable is `secrets_key` now, 32 bytes base64 (the example
  said 48, which the server would have rejected), and the old name fails the plan by name.
- **`LLM_PROVIDER` was never set**, and its default is `mock` — so an instance with the gateway URL,
  the key and the model all filled in answered every chat from the canned model.
- **`MEDIAWIKI_ALLOWED_HOSTS` and `ROCKETCHAT_ALLOWED_HOSTS` were on the server**, which reads
  neither; the plugin services do. Empty means _any host_, so naming your wiki changed nothing.
- **`max_upload_size` was an nginx-Ingress annotation on a Traefik cluster.** Traefik does not limit
  request bodies at all. It is `max_upload_bytes` now and sets the server's `MAX_UPLOAD_BYTES`.
- **`hylimo` is the eighth plugin backend** — Deployment, Service, image, build argument, service
  token. The build arguments are derived from `local.plugin_services` now rather than hand-listed,
  and so is the token job's list, because both had already drifted from it once.

**The Ingress is gone; `gateway.tf` publishes the instance with the Gateway API.** Verified against a
throwaway k3d cluster with real backends, not only planned. Two things that cost an hour each and are
in `infra/tofu/README.md`:

- **k3s ships the Gateway API CRDs but starts Traefik with its Gateway provider off**, so
  `kubectl get gatewayclass` says "No resources found" and a Gateway is never programmed. One
  `HelmChartConfig` switches it on; the README has it, with `externalTrafficPolicy: Local` in the same
  file, because without that k3s's ServiceLB hands Traefik the node's own address as every client's
  and the per-address login rate limit becomes one bucket for everybody.
- **Traefik matches a listener to an entryPoint by port**, and k3s runs its entryPoints on 8000/8443
  behind a LoadBalancer publishing 80/443. A listener on 80 is refused with `PortUnavailable`, so
  `gateway_http_port`/`gateway_https_port` exist and must be 8000/8443 there.

**`/api/internal` is refused rather than allowlisted, and the old rule never worked.** It was a
Traefik `Middleware` with `sourceRange = [pod_cidr]`; klipper-lb does not preserve the client address,
so Traefik saw every request in the world as `10.42.0.1`, inside `10.42.0.0/16`, and let it through.
Confirmed by pointing the same rule at an impossible range, which did return 403 — the middleware was
wired correctly and answering the wrong question. The renderer calls the server on the in-cluster
Service, never through the gateway, so the route that matches the prefix now names no backend at all:
404 by the spec, 503 from Traefik, and nothing implementation-specific left in the file.

Not done and not attempted: an actual `tofu apply` of the whole thing, so the bootstrap Jobs and the
instance itself remain unverified — as the 2026-08-19 note below already said. What is now verified
is that the images build, that all fourteen bundles reach the origin, and that the Gateway, its three
routes and the routing precedence behave as written on a real cluster.

**All twelve images are 2.97 GB on disk, not the 5-something a sum of their sizes suggests**, and
saying so corrects a claim made earlier in this session. `docker system df -v`, deduplicated:

|                  | SIZE    | SHARED | UNIQUE    |
| ---------------- | ------- | ------ | --------- |
| `render`         | 1.82 GB | 328 MB | 1.49 GB   |
| `server`         | 563 MB  | 328 MB | 235 MB    |
| `plugin-origin`  | 256 MB  | 82 MB  | 174 MB    |
| a plugin backend | 405 MB  | 328 MB | **77 MB** |
| `client`         | 108 MB  | 82 MB  | 27 MB     |

The eight backends cost 77 MB each on top of a Node base that nine images share — the count was never
the problem. Three things were, and all three are fixed:

- **The renderer was 3.57 GB and shared not one layer**, because it was `FROM
mcr.microsoft.com/playwright`: an Ubuntu of its own plus 1.3 GB of browsers, of which Firefox
  (302 MB) and WebKit (293 MB) are ones `renderer.ts` cannot launch — it imports `chromium` and
  nothing else. It is now the shared Node base with `npx playwright install --with-deps chromium` on
  top: **1.82 GB, 1.49 GB unique, 512 MB compressed** — smaller than gotenberg's 700 MB, which bundles
  LibreOffice as well. Verified by rendering a PDF and a PNG in it, with Latin, Greek, Cyrillic, CJK,
  emoji and maths all drawing (51 fonts; `--with-deps` brings its own set).
- **`@electric-sql/pglite` was in the API server**, 26 MB of an embedded Postgres it never opens. Self-
  inflicted earlier today: adding `packages/desktop/package.json` to the manifests stage so `tsc -b`
  could build the desktop project made PGlite a production dependency workspace-wide, which is the
  exact trap the Dockerfile's own comment describes. The runtime dep stages drop `packages/desktop`
  now; the build stage still has it.
- **Both libc flavours of every native package were installed**, and this is a Debian image. 29 MB of
  it is `@napi-rs/canvas-linux-x64-musl`. Dropped in the deps stages — _not_ the runtime ones, because
  a `RUN rm` after a `COPY` writes a whiteout and the image does not shrink, which is how the first
  attempt failed.

Server: 642 → 563 MB. All twelve: 5.14 → 2.97 GB.

**What `@napi-rs/canvas` is not: removable.** Deleting the whole package saves 62 MB and looks safe
from `extract.ts`, which asks pdfjs for text with `disableFontFace` and `useSystemFonts: false` and
never renders a page. pdfjs's legacy build takes `DOMMatrix` from canvas at _module load_, so the
import throws and every PDF in the instance silently stops being indexed. Only the musl half goes.

**The disk this box actually runs out of is the build cache**, not the images: 7.5 GB against 2.97 GB.
`docker builder prune` is the first move, not `enable_render_service = false`.

**2026-08-26: a text drag is a move, and the box around an editor is the editor's** (ADR 0079).
The third round of the same report: "it shows the cursor but not the blue line", "moving it inside a
table copies it there instead of moving, same for moving out of table", and "moving in empty cells is
still very weird". Two causes. CodeMirror keeps the dragged range in `inputState.draggedContent`,
which is **private to the view that started the drag**, so between two views it can only copy — and
since ADR 0072 a page is a dozen views. The drag now carries an id in `dataTransfer`; the editor that
inserts the text announces that id on `document` and the one holding it deletes its range, which is
ADR 0077's mechanism for the one thing that has to cross bundles. And text landed at the _end_ of a
cell with no insertion line, because `dropCursor` moves its position from a `dragover` observer on the
content and the dead space has none: the cell now hands the drag to its own editor
(`offerTextDrag`/`takeTextDrag`), which re-dispatches a non-bubbling `dragover` on the content so
CodeMirror draws the line and `posAtCoords` decides where the text goes. Found on the way: an
embedded container is **not** inside its host editor's `contentDOM` as far as `contains()` is
concerned, so a drop in a cell reaches the page looking like a drop in the margin beside the table —
the margin handlers check `defaultPrevented` now, or the word is inserted twice. One e2e test, four
assertions, each checked by putting its bug back. A page's own margin takes text as well now, which
it did not before and which has no test of its own; and a move between two documents is two undo
stacks, which nothing can change short of a cross-document history.

**2026-08-26 (later): a drag that starts inside a card belongs to the card** (ADR 0078). Reported
against the work below: "I can still not drag a block like an embed into a table", and "I can drag
text, but the target area is insufficient". Dragging a card from a page into a cell of the table on it
did nothing at all, for two reasons stacked on each other. `block-drag.ts` claims `dragover` and `drop`
in the capture phase while a block is in the air and stops propagation, so the cell never saw the drop
and the card was reordered to where it already was; over an embed it now stands back and decides on the
bubble phase, on `defaultPrevented`, like everything else in the product. And `dragstart` was read off
`event.target`, which is retargeted at every shadow boundary — so a _word_ dragged between two cells
filled `dataTransfer` with the table's own id, and the drop was read as embedding the table in itself.
It now reads `composedPath()`: the innermost `.cm-editor` must be this view's, and the drag must have
started on a grip — the editor's own, or an embed's caption, which now says so with
`data-note-embed-grip` instead of being inferred. The `<td>` also takes text now, not only containers:
nothing prevents the default over `contenteditable`, so text needs the explicit "missed the editor"
test that a container does not. Out of another cell that is a copy, as it is between any two
CodeMirror editors; out of its own cell it is a move, which this code has to make itself. Two e2e
tests, each checked by putting its bug back — all four, the copy-instead-of-move included.

**2026-08-26 (later): one card is ringed on the page, and a rendered page fills its box** (ADR 0077).
Reported from a screenshot with three highlights in it — "these are separate documents with no
selection sync". They are: `embed-select.ts` keeps the selected card in a `StateField` per editor, and
since ADR 0072 a page holds a dozen editors across shadow roots and bundles. They now settle it with a
`note-embed-claim` event on `document`, dispatched on focus, carrying the claiming `contentDOM`;
everyone else drops their ring. Focus rather than blur, because a card's ⋯ button and a confirm dialog
both take focus and are things being done _to_ the selected card. `showSelected` also had to re-mark
when the field alone changes — a claim carries no selection and no doc change, so the state was right
and the ring stayed on screen. Second thing from the same screenshot: `.note-markdown`'s
`margin-inline: auto` turns off the stretch a flex item would get, so a rendered document embedded in a
cell was sized to its longest line of prose (132px inside 238px) — a card inside contributes nothing,
being `contain: inline-size`. `width: 100%` restores the stretch and keeps the centring.

**2026-08-26 (later still): a container can be dropped anywhere in a table cell** (ADR 0076). Reported
by the user against the work below, and two separate things once looked at. An embedded card in a cell
was 98px wide and 723px tall — `contain: inline-size` means nothing inside a card reaches the column,
so the column stayed as wide as its text; a `min-inline-size` of 17rem survives containment and asks
for the room. And a row is as tall as its tallest cell, so once one cell held a page the rest of the
row was `<td>` nobody was listening on: a drop aimed at the middle of a cell reached the shell's pane
and opened the container in a tab, and a click there focused nothing. The `<td>` now takes `dragover`,
`drop` and `mousedown`, standing back for `defaultPrevented`, for the editor, and for the column
boundary. `appendEmbedToEditor` is the new export in `@note/editor-document`; `containerDrop`'s own
insertion was refactored onto the same helper. One e2e test holds both halves and was checked by
putting each bug back in turn.

**2026-08-26 (later): eight of `PLAN.md` §13.2's "still left" are closed** — the user went through
items 10–23 and answered each one, and this is what came of that pass. Six ADRs, 0069–0075, and each
item's own entry in `PLAN.md` now carries the reasoning; what follows is the short version and the
things a next session needs to know.

- **RocketChat is realtime** (ADR 0069). One DDP socket per server, the same three subscriptions the
  official clients make, and an event names a _room_ rather than carrying a message — the mirror then
  reads that one room through the writer it already had. 762 ms end to end against the dev stack. The
  poll survives as the fallback and as a full pass every fifteen minutes.
- **Mail imports the whole mailbox, and reads flags back** (ADR 0070). `SEARCH ALL` once per folder,
  then twenty-five mails every two seconds, resumable and stoppable, **on by default per account**.
  `\Seen` comes back through `CONDSTORE` where the server has it and a fingerprinted window of 200
  uids where it does not — GreenMail is one of the latter, so that is the path the dev stack
  exercises. The account index is lazy now: a pass over a quiet imported account lists no containers.
- **The calendar repeats and answers back** (ADR 0071). `RRULE` kept verbatim and expanded per window;
  `TZID` read through `Intl`; invitations answered yes/maybe/no, replies recorded against the invitee,
  and a meeting of ours cancellable. A repeating event is filed **loose in its calendar**, because a
  view reads only the months it shows.
- **A table cell is a page** (ADR 0072). The document editor bound to the cell's own `LoroText`:
  headings, lists, code blocks and an embedded container in a cell. `table.contains` is `["*"]`.
- **Literature merges rather than replaces, and searches by title** (ADR 0073) — Crossref and PubMed,
  and `pmid:` is an identifier now.
- **The chat uses structured output on itself** (ADR 0074): a turn that changed something ends with a
  row naming what it did. The ids are the platform's, the sentence is the model's.
- **Presence has a snapshot on subscribe** (ADR 0075).

Three things a next session should know, because they cost time here:

1. **An orphaned plugin service holds its port and the watcher cannot rebind.** The literature service
   was `EADDRINUSE` on 4314 through an entire generation of the dev stack, so every edit to
   `service/*.ts` was rebuilt, reloaded and then died — and the browser kept getting the _old_
   behaviour with no error anywhere. `ss -ltnp | grep 4314`, kill the pid, touch the file.
2. **`npm run plugins:sync` must be run from the repo root.** Run from inside a plugin directory it
   silently does not do what you think, and the next browser check fails with a 404 on the plugin's
   bundle.
3. **Everything that went wrong in the table work was invisible to the tests and obvious on screen**
   — 40vh of page furniture under every cell, a flex rule right in one axis and wrong in the other, a
   heading three times the height of its row. The rule in `note-verify-in-browser` earned its keep
   again.

**2026-08-26: the settings dialog stops saying "Milestone 5", and an account can hold a passkey**
(ADR 0068). PLAN.md §13.2 item 9, and the passkeys the user asked for alongside it.

- **The four stubs are gone**, and `ComingLater.vue` with them — there is nothing left in the product
  that says "arrives with Milestone 5". What replaced them:
  - **A password change** that revokes every other session. Not optional and not a setting: the usual
    reason to change a password is that somebody else has it, and they are holding a refresh family
    rather than the password.
  - **TOTP enrolment.** The verification half has worked since Milestone 0; the only thing missing was
    a way to become an account that has one. Two steps, password re-asked at the front, and the secret
    stored **unconfirmed** until a code proves it arrived — so an abandoned enrolment changes nothing.
  - **A device list.** One row per refresh-token _family_, because rotation means a list of tokens
    would be the same laptop twenty times. This device is named and cannot be revoked from the list;
    signing yourself out is the button below it.
  - **Sidebar favourites**, in `state/favourites.ts`. A per-user setting holding container ids, not a
    container of links: it belongs to a person rather than to a place, so it follows them to another
    browser and nobody they share a tree with can see it. Added from a row's context menu, reordered
    and pruned in Settings → General.
- **Language is not a stub any more, because it was never one.** There is no i18n in this client at
  all — no library, no extracted strings, thirteen plugins writing English where it is used. A
  language _setting_ on top of that would change nothing. General now says so in a sentence, and
  `Note.md` §6.4 and open question 6 say why.
- **Passkeys** (ADR 0068). `@simplewebauthn/server`, two tables (`webauthn_credential`,
  `webauthn_challenge`), and a discoverable credential so the login screen asks for nothing before the
  prompt. A passkey is a **first** factor: an assertion with user verification is already two, and a
  login through one does not then ask for TOTP. The RP is `PUBLIC_ORIGIN` and nothing else.

### The desktop app cannot have them, and this is the honest version of why

Two independent reasons, and it is worth having both written down because either alone would look
like something a version bump might fix.

1. **Electron has no WebAuthn.** Chromium's implementation needs an embedder to supply the UI and the
   platform bridge; both live in `//chrome`, not `//content`. electron/electron#24573 has been open
   since 2020 and was still being argued over on **14 August 2026** — no platform authenticator, no
   security keys, nothing for a prompt to come out of. Checked, not assumed.
2. **The origin is wrong anyway.** ADR 0039 serves the shell from loopback, so the app's RP ID would be
   `127.0.0.1` and its credentials would be a second set the browser could never see.

The Win32 API would let a native module claim the _server's_ RP ID — it does not check that the caller
owns the domain, because that check is the browser's job. That is exactly why we do not: an application
quietly claiming an origin it is not served from is the thing the binding exists to prevent, and doing
it to ourselves does not make it a different mechanism. So the app draws the card, says it cannot offer
a prompt, and offers the password. `@electron-webauthn/native` is the way out if the desktop app ever
becomes somebody's only client.

### How it was tested

- **10 new server integration tests** (`credentials.integration.test.ts`): the password floor and the
  family revocation, a TOTP round trip with real codes, the device list's rules, and the passkey
  routes' envelope — challenges are single use, one account's cannot be answered on another's behalf,
  the last way into an account cannot be removed. It deliberately stops at the rows: forging an
  attestation to satisfy our own verifier proves nothing about a real authenticator.
- **`e2e/passkeys.spec.ts`, against Chromium's virtual authenticator** — a real CTAP2 implementation
  driven over CDP. Registers a resident credential, asserts it is on the authenticator and not merely
  in our database, signs out, signs back in **with nothing typed**, and removes it.
- **`e2e/account.spec.ts`**: an account invited for the run changes its password, signs in with the new
  one, enrols in TOTP (reading the secret out of the panel and generating a real code from it), is
  asked for a code at the next sign-in, removes it, and prunes its devices. Destructive by nature, so
  it never touches a worker account.
- Favourites have an e2e in `containers.spec.ts` — pinned from the menu, still there after a reload,
  removed again.
- Full gate: build, lint, format, 1533 unit tests in three groups, and the e2e suite.

### The bug the green tests missed, found by looking

The device list came back **empty** on the development admin — a person signed in on no devices, on
the screen that says so — while 1,533 unit tests and 99 browser tests were green. `listSessions` read
a page of `session` rows and grouped them in the process; that account has **8,032 rows and 4,242 live
families**, so the oldest page held nothing live and the answer was `[]`. Every account in every test
is minutes old, where one page holds everything.

It is grouped in SQL now — `distinct on (family_id)` over a `having bool_or(live)` subquery, capped at
50 most recently used — and there is a test that inserts 1,200 dead rows before signing in, which was
watched failing against the old implementation before being kept. Those 8,032 rows are also a fact
worth knowing on its own: `AuthService.pruneSessions` has had no caller since Milestone 4.

Two smaller things the same look found: a `curl` session was labelled "Browser" (it says `curl` now),
and the enrolment QR's matrix orientation was checked against `uqr`'s own renderer rather than trusted
— a transposed matrix is a mirrored code that photographs perfectly and scans as nothing. Pin the mask
on both sides when comparing, or two correct pictures disagree about every module.

### Three things that will catch the next person

- **The passkey button broke every spec's `signIn`.** `getByRole("button", { name: "Sign in" })` now
  matches "Sign in" _and_ "Sign in with a passkey", so eight spec files needed `exact: true`. Nothing
  typechecks `e2e/`, so this surfaced as a strict-mode violation in an unrelated test.
- **The e2e that tests a passkey cannot use the suite's base URL.** `PUBLIC_ORIGIN` is
  `http://localhost:4242` and the suite reaches the client at `127.0.0.1` — same server, different
  origin, and a browser refuses an RP ID that is not a suffix of the page's host. The spec asks the
  server for its RP ID and visits the client on _that_ host, and skips with a sentence if the two
  cannot be reconciled rather than failing with Chromium's message about registrable domain suffixes.
- **`shell.spec.ts` → "finds a source on a shelf by author and year" needs a plugin _service_, and
  the suite does not start one.** `playwright.config.ts`'s `webServer` list is four entries — plugin
  origin, API, client, render — and none of the seven plugin services. So that spec passes when a
  full `npm run dev` stack happens to be up and fails on a clean checkout. Found while chasing it as
  a suspected regression, and confirmed the other way round: with everything else running, killing
  4314 alone makes it fail and restarting it makes it pass. Nothing to do with the search work it
  belongs to, and not fixed here — starting one service would be arbitrary and starting all seven is
  its own piece of work (they need their tokens in `.env`, see [ADR 0010](adr/0010-accounts-secrets-and-plugin-services.md)).

**2026-08-25, last: three migrations become one again.**

- **`packages/server/drizzle` is one file**, as it was on 2026-08-24 before instance settings and the
  trigram index arrived: `0000_init.sql`, regenerated from `schema.ts`, with **two** hand-written
  pieces now — the tail carrying the `COLLATE "C"` statements, and a new **head** carrying
  `create extension if not exists pg_trgm`, which has to come before the `gin_trgm_ops` index and
  which drizzle-kit will neither generate nor miss. Both have to be re-added if the baseline is
  regenerated again, and both say so in the file.
- **Proved the same way as last time, and more of it.** The baseline was applied to an empty database
  and compared against the live one through `information_schema` rather than `pg_dump` alone, because
  a dump differs by column order wherever a table once gained a column: **277 columns, 80 indexes and
  73 constraints, identical**, collation included.
- **The dev ledger was rewritten again**: `drizzle.__drizzle_migrations` holds one row, the new
  baseline's hash and its journal `when`. `db:migrate` is a no-op against the live database and the
  schema is byte-identical afterwards.

**2026-08-25, earlier: the palette answers what you are typing, and forgives how you typed it.**

- **Enter opens the first result** (`client`). It opened the full search page instead: `Search
everything for “…”` is in the list for every non-empty term, so the first keystroke — which narrows
  the commands to nothing — left it the only option, and every hit that arrived afterwards appeared
  above a highlight that had no reason to move. The first row wins on every change now.
- **The word the caret is in matches as a prefix** (ADR 0066, `@note/search-sql`). `simple` matches
  whole tokens, so `quok` found no quokka. The rest of the query is still websearch's, so phrases,
  `or` and `-` are untouched. Shared with the desktop's PGlite index, which ADR 0061 had deliberately
  made stricter for parity.
- **A typo is corrected, and the query is never loosened** (ADR 0067). The all-words-prefix second
  attempt lasted a day and is gone — it read as the box ignoring what you typed. `pg_trgm` replaces
  it: when the text query answers nothing at all, one pass asks which **titles** resemble what was
  typed, at 0.45, measured against ~8 800 real ones. `documnet` finds the documents, `xylophone`
  finds nothing. Never instead of an exact answer, never under four characters, and never for a query
  holding a phrase, an exclusion or an operator.
  **`create extension pg_trgm` is in the hand-written head of `0000_init.sql`** — trusted from Postgres 13, so the
  database owner creates it; an older Postgres needs that one statement run as a superuser first. The
  desktop compiles the extension into PGlite at construction and its schema version is bumped, so an
  older checkpoint is rebuilt rather than raising.

**Still not forgiven: a transposition in the middle of a long word.** `attnetion` scores 0.43 against
`Attention Is All You Need` — four trigrams destroyed at once — and the threshold that would catch it
makes every other query worse. Measured, written down in ADR 0067, not tuned away.

**2026-08-25, earlier: the palette scrolls, and reaching out is a decision somebody makes.**

- **The palette is anchored and it scrolls** (`client`, `ui`). Two reports, one cause each. It could
  not be scrolled because it had no _scroller_: `max-h-[70vh]` on a shrink-wrapping dialog leaves
  every height in the chain `auto`, so reka's viewport (`height: 100%`) resolved against nothing
  definite and took its content's height — 1123px inside a 555px box, the rest clipped away by the
  dialog's own `overflow-hidden`. `.scroll-area-bounded` (in `@note/ui/base.css`, beside
  `.scroll-area-fill`) bounds the viewport in `vh`, which is definite where `100%` is not. And it
  jumped because a dialog is centred: it now grows downwards from `top-[12vh]`, so the input stays
  where the reader put their hands.
- **Upstream search is off until an administrator turns it on** (ADR 0065). One row,
  `instance_settings.upstream_search`, default `false`, under Settings → Admin → This instance. Every
  other search is answered by this instance; that one puts search terms on a third party's server with
  credentials we hold. Enforced in `UpstreamSearchService.search`, which is the one method the route
  and the agent's `search_upstream` both go through, and checked before the ACL is — a refused search
  never resolves the container. The panel reads the policy rather than inferring it from the 403,
  because "could not reach the mail server" is false and a reader would act on it.
  **`instance_settings` is the one row a test suite cannot hide behind its prefix**: exactly one
  server suite (`accounts.integration`) and one e2e file (`shell.spec`) turn it on, and both put it
  back. Anything else that needs it must be written knowing they exist.

**2026-08-25, earlier: four reports about surfaces — a face, a mark, a scrollbar.**

- **One sender, one face** (`mail`). A hit the mail server answers with carried a single string for
  its sender, the display name, and the row put it in `from` — the field that means the address. So
  `initialsOf` read "Bob Fischer" as an address and took `B` off its local part, and `avatarColours`
  hashed the name rather than the address: `B` on pink beside `BF` on green, for one person, in one
  list. `upstreamHitSchema.byId` carries the address now and `senderOf` builds the shape a mirrored
  mail has, so the two agree by construction.
- **Every piece of an entry that crosses a week is lit** (`calendar`). The month draws a run as one
  bar per week; the mark went on whichever `querySelector` returned first.
- **A document scrolls in a `ScrollArea`** (`document`, `editor-document`). CodeMirror was CLAUDE.md
  §3's headline exception and is not one any more: `note-outer-scroll` makes the editor as tall as
  its text and hands the scrolling to the component every other surface uses. Measured on 1500 lines
  in a 460px pane — 39 line elements rendered, caret still followed, `reveal` still centred. The
  rendered read-only document gets a scroller it never had, and a horizontal bar for a table that
  will not shrink. Composers keep their own, and the reason is written down.

**Found and not fixed: a mail is not findable by who sent it.** The index body of a `mail-message` is
its markdown, so "bob" matches only the mails that say "bob" in the text. That is why the search panel
keeps offering mails from the server that are **already mirrored** — the local half of the query never
returns them, so ADR 0062's `already` cannot dedupe them, and the row says "the mail server" about a
mail that is sitting in the folder behind it. The headers are in `container.config`, which nothing
indexes. The fix is a spec-level decision, because the platform deliberately does not know that mail
exists: either a `mail-message` declares `toText` and answers from its service (which needs care —
the service would be asked for text it can only get by asking the platform back), or the index grows a
third field a plugin can fill.

**2026-08-25: the mark on a found appointment, and a shortcut that costs nothing.**

- **A found entry is lit, not outlined.** The mark was `box-shadow: 0 0 0 2px var(--ring)`, which on
  an appointment _with a duration_ — a filled near-black block in the week — was invisible at the
  size a chip is drawn, and around an all-day chip in the month read as a text field somebody had
  clicked into. It is `box-shadow: inset 0 0 0 100vmax` of the brand at 45% now: an inset shadow
  paints over the chip's own background and under its text, so one rule lights a bar that has a
  colour and one that has none. Same idea as the wash a chat message gets on arrival.
- **Every chip had square corners**, marked or not. `chipClass` built them as `rounded-l-${RADIUS}`
  and Tailwind scans source text rather than running the file, so the rule was never emitted and the
  template asked for a class that did not exist. Both corners are written out; the marked-chip rule
  no longer forces `border-radius: inherit` either, which had squared off whatever it marked.
  `packages/plugins/calendar/test/chip.test.ts` asserts the invariant — every utility `chipClass`
  can return appears verbatim in the file that returns it — because nothing else can catch this.
- **Double-tap Shift opens the palette** (IntelliJ's Search Everywhere; Note.md §6.1 updated).
  `Mod+K` is unchanged and is still the chord the palette advertises. The tap was the agent's, and it
  cannot be both — shell bindings beat every plugin's — so the agent is `Alt+A` now, with its corner
  button untouched.

Verified in a browser on the reporting instance, month and week, timed and all-day; the e2e reads the
computed shadow inside one `evaluate`, because the mark is two seconds long and a locator assertion
that catches it by luck is a flake either way.

**2026-08-25: a result row for an appointment, and three rows that were drawn wrong.**

Four reports against the rows ADR 0064 had just rebuilt, and the calendar was three of them.

- **A calendar now captures its subtree** (`openCapture: true`, ADR 0060). Its entries are
  containers, so a hit on one opened the appointment alone in a tab — a date with no week around it —
  and `reveal`, which moves the calendar to the day, could only ever be reached from a `Ctrl+F`
  _inside_ the calendar. The comment in `lib/reveal.ts` named this exact failure and stopped one line
  short of declaring the fix.
- **An event draws its own row** (`CalendarHitRow.vue`), shaped like `EventEmbed`: the date block, the
  title, and the when spelled out. The index writes an event's _title_ into `search_document` and
  nothing else, so the fields are fetched — one batched request per page of rows, the same
  `batchLoader` mail and chat use.
- **`… / Work calendar / 2026 / August` is gone twice over.** The periods are this plugin's own
  shelving and the row filters them out; and `hitLocation` no longer spends an ellipsis to hide a
  single level, because "… /" is a segment wide and concealing one folder reads as "this is buried
  somewhere" when it is one below Home.
- **The mail avatar was an ellipse.** `MailAvatar` is a flex item in the search row and had no
  `shrink-0`: 18px wide in a 28px box, initials squeezed into it, whenever the subject beside it was
  long. In the list's grid it never showed, because a grid item is placed rather than flexed.
- **The chat and mail rows did not fill the row.** `.chat-hit-body` / `.mail-hit-body` were
  `flex: 0 1 auto`, so a short message left the column hugging the avatar in the left third of a 646px
  panel and the `margin-left: auto` under the timestamp pushed it to the far edge of _that_. Both
  statements the head line makes — ellipse the location, park the time on the right — are about the
  width of the panel, and neither was true until the body had it.

Measured in a browser on the reporting instance: the body is 614 of 646px, the avatar is 28×28, and a
`Team-Meeting` search reads `10 AUG | Team-Meeting · Work calendar / Mon, Aug 10, 2026, 10:00–11:00 ·
Raum 1.204` in the palette and drops `Work calendar` inside the calendar. `e2e/shell.spec.ts` →
"moves a calendar to the day an entry is on" now covers the palette half as well.

**2026-08-25: a result row says what the reader cannot already see** (ADR 0064).

One shape for every hit in all three lists — the palette, the start page and a container's own panel —
and it is **two lines: where it is, and what matched**. The first line is optional, and that is the
whole of the change: the shell computes a `HitLocation` per row (`components/search/location.ts`) by
subtracting from the hit's ancestry everything at or above the container being searched, and
everything above the container a click would open (ADR 0060). What is left is handed to the row. A
plugin cannot do this arithmetic — it has neither the list's scope nor the capture rule — which is why
`renderHit` now gets `location` beside `hit` and `ctx`.

What that looks like, all from the same hit:

- a chat message reads `Anna · Rocket.Chat / backlog` in the palette, `Anna · backlog` inside the
  server, and `Anna` with `#backlog` on screen beside it;
- a document reads `Migration plan · Home / Projects / Platform rewrite` in the palette,
  `Migration plan · Platform rewrite` under `Projects`, and — for find-in-view — **nothing**: no name,
  no path, no icon, just the quoted line;
- `Match 1`, `Match 2`, `Match 3` are gone. A heading whose content is that a list is a list, above
  the only thing on the row worth reading, in the one container whose name is on the tab. A provider
  that _can_ name a position still should: the PDF says `Page 4`, the table says `Owner · row 1`.

**The third subtraction is the plugin's.** A chat server is one container holding every room, so the
shell sees a search of the whole server whether or not a room is open beside the panel. `ctx.view.ref`
gives a row the same ref the view keeps its selection in, so the chat row drops the open room and the
mail row drops the open mailbox — one level below where a scope can reach. The two lists that stand
nowhere have no `view` on their context and skip it.

Two smaller things fell out of it. The chat row no longer types `#` in front of a room: a direct
message is a `rocketchat-channel` too, so the list read `#Nik`, `#Anna Meier`. And a mail row is two
lines rather than three — subject and quote share the second, the way every mail list writes them.

Verified on the instance that reported it, both ways round: with `#backlog` open its rows are unnamed
while the DMs beside them still say `Nik` and `Anna Meier`; switch to `#general` and `backlog` comes
back. `e2e/shell.spec.ts` → "says where a hit is in the palette, and stops saying it inside the
container" holds the claim with `probe-nest`, which is the only fixture that captures without needing
somebody else's server.

**Still open, unchanged:** a channel's `topic` is not searchable — see the entry below.

**A pre-existing flake, not this work:** `e2e/containers.spec.ts` → "walks by typing a path" fails in
a full-suite run on a loaded machine and passes alone or in a smaller group. Confirmed by stashing
this change and running the full suite again: it fails identically without it. The test's own comment
predicts this — typing a path is a search per keystroke, and the second `/` commits nothing while the
index is behind.

---

**2026-08-25: the fix that looked applied and did nothing.**

`textSummarisesChildren` (above) was reported still broken: searching `test` returned the `backlog`
channel _and_ every message in it. Both halves of that were true, and neither was the rule being
wrong.

**The rows were stale.** The index self-heals in one direction only. `search_document.updated_at` is
written as the container's own, so a row _older_ than the thing it describes is one left join away —
a rename the hook missed, a container that predates the index. A row that is a perfectly current
answer to a question the platform has since stopped asking is invisible to that test, and always will
be. Every chat room indexed before the rule kept its transcript body for ever, while rooms created
afterwards were clean: the worst of both, and impossible to see from the code. `npm run -w @note/server
reindex [types...]` queues the ordinary index job for each container and lets the server do the work
through the path a rename takes.

**And the rule was written the wrong way round.** It asked the plugin's service for the transcript and
_then_ discarded it. The chat service answers that by walking two hundred children and fetching each
one's text through the API — so re-indexing thirty rooms was thousands of requests for an answer
nobody wanted. It tripped the rate limiter, timed the service out, and `body()` caught the failure and
left every row exactly as it was. The first reindex changed nothing at all.

A walk now carries whether it is producing an index row, and a summarising type is **not asked**: the
title is the row. The read path is untouched — the agent, `read_container` and export still get the
transcript, which is a different question asked by a different caller. Measured afterwards on the
instance that reported it: `test` returns twenty messages and no channels, and `backlog` and `general`
are still found by their own names.

### Two fields that were not fields

The container panel's search box used the shared `Input` and then removed its border, its shadow and
its focus ring, sitting inside the panel's own bordered header — so what was on screen was a bar with
a caret in it. The start page did the reverse: a bare `<input>` inside a box that hand-rolled `Input`'s
border, shadow and ring, which is a second answer to what a field looks like and drifts from the first
the moment either is touched. Both are the component now, at the size each wants, icon inside.

### Still open

A channel's **topic** is no longer searchable. It used to be, incidentally, by being a line of the
transcript body. Indexing it deliberately means the indexer knowing which `config` fields describe a
container, which it currently cannot: `SearchService` has no type registry, and the projection that
does have one feeds the agent as well. It is worth doing and it is not done.

---

**2026-08-25, later still: four reports about the search panel, and the premise was wrong.**

The panel had grown a second section headed "Only on Rocket.Chat", and a reader asked what it meant.
Fair question — Note has a server, everything above the heading came from it — but the answer that
mattered was not the wording. **The rows under that heading were mostly already in Note.**

A mirror's upstream is asked a question about _its_ world and answers about all of it: `chat.search`
has no idea which of the messages it returns Note holds a copy of, and nothing ever checked. The
upstream half is sorted newest-first, and the newest messages are precisely the ones the mirror
already has — so the top of "Only on Rocket.Chat" was systematically rows that were here, and clicking
one opened it instantly. It stayed listed as an import after being imported, too, because importing a
message changes nothing the next `chat.search` can see. The protocol has had a field for this since
ADR 0062 — `upstreamHitSchema.containerId`, "present means the hit opens like any other" — and no
service ever filled it in.

`ContainerSearchRequest.already` now hands the upstream what the index has already answered, and each
plugin drops what it recognises by its own notion of identity: a RocketChat message id, a
`Message-ID`, a MediaWiki page id. Mail's `Message-ID` rides along in the locator, free — the IMAP
envelope the hit was built from already carried it — and it is the only identifier both sides have, a
mirrored mail's container knowing it and not knowing which mailbox it was found in.

**And then the sections went.** They existed to explain the duplication; with the duplication gone
they labelled a distinction nobody can act on, since clicking either kind opens the thing. One list.
The notes about what the server could not answer stay, and name it.

### A container is not a hit for words it never said

The same reader: "it does not make sense to search containers like a chat directly, clicking on a
result is not helpful at all". Measured — a word spoken **once**, in **one** message, returned two
hits: the message, and the room, whose snippet was a piece of transcript that did not contain the
search term at all.

`toText` answers two questions that want opposite things. The agent asking "what is in this room"
wants the transcript. The index wants nothing of the sort, because every word of it is already indexed
under the message that said it. The platform already knew this about _listings_ — `projectForIndex`'s
`children` source is deliberately not indexed, and the comment there says why — and had no way for a
type whose text is not a listing to say the same thing.

`textSummarisesChildren` in the manifest is that. Seven types declare it: a chat server, a section, a
channel; a mail account, a folder, a thread; a library. **Indexing only** — the projection is
unchanged, so the agent, `read_container` and export still get the transcript, and the container is
still findable by its own name, which is the title row and was never in question. One word, one hit,
verified against the running stack.

### The same message, drawn the same way, everywhere

Third report: chat results "look way worse" in the global search. They did. `renderHit` (ADR 0059) was
honoured in a container's search panel and nowhere else, because a plugin row is handed a `ctx` and
only the panel had one — the mounted instance of the container being searched. The palette and the
start page search everything and stand in no container.

`HitRowContext` is a container's context **or** the declaring plugin's own. Both carry what a row
actually uses; a row wanting the _searched_ container narrows with `"container" in ctx` and has an
answer for when it is not there. The chat row's answer is initials, which is what it already drew
whenever the panel was on a room rather than on the server.

### What was checked, and one test that was not

Every new assertion was verified by putting the bug back. Two of them only became real that way:

- the deduplication fixture built its duplicate _out of_ `already`, so removing `already` removed the
  duplicate and the test passed against its own bug;
- an index test was written against `probe-nest`, which has no backend service — so the server never
  asks it for text at all, the body already falls back to a listing, and the flag under test did
  nothing. It passed with the rule switched off. The manifest test now refuses that declaration on a
  plugin with no service, which is the general form of the mistake.

`packages/server/test/manifests.test.ts` pins the seven types; `e2e/shell.spec.ts` covers the
deduplication and the palette's plugin row. Suite: 76 passed, 9 skipped.

---

**2026-08-25, later still: arriving somewhere is a thing that takes time.** Four reports about the
search panel, three of which turned out to be the same fault seen from different containers: every
view had written its own version of "go there and mark it", and none of them survived a page that was
still loading.

`@note/ui/lib/reveal.ts` is now the one version, and it is three functions.

- **`centreIn`** — the arithmetic. Mail worked this out first and the comment above it says why:
  `element.scrollIntoView()` scrolls _every_ scroller between the element and the document, through
  the shadow root and out into the shell's panes, so bringing a chat message into view slid the whole
  page under the tab strip. Chat, the calendar and the PDF viewer were all still calling it. They move
  one viewport now — their own.
- **`revealIn`** — the same, repeated until the target stops moving. It re-asks for the element each
  frame (a row that has not been drawn yet is simply not found, so waiting and finding are one thing),
  re-centres whenever it drifts, and gives up the instant the reader wheels, touches or drags. A newer
  reveal retires the older one, because two loops on one scroller each undo the other every frame —
  which is what spam-clicking a result list does.
- **`restartAnimations` / `flash`** — a mark that can be re-lit. A CSS animation runs when the
  attribute driving it appears, so clicking the same result twice changed nothing in the DOM and read
  as a dropped click. These rewind the animation instead, mid-fade, as often as anybody clicks.

### The waiting is the hard part, and stillness is not the signal

The first version watched for the target to hold still for 400ms and called that arrival. On a
throttled link a document of sixteen embedded drawings landed **centred**, ran out of patience at
430ms while the embeds' data was still in flight, and then drifted **248px** as they all mounted 70ms
later. Stillness cannot tell "everything has finished" from "nothing has started yet".

So there is a floor — `atLeast`, 1.5s — before quiet is allowed to mean anything, a growing
`scrollHeight` counts as movement wherever in the page it happens, and the hard cap is 10s rather than
a target. Measured on the same document afterwards: dead centre, held while the content grew from
2611px to 3313px, for the full ten seconds. Without the loop at all it was 355px out.

### A thread was opened with the wrong id

RocketChat keeps a thread's replies out of the channel entirely, so revealing one means opening the
thread panel on the message that started it. `revealMessage` wrote `entry.info.threadId` into
`threadOf` — but that is RocketChat's _message_ id, and `threadOf` holds a **container** id, which is
what `openThread` writes and what `threadParent` looks rows up by. So the panel never opened, the
reply was never drawn, and every search hit on a threaded message fell through to opening it alone in
a tab: one line of chat with no thread around it, which is the exact failure capture exists to prevent
(ADR 0060).

### "On the server" was a question, not a label

The heading over the upstream half of a mirrored container's results (ADR 0062) said "On the server",
and the first person to meet it asked what it meant — fairly: Note has a server, everything above the
heading came from it, and nothing said otherwise. `searchUpstream` may now return a `source`, and the
heading names the system: **"Only on Rocket.Chat"**, "the mail server", "the wiki". The local half got
a heading too — **"In Note"** — so the pair reads as a comparison rather than an announcement, and it
appears only when there is a second section to contrast with. The three notes underneath say the name
as well.

`probe-nest` fabricates an upstream answer now, without a service. The two types that answer this in
earnest both need somebody else's server to exist before they say anything, so that section of the
panel had no browser test at all — not the headings, not the notes.

Covered by `packages/ui/test/reveal.test.ts` (18 cases: the arithmetic, the clamp, the settling, the
floor, the hand-over, the re-light) and two new e2e cases in `e2e/shell.spec.ts` — "separates what is
already in Note from what is only on the server it mirrors" and "opens a chat thread on the reply a
search found in it". Both e2e cases were checked by putting each bug back and watching them fail; the
re-light assertion had to be tightened first, because a _finished_ animation drops out of
`getAnimations()` and "there is no animation" was passing as "it went backwards".

---

**2026-08-25, later: every container type that has something to say answers its own `Ctrl+F`** —
phase 6 of `docs/proposals/search-in-every-container.md`, which finishes the feature the proposal
describes. Five more providers, two custom rows, filters in the panel, and an e2e case per type.

### The providers

Each of these is a place the index could only say "this container matched", because it holds one
`search_document` row per container.

- A **table** answers with the cell — “Owner · row 4”, named out of the grid's own header row where
  there is one — and clicking a hit puts the caret in that cell with the words selected. A cell is a
  `<textarea>` whether or not the table is editable, so the selection is something the browser
  already knows how to draw.
- A **drawing** answers with the element, and the reveal scrolls **and** selects: a canvas is two
  dimensions, and arriving at the right coordinates with nothing highlighted leaves you looking at
  shapes and guessing which one you were sent to.
- A **workflow** answers with the step. Its words are one line per node under a different `config`
  key per kind, so `nodeDetail` moved out of `graphToText` and is exported: the fields the agent reads
  a graph by are now the fields `Ctrl+F` searches, by construction rather than by two lists agreeing.
- A **calendar** gets **no provider**, deliberately — its entries are containers, so the index
  answers "what matches" better than this plugin could. What it could not do is the going, so the
  calendar now moves to the day and flashes the entry. A hit on the _notes under_ an appointment
  (ADR 0024) resolves to the appointment.
- A **library** replaces the index's answer with a better-shaped one. A bibliography is searched by
  author and year together, by the key somebody types into a citation, and by DOI.

**The DOI was not searchable at all.** It is not on any citation line and was not in a row's
haystack, so pasting the identifier of a paper you own found nothing — in the panel _and_ in the
shelf's own filter box, which share one `matches` now.

### Rows that look like what they are

`renderHit` for `mail-message` and `rocketchat-message`, which is the half of the original request
about results in RocketChat not being rendered the way results in a document are. A chat message's
title _is_ its own first line, so the shell's row printed it twice and left out who said it; a mail's
row left out the sender, which is very often the thing being searched for.

Three things had to exist first, and each is worth knowing about:

- **`GET /api/containers/batch`**, the same shape and the same argument as the batched body read that
  already existed for transcripts. A hit carries no author — the index has no idea what one is — so a
  row reads its container, and twenty rows would be twenty round trips. `batchLoader` in `@note/ui`
  collects a tick's worth and asks once, on a **microtask**: everything mounted in one tick has queued
  by the time it runs, and a longer window makes a list flash its rows in twice.
- **The snippet renderer, shared.** `parseSnippet` and the component that rebuilds `<mark>` as
  elements are `@note/ui`'s now and the shell re-exports them. The rule about never handing a snippet
  to `v-html` has to hold inside a plugin bundle too, and a rule that exists twice holds in one place.
- **The highlight, in `base.css`.** The marks came out **browser yellow** in plugin rows: the Tailwind
  utilities were compiled into the shell's stylesheet and into no plugin's, so the same word had two
  colours depending on which plugin drew the row.

Upstream hits carry their sender and time in the locator now (ADR 0062), because the message they
name has no container here to read one from — without it they drew an empty circle beside local rows
that had a face.

### Filters, and where they mean nothing

Type and date, drawn by the palette's own `SearchFilters`. No "Inside" pill: the panel _is_ the
inside. No pills at all where the container answers its own search — a document's find-in-view is
handed a query and a limit, and three controls that quietly do nothing are worse than none, because a
filter that is ignored makes a result list look like a smaller answer rather than a different
question.

The one that needed a decision: **the same filter has to mean the same thing on both halves of the
list.** A mirror's panel appends what the server has, and that half never goes through the index. The
type filter is applied to it client-side, where a hit's own type is known exactly. The date filter
cannot be — `from`/`to` narrow by when the copy _here_ last changed, and a mail on somebody's server
has no copy here — so the server is not asked at all and the panel says so.

The panel's width was already remembered across sessions in localStorage, beside the sidebar's
arrangement, which is where this project keeps that kind of thing.

### What is not covered

**The drawing and the workflow have no e2e.** Both have unit tests over the finding and both were
verified in a browser; their fixtures are a canvas and a node graph, and a flaky test about dragging
is worse than an honest gap. They are the two rows missing from "a case per container type".

**A `mediawiki-site` still has no panel.** It is `structural` — a click expands it and there is no
pane to press `Ctrl+F` in — so the wiki's upstream search lives on a _page_ instead (phase 5). Every
structural type is in the same position; it is the one place where "search in every container" is
still a claim about every container you can _open_.

### Verified

In a browser, all of it: "berlin" selects the word inside the cell, "reconcile" centres and selects
the element on the canvas, "urgent" rings the step, "semesterbeginn" moves August to September, "crdt"
opens the paper whose _keywords_ matched, and a chat search shows faces and names on both sides of the
"on the server" divider. Four new e2e cases pass, `73 passed / 9 skipped / 1 failed` for the suite —
the one failure being the PDF export whose render service fetches the dead client on 4242.

**2026-08-25: a mirror can be asked what it has not fetched** (ADR 0062, ADR 0063) — phase 5 of
`docs/proposals/search-in-every-container.md`, and the half of requirement 1 that the index could
never answer. `Ctrl+F` in a mail account, a chat server or a wiki page now asks the platform's index
first, as it always did, and then appends what the **system itself** has under a heading that says
**On the server**. A result there is not a container; clicking one fetches it, files it through the
mirror's own writer, and shows it where it now lives.

The mirrors are bounded on purpose (§7.7 — there is never a sync-all path), so "search my mail"
answered with _some_ of somebody's mail and said nothing about the rest. That is what this closes.

### Two doors, not one

`POST /api/containers/:id/search` and `.../mirror`, modelled line for line on ADR 0036's projection
door: the browser cannot reach an external origin, the credentials belong to the plugin's service, so
the platform checks the permission and forwards. They are two because folding them together would
make **typing into a search box file mail into the tree** — and their permissions differ for the same
reason: `view` to search, **`edit` to mirror**. A test fails when that check is removed.

The platform never reads a hit's `locator`. What a mailbox and a uid mean is the mail plugin's
business, exactly as `ContainerSearchHit.locator` already was.

### Three upstreams, three different shapes

- **Mail** — IMAP `SEARCH`, eight mailboxes at most, inbox/sent/archive first and junk/trash last.
  **Envelopes only**: a subject, a sender, a date. Fetching every candidate's source to quote from is
  what turns one search into megabytes over somebody else's connection, so the snippet marks the
  subject where the words are in it and is **empty where they are not** — the subject repeated as
  though it were the match is not an honest snippet.
- **RocketChat** — `chat.search`, which is per room: there is no endpoint that spans the rooms an
  account is in. So searching a server is a request per room, twelve of them, most recently spoken in
  first, four at a time. The bound started at eight and was raised because of what it cost when it
  bit: "deploy" searched an account of twelve rooms, missed `#deployments`, and that reads as a broken
  search rather than a bounded one. Twelve, four at a time, is 167 ms end to end.
- **MediaWiki** — `list=search`, one request for the whole namespace. The cheapest of the three and
  the one that adds the most, because a wiki's mirror is a window over pages somebody opened. The
  snippet is the wiki's own highlighted extract — it knows its own stems — translated to the one tag
  a snippet may carry.

### The things that were easy to get wrong

**A chat hit from 2023 must not move the room's cursor.** How far back a room has been read is derived
from the oldest message stored, so a message filed by clicking a search result would step that cursor
over three years and scrolling up would silently skip all of it. Mirrored-by-search messages carry
`viaSearch` and are excluded from that calculation. There is a test that asserts the cursor stays
where paging left it.

**Somebody else's HTML.** MediaWiki answers with markup: the marks become bytes no wiki text can
contain, every remaining tag is dropped, what is left is escaped, and only then do the marks come
back. A page about `<script>` arrives as the word.

**A redirect is a page with a title that matched.** The wiki's search returns them; this mirror
deliberately never stores one as a container. Clicking one follows it, once, to the page it points at
— which is what somebody who searched "Wiki" and clicked it meant.

**No dedupe between the index and upstream.** A mail can honestly appear on both sides, and two
identical rows with nothing between them read as a bug. The heading is the answer: above it is here,
below it is there, and both are true.

### Where it is reachable, and where it is not

`searchUpstream` sits on mail accounts and folders, on chat servers, sections and rooms, and on wiki
**pages** as well as sites. The page is there because a `mediawiki-site` is `structural` — a click
expands it, there is no pane, and therefore no `Ctrl+F`. Searching the whole wiki from a page is a
scope jump, and the **On the server** label is what makes it legible. A site gets its own panel the day
a site is something you can open, which is phase 6's business.

### The assistant, and one corrected sentence

`search_upstream` and `mirror_upstream` are agent operations, so "find the mail about the export
pipeline" no longer answers "there is none" when the mail is older than the window. ADR 0062 had
classified the search 🟢 `read`; **ADR 0063 corrects that to 🔵**, a bounded pull that spends one of
the turn's eight. It is right about what it changes and wrong about what it is: a call that reaches a
wiki or somebody's chat spends an API budget that is not ours, appears in somebody else's logs, and
can get an account rate-limited. The general rule is now stated once — 🟢 is for reads that cannot
reach outside the deployment.

Still no push, and a test asserts the file contains exactly those two operations.

### Verified

Against the dev RocketChat and MediaWiki, not only against fakes: a message posted to a channel the
tree had never seen was found upstream, filed into a room that was created for it, and resolved to the
same container when clicked twice; a redirect hit opened the page behind it; both doors answer 404
once the thing is gone and 400 on a container with no upstream. In a browser, clicking a chat hit
under **On the server** opened `#deployments` inside the same client — one tab, the transcript scrolled
to the message — and clicking a wiki hit opened the page it fetched.

### The dev stack rotted mid-session, again

The supervisor had been reaped before this session started, so the plugin watch-builds were dead, the
log was frozen and the survivors were writing to a closed pipe. Editing a service killed it — mail,
chat and wiki were all down before anything was verified, and editing the server killed the API
mid-session. The three services and the API were restarted detached; the **client on 4242 stays dead**
and a second Vite on 4243 stood in for it. That is also the one e2e failure below.

`68 passed` of the full suite, `9 skipped`, `1 failed`: the PDF export test, whose render service
fetches `http://localhost:4242` — the dead client, not the change. A second failure on the first run
(a 1 s bound on a socket notification) passed alone.

**2026-08-24, later still: the local copy is a database** (ADR 0061) — phase 4 of
`docs/proposals/search-in-every-container.md`, and the end of ADR 0044 in fact as well as on paper.
The desktop app now holds a PGlite database — Postgres compiled to WebAssembly — in memory,
checkpointed to disk as one sealed dump. **The index is alive at launch** instead of being rebuilt in
`:memory:` on the first search of every session, which was impossible in principle before: an FTS
index over sealed values is not an index.

- `packages/desktop/src/store/database.ts` opens the checkpoint or an empty database, and **is not
  awaited on the launch path** — every query waits for it instead. Reading a checkpoint back is about
  a quarter of a second and a cold boot over a second; neither is time a window should spend not
  existing.
- `projection.ts` harvests the response cache into `container` and `search_document` rows. Two ways
  in, and both are needed: a sweep when the database came up empty, and a trickle from the proxy as
  each response is stored, so the index is current rather than as current as the last sweep. The body
  comes from the CRDT peer and is written by a separate path, so a listing arriving cannot wipe text
  a document put there.
- Offline now honours **`container`, `type`, `from` and `to`**, returns a real **path** (walked up
  `parent_id`, as much of the tree as this machine holds), and ranks with `ts_rank_cd` — the
  platform's own, so a result list does not reorder itself when the network comes back. The container
  search panel's offline refusal is gone; what stays is the "this machine" label beside the count.

### Measured, not assumed

`dumpDataDir()` gzips by default: 4.6 MB for 2000 rows against 41 MB raw, ~300 ms to write and
**255 ms to load back** against 1217 ms for a cold boot. PGlite's assets are 9.7 MB of wasm and
6.1 MB of data, `asarUnpack`ed — its Node loader hands a `file:` URL to `readFileSync`, and Electron's
asar shim is reliable for string paths and much less so for URL objects. **Not verified in a packaged
app:** this machine cannot start Electron, so that is a removed risk rather than an observed fix.

### Two things given up on purpose

**Prefix matching offline.** FTS5 was handed a trailing `*`, so "migra" found "migration". The
platform's `simple` configuration matches whole tokens and never did — offline was quietly the _more_
forgiving of the two, which meant the same query gave different answers depending on the network.
There is a test asserting the new behaviour rather than an omission where the old one was.

**One shared query.** ADR 0061 said the SQL would be extracted so both sides share one; `@note/search-sql`
shares the _fragments_ that can diverge silently — the text search configuration, the `setweight`
weights, the `ts_headline` options, the HTML escaping — and each side composes its own query. The
server's is a multi-round scan because its ACL filter removes rows _after_ ranking; the desktop has one
user and nothing to filter. A common builder would have had an ACL-shaped hole in it used by one caller.

### An e2e failure that was mine, from phase 2

`files.spec.ts` → "finds the text inside the uploaded PDF" started failing. It was not phase 4 — it
failed with the changes stashed — and it was not flaky either. **Three specs were using the word
`zibblefrump`**, which `files.spec.ts` owns because the word is baked into the bytes of a PDF fixture.
Phase 2's find-in-view test typed it three times into a document; `ts_rank_cd` put every one of those
above the PDF's single occurrence, and once enough had accumulated the PDF fell off the first page of
its own assertion. The other two specs have their own words now (`Zibblescope`, `zibblewhirl`), and
nine leftovers were cleared through the API.

Worth keeping: **a nonsense word in an e2e fixture is global state.** It goes into the platform's index
and stays there, so two specs using one word compete, and which wins is decided by how many runs have
accumulated. Scoped searches do not need the word to be unique; the index does.

**2026-08-24, later still: mail captures its subtree, and capture finally has an e2e** — phase 3b of
`docs/proposals/search-in-every-container.md`. A mail found from the palette opens the **client**: one
tab, the folder on the rail, the conversation beside the list, and the mail that matched expanded
inside it. Verified in a browser against the mirrored `Alice (GreenMail)` account — searching
"release" and clicking the hit lands on the first message of "Rewriting the export pipeline", which is
the one the thread would otherwise have left collapsed.

- `openCapture: true` on `mail-account` and on nothing below it. `mail-folder` and `mail-thread`
  implement `reveal` without capturing, because a panel attached to _them_ needs one either way.
- `targetOf` in `packages/plugins/mail/src/lib/navigators.ts` reads folder, row and message out of
  the hit's ancestry, so revealing costs no request at all. `false` for a folder nested inside another
  one — it is not on the account's rail, and selecting its parent would be showing different mail and
  calling it the answer.
- Mail has **two** registries where RocketChat needs one. The account and a folder-as-a-tab are
  mounted instances with a `ContainerContext` to key on; the conversation in the reading pane is
  mounted by `ui.embed` and has a context of its own that nothing outside it holds, so it is reached
  by the container it draws — with a short-lived queue for the case where the account has just asked
  for a thread that is still three mounts from existing.

### The fixture that passed with the bug put back

Capture had no browser test, because the only two types that make the claim need somebody else's
server. `probe-nest` is the fixture that fixes that: a dev-only container type with children that
captures and says which child it was asked to show.

**Its first version was worthless.** `reveal` wrote `ctx.view.ref("revealed")` directly, which works
whether or not the plugin has mounted — so with the `nextTick` fix from phase 3 reverted, the test
still passed. It reaches the mounted component through a navigator now, exactly as mail and RocketChat
do, and without the fix it fails on the assertion that matters: two tabs instead of one, because
`reveal` answered `false` and the shell fell back to opening the hit on its own.

**2026-08-24, later still: a container can capture its subtree's search results** (ADR 0060) —
phase 3, less mail. A RocketChat message found from the palette now opens the **client**, with the
room selected and the message scrolled to, in one tab. Verified in a browser against the mirrored
`RocketChat (dev)` account: searching "flaky" and clicking `#1038` lands on `#1038` in `#backlog`.

- `openCapture` is a manifest flag, threaded through the server's descriptor and
  `GET /api/container-types`. Only `rocketchat-server` declares it. **`SearchHit.path` now carries
  `type`** as well as id and title, because resolving capture is a walk over the ancestry the hit
  already has and must not cost a request per ancestor.
- The palette, the start page and a container's own panel all go through one door,
  `openSearchHit` — which resolves capture, opens, then reveals.

### Three bugs found by running it, all of them ordering

1. **The queue fired before the plugin existed.** `ContainerHost` registers an instance _before_
   mounting the app, deliberately, so a plugin's `setup` can ask what is open — which means a waiter
   called synchronously runs before the plugin's component has registered anything. It now fires on
   `nextTick`. Symptom: the client opened with no room selected.
2. **`activeTabId` was `undefined` right after the open.** Capture is most useful from the palette,
   and the palette is most useful when nothing is open — so `openContainer` had to create a workspace
   first, and there was no active tab to name yet. The wait is keyed on the **container id** now, not
   the view key, which is the thing the caller actually knows.
3. **The transcript pulled itself back to the bottom.** A room opens pinned to its newest message and
   `stickToBottom` restores that on every event that might have moved it. `revealMessage` drops the
   pin, exactly as a reader scrolling away does, loads the bodies of the widened window _before_
   scrolling (nothing draws until its text is in hand, so rows were arriving above the target after
   the scroll), and re-asserts on the next frame. `jumpTo` shares the hazard and gets away with it
   because a quote is followed on a room that has already settled.

### Two deviations from ADR 0060, recorded rather than hidden

- It said capture would be honoured by `openContainer(id, { via: "search" })`. It is a separate
  function, `openSearchHit`, because resolution needs the hit's `path` and `openContainer` takes only
  an id. The semantics are the ADR's: capture on the search path and nowhere else.
- It said `packages/server/test/manifests.test.ts` would fail a type that captures without a
  `reveal`. **It cannot** — the server holds the manifest and has never seen a `ContainerTypeImpl`,
  which is browser code. The check lives in `packages/plugins/rocketchat/test/capture.test.ts`, where
  both halves are in scope, and belongs in each plugin that declares capture.

### Not done

**Mail does not capture yet.** Same shape as RocketChat — a message means a folder, a list and a
reading pane — and it is phase 3b in `PLAN.md`. There is also **no e2e for capture**: it needs a
capturing type with children, and the only one is RocketChat, which the suite has no server for.
Covered by unit tests for the rule and the queue, the manifest/impl test, and the browser check above.

Server tests **must be run with the dev stack stopped** — 8 failed with Postgres `53300` (too many
connections) and all 423 passed once it was down. The note about the mock stack applies to the dev
stack too.

Full e2e 69 passed / 9 skipped, on a warm stack; two tests flake against one that has just restarted.

---

**2026-08-24, later still: the PDF reader answers the shell's find panel, and the exemption list is
gone** — phase 2b, which closes phase 2 of `docs/proposals/search-in-every-container.md`. There is one
find bar in the product now, in every container type without exception.

- **`PdfViewer` lost about 90 lines**: the module-scope `readers` set, `addressed()` and the three
  DOM-walking helpers under it, the window `keydown` listener, `searchOpen`/`draft`/`step`, the find
  bar, the Find toolbar button and the `extracting` flag. What stayed is the half only a reader can
  do — extracting the text of pages pdf.js has not drawn, counting hits, and boxing the current one
  over the text layer. `lib/readers.ts` bridges it to the type, a `WeakMap` on the `ContainerContext`,
  the same shape the document plugin uses.
- **`addressed()` is worth a moment.** It answered "several readers are mounted, is this keystroke
  mine?" — a real question, correctly answered, that the shell was always better placed to answer
  because only the shell knows which pane has focus. It is gone rather than moved.
- **The seam gained one optional member: `emptyMessage`.** A PDF that is a scan has no text layer, so
  every search in it returns nothing, and "Nothing here matches" would have a reader conclude the
  words are not in the document rather than that the document has no words. The file type uses it
  twice: for a scan, and for a non-PDF file, which cannot be searched inside at all here.
- **`@note/ui/lib/snippet.ts` is new**, because two plugins now build the same escaped-and-marked
  snippet the server's `ts_headline` produces, and a plugin may never import another (§2.5).

### One thing that surprised me

`vue-tsc` does **not** catch a component used in a template whose import has been deleted. Removing
the find bar took the `Input` import with it, and the page-number field in the toolbar still used
`<Input>`; typecheck passed. ESLint did not flag it either. It was caught by reading the diff. Worth
knowing when deleting UI from a `.vue` file: grep the template for every symbol whose import goes.

Full e2e 69 passed / 9 skipped. Unit groups 747 across client, plugins and ui.

---

**2026-08-24, later still: a container type can answer its own `Ctrl+F`** — phase 2 of
`docs/proposals/search-in-every-container.md`, **less the PDF reader**, which still binds the chord
itself and is still on the exemption list in `lib/shell-bindings.ts`. Everything else of ADR 0059 is in.

- **`ContainerTypeImpl` gained three members**, all optional, each with a platform default:
  `search()`, `renderHit` and `reveal()` (`packages/plugin-api/src/search.ts`). The old
  `ContainerSearchHit` in `context.ts` — the return of `ctx.containers.search` — is **renamed
  `FoundContainer`**, because the new name belongs to the panel's row and the two are different
  things: one is always a whole container, the other may be a place inside one.
- **`state/container-instances.ts` is new, and is the first thing in the shell that holds a reference
  to a mounted plugin instance.** `reveal` has to be called on the instance that is _on screen_ —
  a document asked to show its eleventh match must scroll the editor somebody is looking at.
  `ContainerHost` registers after `prepare` and releases first thing in `teardown`; a leaked entry
  pins a whole Vue application and a CRDT subscription.
- **The panel's controller was rewritten** rather than reusing `createSearchController`. It holds
  `ContainerSearchHit` from either source, and the plugin path keeps its **iterator open between
  pages** — restarting it would make a mirror re-fetch everything it had already sent.
- **A plugin's row gets a shadow root per row** (`PluginHitRow.vue`). The cheaper design — one root
  for the list, adopting every contributing plugin's sheets — is what ADR 0059 rejects, and the
  probe plugin now proves why: it declares `renderHit`, its stylesheet is `* { color: red !important }`,
  and the e2e asserts the red reaches its own row and _nothing beside it_.
- **Documents answer find-in-view** (`plugins/document/src/lib/find.ts`). Literal, case-insensitive,
  over the **markdown source** — because CodeMirror is bound to the source, so an offset is something
  the editor can be told to scroll to; an offset into a projection has no map back. `NoteEditor` gained
  `select(from, to)`, and `lib/editors.ts` bridges impl to component with a `WeakMap` keyed on the
  `ContainerContext` itself, which the shell creates exactly one of per mounted instance.

### The bug the tests found, which would have shipped

The term watcher called `abandon()` as well as scheduling. Vue flushes a watcher on the microtask
queue, so `term.value = x` followed by a run put that abandon **inside the run's first `await`**: the
iterator was dropped after one hit and the request aborted. The panel showed the first result and
nothing else. `run` abandons at its own start now, where it can see which ticket it is superseding;
the cost is that a stale request lives for the length of the debounce, 180ms.

### Two things to know before touching this

- **The index does not match prefixes.** `websearch_to_tsquery` over the `simple` configuration, so
  "Zibble" finds neither "Zibbleprobe" nor "Zibbledoc". An e2e that wants two containers in one result
  set has to give them a shared **whole word**.
- **Do not chain `vitest` and `playwright` in one command.** Doing so was OOM-killed (exit 137) and
  took the dev stack with it — vitest's workers had not been reaped when eight Chromiums started.
  Separate commands, and `--workers=4` for the e2e run.

Full e2e 68 passed / 9 skipped. Unit groups 1077 across client, plugins, protocol, container-model,
editor-model and ui. `packages/server` was not run: nothing server-side changed.

---

**2026-08-24, later still: `Ctrl+F` works in every container** — phase 1 of
`docs/proposals/search-in-every-container.md`, which is the plan for the whole feature and the place to
read before touching any of it. Three ADRs were written first: 0059 (the seam), 0060 (capture),
0061 (the local copy becomes a PGlite database, superseding 0044).

**What is built is phase 1 and only phase 1.** Every container type has a working panel, over the
platform's index, scoped by `?container=` — which already walked the subtree server-side, so no server
code changed at all. What a plugin cannot do yet is any of the three things ADR 0059 promises it:
there is no `search()`, no `renderHit`, no `reveal()`. Those are phase 2.

- `state/container-search.ts` is a registry keyed by **view**, not by container and not by pane. It is
  its own registry rather than entries in a `ViewScope` because a search controller has a disposer;
  `forgetClosedTabs` in `state/layout.ts` calls `retainContainerSearches` beside `retainViews`.
- The panel lives inside the tab's own element in `EditorPane`, so it is hidden and made `inert` with
  the tab, and a tab switched away from comes back to the search it had. That element is now a flex
  **row** — the three bodies it can hold each gained `min-w-0 flex-1`.
- **`file` is exempt from the shell's `Mod+F`,** as a list in `lib/shell-bindings.ts`. It has to be a
  list there rather than a refusal in the plugin: `installKeybindings` listens on the capture phase, so
  a chord the shell claims never reaches a plugin at all, and `PdfViewer` still owns find-in-page for a
  document the index can only say "matched" about once. Verified in a browser — the reader's own bar
  opens and the shell's panel does not. The list goes when the file type becomes a provider (phase 6).
- **Offline the panel refuses**, because ADR 0044's store does not answer `container` and results from
  the whole instance under a narrower heading is the failure that ADR names. Removed by phase 4.
- `SearchHitRow` gained `stacked` and `relativeTo`. Both are about a 340px column and both were found
  by looking at it: side by side, two truncated spans made every table hit read `T… — Home / Projects /
…`, and every row repeated the path of the container being searched.

Covered by `packages/client/test/container-search.test.ts` (12 cases, the registry's bookkeeping) and
`e2e/shell.spec.ts` → "finds inside the container it is opened in, and nowhere else", which asserts the
count — one hit of two, the one under the open folder — and that a tab opened from a hit starts without
a panel while the folder's keeps its term.

Full e2e is 66 passed / 9 skipped. `packages/client` is 274, the plugin and protocol groups 791.
**`packages/server`'s group was not run**: nothing server-side changed, and a whole-repo `vitest` is
OOM-killed on this box and takes the dev stack with it.

---

**2026-08-24, later: the word "legacy" now appears once in the source, and it is pdf.js's.** The same
argument as the migrations above — nothing has ever run this code but the instance on this box, so a
shim for data written by an older build is a shim for data that does not exist. Each one was checked
against that database before it came out, not assumed dead.

- **The ADR 0056 promotion is gone** — `legacy()`, `legacyTitles`, the "Put it on the canvas" button in
  `NodeProperties`, `WorkflowView.promote`, `WorkflowGraphBinding.promote` and `withoutBinding`, about
  160 lines. It showed a container that had been picked in the properties panel before containers were
  boxes and offered to wire it in. **All 245 live graphs were read** — through `CrdtService` and
  `readGraph`, not by grepping SQL, because a graph is a Loro document — and not one has a
  UUID-valued binding. Container inputs come from a wire, full stop; `bindings` still carries the
  fixed values for non-container ports, which is a live feature and untouched.
- **The mail list's preview backfill is gone.** It opened a CRDT document per row whose
  `config.preview` was empty, forty at a time, on every visit to a folder — for messages mirrored
  before previews existed. All 22 mail messages have one. The mirror has written it since ADR 0033.
- **Two comments that had gone false**: `PluginViewHost` still called `chat` the agent's spelling
  after this morning's removal, and `ws/sync` explained a defensive read of `header.kind` as
  compatibility with an instance that predates tree documents. The read stays — a header is somebody
  else's string — but it is not about old instances.
- **Three names that described live behaviour as legacy** were reworded rather than removed:
  `humanOnly` is an _alias_ for `risk: "never"` and is used by four current manifests (mail,
  rocketchat, calendar), not a leftover — collapsing it would touch a §4.5 guardrail for cosmetics, so
  it stays; rocketchat's `legacy` test fixture is `unsectioned`, because moving a room into a section
  is what happens when a channel becomes a discussion, not only what happened once; a test's fake
  password hash lost the word.

**What stays, and is not legacy despite reading like it**: calendar's "File loose entries" (an entry
can still arrive unfiled from a caller that did not file — the agent, a drag), literature's
`fetchPdf` from the source menu (a paper typed in by hand has no PDF either), the search backlog for
containers that predate the index (it is the index's own catch-up path), and `pdfjs-dist/legacy/build`
(the library's name for its non-DOM entry point).

Verified in a browser, not only by tests: every node of a real workflow selected in turn — the
Containers section draws "Wired in from the canvas" for the wired ports and no promotion button — and
a fresh **Create container** step on a scratch workflow shows `Parent *` with "Drag a container from
the sidebar onto the canvas and wire it in here". The mail list draws its rows with their content
lines. No page errors in either. (A synthetic `MouseEvent` in a probe _does_ throw inside vue-flow —
d3-drag reads `event.view.document` — which is the probe's fault and not the app's; real pointer
clicks are clean.)

---

**2026-08-24: twenty-three migrations become one, and the backfills are gone.** Nothing has ever run
this schema except the dev instance on this box, so the history the migrations preserved was history
of a database nobody has.

- **`packages/server/drizzle` is one file again**: `0000_init.sql`, generated from `schema.ts`, plus a
  hand-written tail carrying the two `COLLATE "C"` statements that were migration 0005. drizzle-kit
  does not model a collation — it neither generates that nor reverts it — so **the tail has to be
  re-appended if the baseline is ever regenerated**, and both the file and `container.sortKey`'s doc
  comment say so. Twenty-two `.sql` files, twenty snapshots and the two data migrations (0012's
  `chats` → `directory`, 0009's re-fetch note) went with them, along with three that were empty.
- **Proved rather than assumed**: the baseline was applied to an empty database and `pg_dump -s`
  compared against the live one, normalised for column order (`ALTER TABLE ADD COLUMN` appends;
  a `CREATE TABLE` does not). The only difference was the collation, which is why the tail exists.
  With the tail, the two dumps are identical.
- **The dev database's ledger was rewritten to match**: `drizzle.__drizzle_migrations` now holds one
  row, the baseline's hash and its journal `when`. Without that, `db:migrate` would have tried to
  create every table again — the row's `created_at` is what the migrator compares, not the file list.
  `npm run db:migrate` is a no-op there now, and the 21,738 containers are untouched.
- **This also fixes the out-of-order journal.** Entry 0016 carried a `when` later than several entries
  after it, so anything generated afterwards landed below the watermark and was silently skipped —
  "Migrations applied." over a table that was not there. One entry cannot be out of order.
- **`npm run tree:backfill` and `npm run chat:backfill` are deleted**, with their CLIs. Both existed
  to carry an installation that predated a feature (ADR 0040's tree documents, ADR 0051's message
  documents) across the change, and the only installation there will ever be has already run them. The
  live paths they backstopped are untouched: `TreeService.rebuild` is still the repair and still builds
  an ACL root's first document, and `ChatMessageProjection` still runs on settle. The comments that
  called them a deployment step no longer do. **Older entries in this file and ADRs 0040 and 0051 still
  name the commands** — they are the record of when the work happened, not instructions.
- **The client's legacy `chat` tab kind is gone** (three read paths in `state/plugin-views.ts`). It
  translated the spelling stored before ADR 0052 into `dev.note.chat:chat`; no saved view group in the
  database carries it — checked, across all 48 — and nothing has written it since. `data-kind="chat"`
  in the DOM is unrelated: `EditorPane` derives it from the _view_ half of the canonical kind.
- Stale build output for CLIs deleted earlier (`dist/cli/reproject-once.*`) went too. `tsc -b` never
  removes what it no longer emits.

Verified with `npm run typecheck`, `npm run lint:check`, `npm run format:check`, the three test groups
(425 + 262 + 652), and a browser: the agent's tab opens from the corner button and comes back after a
reload, which is the round trip the removed shim used to cover. The server suite fails ~9 tests with
`53300` when run alongside the dev stack at full file parallelism — `--no-file-parallelism` is green,
same as the note further down this file.

---

**2026-08-21, later still: the assistant can build a workflow** (ADR 0057). It could not, and the
measurement is the entry: asked for "when a mail arrives, summarise it and tell me if it is urgent",
`qwen-38-27B` designed the right five-step graph in prose, tried to write it as a markdown list
through `create_container`, was told `(ignored: content)`, tried `edit_container`, was told **"A
workflow has no editable field called content. It accepts: nothing"**, and left behind a container
whose text projection read `An empty workflow.` The model was never the problem; there was no door.

- **`list_workflow_steps` (🟢) and `write_workflow` (🔵).** A step names a **template id** from the
  catalogue rather than a kind and a config, since the catalogue already carries both. Coordinates are
  optional — `layoutGraph` arranges it. It replaces the whole graph and refuses only what it cannot
  represent (an unknown step, a wire to a step that is not there), reporting everything else as
  `plan()`'s problems. That last part is the feature: the model reads them and fixes the graph.
- **Writing a graph switches the workflow off**, including one that was on. Not because a step could
  do what the assistant cannot — a run uses the same registry and a `confirm` step still parks — but
  because turning one on is _standing_ authority: unattended, repeated, with approvals arriving hours
  later out of context. `WorkflowAuthoring` is in `packages/server/src/workflows/authoring.ts`;
  `OperationDeps` gained `workflows`, and the two `OperationDeps` literals in `http/app.ts` became one.
- **Three new planner checks**, all of which the canvas shows too, and all of which were knowable
  before: an expression naming something the step has not got (always `null`, so the branch never
  fires), a condition that reads none of its inputs (always the same arm — this is what a model
  produces when told only that the first was wrong: it quotes the word), and a property read off a
  wire that does not carry an object. Non-fatal, like every per-node problem.
- **`create_container` no longer says `(ignored: title)`** about a container it has just titled. The
  platform's own types declare no create schema, so the filter dropped `title` every time; one run
  answered the message by creating the container a second time.

After: the same request, the same model — `list_workflow_steps` ×2, `create_container`,
`write_workflow` ×2, the second fixing everything the first was told about. Five steps, ten wires,
nothing missing, off, and an answer that says where it is and that only the user can start it. The
graph is the one a person would draw: `mail.received` → `read` → `analyze` with a `{summary, urgent}`
schema → `branch` on the boolean → `notify` on the `then` arm.

Driving the agent from a script is `scratchpad/agent.mjs` in this session's directory: log in, open a
socket, `agentSend`, answer `approvalRequested`, and read the tool steps back off `agentEvent`. Set
the chat to `mode: "auto"` first or every write stops on an approval.

**2026-08-21, later still: a tidied wire lands on the right side of the box.** Two reports, one of
them a real defect in the automatic layout.

- **The port key had no side in it.** ELK addresses an endpoint by port id, and `portKey` was
  `<node>::<port>` — but a port id is unique per _side_ of a node, not across it. "Read a container"
  takes a `container` in and hands a `container` back out, so the read node declared two ELK ports
  with the same name and an edge aimed at that name landed on whichever resolved first. On the
  `Summarise arriving mail` sample that was the **output**: after _Tidy_ the wire from the trigger
  arrived at the read box's right-hand edge next to `Text`, and ELK had pushed the trigger 175px out
  of line to make room for a route round the outside of the box. Dragging the trigger cleared the
  stored route and it snapped back, so it read as a flaky layout rather than a wrong target. The key
  is `<node>::<side>::<port>` now, and an end resolves to a port only if that side has one — an
  output for the source, an input for the target, falling back to the node otherwise.
  `packages/plugins/workflow/test/layout.test.ts` is new and runs the **real** ELK: with the side
  taken back out of the key its first assertion fails, which is the only way to know a layout test is
  testing anything.
- **The tab strip did not follow the panel.** Clicking a box moves the side panel to `Step`; clicking
  empty canvas cleared the selection and brought the picker back, and the underline stayed on a `Step`
  that was by then disabled and could not be clicked off. The panel and the tab naming it disagreed.
  `shown` derives the tab from the selection rather than each site remembering to set it, so the pane,
  a wire, Delete and an undo that removes the box all put the strip back. Asserted in
  `e2e/workflows.spec.ts` → "draws a graph, refuses a wrong wire, and runs it".

_Tidy_ still routes a long wire round the outside of the group — that is ELK's own choice and the
`elk.spacing.*` options in `layout.ts` are where to tune it if the lanes ever read as too tight.

**2026-08-21, later: every wire is orthogonal, always.** A wire used to be a bezier until somebody
bent it, so "curved" meant "nobody has touched this" — a fact about the editing history, drawn as
though it were a fact about the graph. Three things were wrong at once, all measured on the seeded
sample before and after:

- **as it opens**: 7 of 7 wires were curves; now 0, and 0 diagonal hops.
- **after _Tidy_**: one wire stayed a curve (ELK returns no bends for a wire it did not need to bend)
  and another came back with a genuine 260x64 diagonal across the middle of the graph. Both gone.
- **after dragging a box**: three wires went heavily diagonal, because a stored route's ends follow
  their handles while its bends stay where they were. Now none do.

Three changes behind it, in `route.ts` and around it:

- **`defaultRoute`** — the route a wire takes when nobody has bent it: a straight line when the target
  is level and forwards, a Z when it is forwards, an S when it is behind. **Derived, never stored**,
  which is the half that matters: an untouched wire has no route to go stale, so moving a box
  recomputes it rather than leaving it bent around where the box used to be.
- **`orthogonal`** — squares the drawn line up, inserting the corner a slanted hop is missing. ELK's
  bends are a route between the ports _it_ was told about, and a stored route's ends move with their
  handles; squaring at the point of drawing is what makes "every wire is orthogonal" true rather than
  aspirational.
- **Moving a box drops the bends of the wires that touch it**, in the same transaction as the move. A
  stored route is a statement about an arrangement of boxes, and moving one of its ends makes the
  statement false. Only the wires that touch it — routing a long wire by hand and then nudging
  something at the far end of it must not undo the work. _Tidy_ now rewrites **every** wire too,
  including the ones ELK left unbent, for the same reason.

A fresh wire has a grip per segment now, so it can be dragged into shape immediately; dragging one of
its derived corners is what turns the derived route into a stored one.

**2026-08-21: a port that is answered inside the node has no dot.** A fixed value in the properties
panel and a wire were two answers to one question with a precedence rule (the wire wins) that nothing
on screen mentioned — so the canvas offered a dot you could aim at for a value that was set somewhere
else. Now an input answered by the node's own configuration is drawn **without a handle**: the row
stays, greyed and italic, so a reader can see the input exists and is dealt with, and there is no
gesture that can put a second answer on it. "Fixed inputs" says the other half — clear the box and the
dot comes back.

That makes the clearing-on-connect logic dead, and it is gone: with no dot there is no connect to
clear. The invariant is a property of what the canvas offers rather than a handler that fires
afterwards, which is the better place for it. `withoutBinding` survives for `promote`, the one
remaining path where a wire supersedes a value.

Two smaller things that came out of it: the guided create form stands aside when `type` **or**
`fields` is wired (a wired value wins, and a list beside it would be the picker that silently did
nothing); and the required star is red only while the requirement is unmet.

A watcher that re-measured handles whenever a node's ports changed was written for this and then
**removed**: no case could be constructed where it changed anything. vue-flow re-measures on its own
when a handle mounts, unmounts or moves — measured both ways, with the fix disabled, on a wire whose
endpoint shifts 22px when an agent node grows its `Inside` port. The `nodes.length` watcher stays; its
failure (edges dropped on first load) is real and documented where it is.

**2026-08-20, last: a container is a box on the canvas** (ADR 0056). Two halves of one decision:

- **`container` is a tenth node kind.** Drag a container from the sidebar onto a workflow and it
  becomes a node naming it — outputs `container` and `title`, no `after` and no `done`, because it is
  a value rather than a step. There is **no picker row**: the gesture is the configuration. It carries
  `read` risk and really reads, so the title is the one it has now and a reference to something
  deleted fails on the box that names it. A dropped **link** names its target.
  - The pane had to be told to let go of its middle: `acceptsEmbeds: true` on the workflow type.
    Without it the pane took every container drop first and opened the folder in a tab, and the canvas
    never saw the event.
- **The inline container picker is gone.** A container input is answered by a wire or by nothing. Old
  graphs still run (`config.bindings` is still read), and a step holding one offers **"Put it on the
  canvas"** — node, wire and cleared binding in one transaction. A **trigger's** container filter is
  still a picker, and that is not a compromise: it is part of a subscription the server evaluates
  before any run, so no wire could reach it.

**And the placement check that the node makes possible.** `plan()` now applies the containment rule
(§2.3) to a `create_container` whose parent is a container node, and to a `move_container` whose both
ends are. "A Directory cannot be created in a Document." appears under the box while it is being
drawn. The catalogue ships **every** container type, not only the offered ones — a container node may
name a mirrored message — with `creatableIn`, `contains` and `offered`; the guided create form applies
`offered` itself. No listing is not an empty listing: the check is skipped until the catalogue lands,
or every create step would be red on load.

The rule itself moved to `container-model/containment.ts`, where the registry, the shell and the
planner all call it. It was written out twice and was about to be a third time — and the third copy
decides what the canvas draws in red, so a disagreement would be an editor lying about what the server
accepts.

**2026-08-20, later still: an agent step, and a reaction can start a workflow** (ADR 0055). Four
things, and the first is the one with teeth:

- **`agent` is a ninth node kind** (ADR 0055 amends ADR 0037's "fixed" eight). A task in prose, and
  two settings that _are_ its authority: `authority` (read | write) and `reach` (everything |
  container). `shapeOf` derives the node's risk from `authority`, so the card says "changes things"
  before it has run, and the `container` port exists — required — only when the reach is confined.
  `confirm` is **refused, never parked**: nobody is watching a workflow at three in the morning.
- **The bound is `workflows/scope.ts`, and it is a filter, not a prompt.** The tool list is cut down
  before the model sees it, and every call is checked against its arguments. The rule that matters:
  _every_ container argument an operation declares must be **supplied and inside** — not "inside if
  supplied". `search_containers` declares `container` as an optional filter, so the first confined
  step that ran searched the whole tree. An integration test caught it; `workflow-scope.test.ts` keeps
  it caught.
- **The loop is the runner's own, not `AgentRuntime`.** Four rounds, last one with no tools, no chat,
  no streaming, no parking. It shares the registry, `riskOf` and `OperationContext` with the chat,
  which is the part that has to be shared.
- **`rocketchat.reaction`** fires when a reaction lands on a message the mirror already has — one event
  per person per emoji, diffed in `newReactions` because RocketChat reports the whole map every time.
  Nothing loops: this plugin cannot react (ADR 0043).

Also: `create_container`'s step is guided now. The catalogue ships every offered container type with
its `agentSchema.create`, and the panel renders the type as a list and its schema as the shell's
generated form — minus `title`, which the operation takes at top level and resolves as
`{ ...fields, title: args.title }`, so a second box there would be the one that silently did nothing.

`npm run seed:samples` writes **File a pinned chat message**: a reaction in RocketChat -> read -> a
`write` agent confined to a `Projects` folder -> notify. It ships off.

**2026-08-20, later still: the workflow editor was gone over by eye** (ADR 0054). Seven things a
person using the canvas reported, and the two worth knowing about afterwards:

- **A wire can be routed, and _Tidy_ is ELK now.** `edge.waypoints` is a new optional field on the
  `workflow@1` document (ADR 0054). `packages/plugins/workflow/src/layout.ts` dynamically imports
  `elkjs` — a 1.4MB chunk fetched on the first press of the button and never when merely opening a
  workflow — and hands it the node sizes and handle offsets vue-flow has **measured**, as `FIXED_POS`
  ports. `layoutGraph` in `container-model` is untouched and is now the fallback and the non-browser
  path. Waypoints are canvas coordinates, so they go stale when boxes move; _Tidy_ rewrites them.
- **An operation has a `label` now, and the picker shows it** rather than `create_container`. The
  registry name is still what a model calls it by and is still on the node's detail line, and the
  picker's search matches the template **id** as well as the label — otherwise typing "delete" stops
  finding `delete_container` the moment its label reads "Move to trash". That cost an e2e failure to
  find; it is the one thing about this change that is not obvious.

Three of the fixes were CSS traps worth not repeating: overriding `transform` on a vue-flow handle
replaces the library's centring translate (the dot jumps 5px on hover), `scale:` composes with it but
multiplies it (1.5px, same bug quieter), and `--border` in the dark theme is `oklch(1 0 0 / 10%)` —
anything mixed from it for a background is invisible. The dot grid mixes from `--muted-foreground`,
which is opaque and defined against the background in both themes, so there is no `.dark` rule to
write — which matters, because a descendant selector on a class on `<html>` does not match inside the
shadow root a plugin is mounted in.

**2026-08-20: workflows are built** (M10 item 9, ADR 0037 — now accepted). A `workflow` is a core
container type with a vue-flow canvas in the shell, a runner on BullMQ, derived trigger subscriptions,
and run history that replays onto the canvas. Read
[ADR 0037's "What was built, and what changed"](adr/0037-a-workflow-is-a-graph-over-the-same-operations.md)
first — four things differ from the design and each was forced by building it.

Four things to know before touching it:

- **The typed model lives in `packages/container-model`** (`workflow-*.ts`), not in the server. The
  canvas and the runner must answer "what does this node take" with the same code; if they could
  disagree, the editor would be generous about wires the runner then ignored.
- **The canvas mounts only once the document has arrived** (`v-if="graph.loaded"`). vue-flow drops an
  edge whose endpoints are not measured yet and never re-tries, so a canvas mounted first kept the
  boxes of a saved graph and lost every wire — while the graph sat on the server the whole time. It
  looked exactly like a persistence bug. Do not "simplify" that guard away.
- **`analyze` is verified against the real gateway**, not only the mock.
  `packages/server/test/workflows.llm.test.ts` is opt-in and small: it asserts what is true of _any_
  answer — that it parsed, that an `enum` field is one of its members, that the value reaches the end
  of a graph — and never what the model said. It exists because the mock cannot support the one
  load-bearing claim, that `response_format: {type: "json_schema", strict: true}` really constrains
  the answer; `analyze` branches on that, so a gateway that ignored the schema would not raise an
  error, it would take a path nobody drew. Run it with
  `set -a; . ./.env; set +a; LLM_LIVE=1 npx vitest run packages/server/test/workflows.llm.test.ts`
  (`LLM_LIVE_MODEL` picks the deployment). Green on 2026-08-20 against `qwen-38-27B` (~19s) and
  `ollama_chat/gpt-oss:20b` (~7s). It is **not** part of `npm run check` — a cold model or a queue in
  front of it can take minutes.
- **`queuePrefixFor` keys the BullMQ prefix on `NODE_ENV`.** It used to be the constant `"note"`, so a
  test run and a `npm run dev` server on one Redis shared every queue: the dev server consumed the
  test's jobs and the test asserted against in-process state built in another process. If a test ever
  fails in a way that looks impossible — the database says the work happened, the object that did it
  has no memory of it — check that first.

**2026-08-20, later: a turn survives a restart** (M10 item 6, ADR 0049). A chat turn is a BullMQ job
with a `chat_turn` row behind it, written **once per round** — never per token, which is the cost
ADR 0009 refused and this still does not pay. Four things to know:

- **An approval is a row** (`agent_approval`), not a promise. That is the point of the whole change:
  a deploy used to destroy every question on every screen, leaving a dialog that answered nothing and
  a prompt with no reply. Verified in a browser by killing the server mid-question — the question is
  still there after a reload, and answering it finishes the turn and runs the operation exactly once.
- **A parked turn gives its worker back**, exactly as a workflow run has since ADR 0037. Both are now
  resumed by the same code: `ApprovalService.onSettled` hands the answer to whoever was waiting.
- **One turn per chat, not per user.** Two conversations are two conversations; the unique index on
  `chat_turn.chat_id` is what makes that true when two instances accept two frames at once.
- **`QUEUE_PREFIX` separates two stacks that share a Redis.** The prefix came from `NODE_ENV`, so a
  second dev stack running the mock model shared every queue with the one running the real gateway —
  and it ran its turns. The symptom is the agent apparently ignoring its own configuration; the cause
  is a queue name. Set `QUEUE_PREFIX=note-mock` on any second stack.

**2026-08-20, later still: memory and compaction** (M10 item 7, ADR 0050). Two things, one idea —
what the assistant is given at the start of a turn is now bounded and is now more than the messages.

- **Memory is a document**, `Memory`, in the user's own root, pointed at by
  `UserSettings.memoryContainerId` exactly as the `Chats` folder is. `remember` (a `write`) appends a
  line; the projected text goes into the system message, capped at 4000 characters. There is no
  `forget` — it is a document, and a line is deleted by deleting it.
- **A long conversation is summarised, not truncated.** Past ~25k characters the turn asks the model
  once to summarise everything except the last five messages, stores it on `chat.summary` with
  `summary_through_node_id`, and from then on sends the summary plus the tail. The transcript is
  untouched; only what is _sent_ is shortened, and the client shows the summary above the oldest
  message it still has so a reader knows what the answers are standing on.

Both are asserted from the outside in `packages/server/test/memory.integration.test.ts` — what
actually reached the provider — because a memory that is stored and not sent is not a memory.

**One generated form, three callers** (2026-08-20). `components/SchemaFields.vue` now draws all of
them — a plugin's settings, the configure dialog and a workflow node's properties — and the two older
copies of the field markup are gone. It offers both doors, because the callers disagree about what
saving is: `change` fires on every keystroke (the workflow panel writes into a CRDT as you type), and
`validate()` through a template ref answers once on submit and draws the errors under the fields they
belong to. **Secrets (ADR 0010) moved into it**, since three behaviours hang off one property name and
have to agree: a password box, a stored one that is captioned `Unchanged` and stops being required,
and a blank one sent as `""` — which the server reads as "keep what you have".

**Samples for a development instance** (2026-08-20). `scripts/seed-samples.mjs` writes the two
container types nothing else seeded — a table and a workflow — into a running instance, over the same
two protocols `seed-drawings.mjs` uses. Two things it teaches by existing: a table is created _in a
document_, never in a directory (its `creatableIn`), and both workflows are seeded **off**, because a
sample that fires against somebody's real mail the moment it is written is not a sample. Re-running is
safe: nodes and cells are written only where there is nothing, so a canvas somebody rearranged and a
cell somebody typed into both survive it.

It also found a canvas bug. `fitView` ran on the tick the nodes arrived on — rendered, not yet
measured — so the bounds were a cluster of points, the fit clamped to `maxZoom` and did nothing, and
a graph opened unframed at 1:1 from the origin. Invisible until a graph is wider than the pane, which
no test graph had been. It now waits for `onNodesInitialized`.

**The workflow editor, second pass** (2026-08-20). Eight changes from the first serious sitting at
the canvas — the list and the reasoning are at the end of
[ADR 0037](adr/0037-a-workflow-is-a-graph-over-the-same-operations.md). The two that changed a
contract:

- **Run asks which event to pretend.** `POST /api/workflows/:id/runs` takes a `nodeId` (which must be
  a trigger) beside its `payload`, and the canvas builds the form out of that trigger's own output
  ports. Before this, a graph whose only door was `mail.received` could not be tried by hand at all:
  it entered at the trigger with nothing delivered and skipped everything after it while reporting
  success. The run is labelled `(simulated)` in the history.
- **`layoutGraph` lives in `container-model`**, beside the planner, because "nothing overlaps" and
  "every wire points right" are claims about numbers that a canvas cannot honestly check. The Tidy
  button writes every position in one CRDT transaction.

One bug found on the way and worth knowing about: **`ContainerField` with an empty `containerType`
picked nothing.** It passed `types: [""]`, which is a filter for a type called `""` — so the picker
opened on an empty list. Every caller can produce the empty string (`x-note-container` with no type,
a workflow port whose only promise is "a container"), so the workflow properties panel's Fixed inputs
had never been able to choose one.

**Current milestone:** M0–M7 complete (M6's carried-forward items closed by M10); **M10 complete**; M11 items 1–2 built. **The desktop
app is in flight** — plan in [`docs/proposals/desktop-electron-and-offline.md`](proposals/desktop-electron-and-offline.md),
phases 0–8 of eleven are done and verified; 9 (macOS) and 10 (the browser container) are not.
M8's Hylimo half and M9 remain.

**2026-08-19:** M10 items 1–5 are **built**, not only designed. The agent's tools are an operation
registry with declared risk classes, a chat carries a mode, a turn can stop and wait for a person, and
every container type has a text projection its own plugin answers. Read
[`docs/agent/README.md`](agent/README.md) before touching `packages/server/src/agent`;
[`docs/agent/operations.md`](agent/operations.md) is the per-type reference and now describes what
ships. M10 6–9 (turn durability, memory, structured output, workflows) are untouched.

**2026-08-19, later:** Milestone 11 items 1 and 2 exist — `infra/docker/Dockerfile` and
`infra/tofu`. Read [`infra/tofu/README.md`](../infra/tofu/README.md) before deploying. Two things to
know before trusting it:

- **It has not been seen running.** The images build, all seven plugin services start from them, and
  `tofu plan` is coherent, but the local k3d apply ran the box out of disk before the registry could
  schedule. The registry push, the four bootstrap Jobs and the instance itself are unverified.
- **`plugins:sync` is a Job keyed on the revision**, so a redeploy re-runs it. That is deliberate: a
  plugin build content-hashes its entry, and a rebuild without a sync leaves the platform asking for
  `index-<oldhash>.js` — every container of that type breaks while the sidebar keeps working.

Postgres is CloudNativePG; the operator is a prerequisite, installed once per cluster, not by the
configuration. The LLM gateway is external — nothing in `infra/tofu` runs LiteLLM.

## The desktop app (2026-08-19)

Phases 0–8 of the plan are built, plus the university VPN. What that means concretely:

- **The containment tree is a CRDT** (ADR 0040, superseding ADR 0003). One Loro movable tree per
  **ACL root** — not per root, which `Note.md` §3.2 predates `inherit_acl` in saying — and
  `parent_id`/`sort_key` are written from it. Run **`npm run tree:backfill` once per revision** before
  an upgraded server takes traffic: it builds the documents from the columns, and a server that built
  them lazily would have two instances racing to create the same root node.
- **`packages/desktop`** is an Electron app that runs an HTTP server on loopback and points the window
  at it (ADR 0039). The shell is fetched from the configured server and cached, with the installer's
  copy as a floor and a declared native contract as the guard — so **upgrading the server upgrades
  every desktop client**, and a shell that needs a newer installer is refused rather than fatal.
- **The window has no title bar and no menu bar.** The platform draws its buttons over the top right
  corner and the pane under them reserves the space, measured from `windowControlsOverlay`.
- **A sealed local copy** in `node:sqlite` (ADR 0041), governed by a three-value setting in
  `Settings → Offline`. No OS keyring means no copy at all, deliberately.
- **A Loro peer in the main process** (ADR 0042) that terminates `/api/ws`. Offline reading, editing
  and reconnection all work, verified against the real server as well as a test double.
- **An outbox** (ADR 0043): a send with no network is 202 and a place in a durable queue, drained by
  the main process with no window open. `Idempotency-Key` is honoured on the plugin RPC route, which
  is what makes "exactly once" true — and closes PLAN open work item 6.
- **Offline search** (ADR 0044): FTS5 in memory over what the copy holds, because an index over sealed
  text is not an index. The palette says "searching this machine".
- **Snapshot, integrity check and restore** (ADR 0045). `POST /api/containers` now accepts a
  client-chosen id, which restore and offline-create both need.
- **Structure offline** (ADR 0046): create, rename, move and trash with no server. Moves and deletes
  go into the tree document and are queued nowhere; a create queues the _call_, with its id already
  decided.

- **The university VPN** (ADR 0048), in `Settings → VPN` and on the first-run page. A Go helper,
  `packages/desktop/tunnel/`, speaks AnyConnect to `vpn2.example.org`, runs a TCP/IP stack in
  userspace and offers a SOCKS5 proxy on loopback that only this app can use and that will only dial
  the configured server. **No driver, no administrator, and nothing on the machine's routing table
  changes** — which is what makes "only the traffic to the server" true rather than approximate. The
  password is in the OS keyring or nowhere. Its tests are Go tests: `npm run test:tunnel`, which needs
  a Go toolchain or Docker and is deliberately not part of `npm run check`. The two university
  gateways speak different dialects — `vpn1` is a Cisco ASA, `vpn2` is a load balancer in
  front of ocserv that redirects to a different worker each time and asks one question per exchange —
  and both are handled and tested. **A sign-in with real credentials has never been run**, which is
  the one part of this nobody has seen work.

**Not built:** macOS (phase 9), and the browser container (phase 10) — which is blocked on a decision
rather than on work: see [ADR 0047](adr/0047-a-browser-container-is-the-shells.md), which explains why
`webviewTag` widens the one boundary D4's isolation story rests on and lays out the three options.

**Two things to know before touching it:**

1. `ELECTRON_RUN_AS_NODE` is exported by some editors (VS Code is one). With it set, the Electron
   binary starts as a plain Node process, there is no application, and `import { app } from "electron"`
   fails with "does not provide an export named 'app'" — which reads like an ESM problem and is not
   one. `packages/desktop/scripts/dev.mjs` unsets it; anything else launching Electron must too.
2. `npm run desktop:build` produces a Windows installer in `dist/desktop/` from a machine with only
   Docker, and takes several gigabytes of disk for the Wine image. It is **not** part of `npm run
check`. macOS cannot be built there at all.
3. The VPN helper is built separately from the TypeScript, by `npm run tunnel:build` (or by
   `scripts/package.mjs`, which does it for whatever platform is being packaged). Without it the app
   starts normally and reports that the VPN is unavailable — so a build made without Go is not a
   broken build, it is a build with no VPN.

## Done

### Milestone 0 — skeleton

- npm workspaces, TypeScript project references (`tsc -b`), prettier/eslint from mdeo-cloud's config,
  `.editorconfig`. There is no hosted CI on purpose — `npm run check` is the gate.
- `infra/docker-compose.yaml`: Postgres 17, Redis 8, rustfs, and LiteLLM behind the `ai` profile with
  a mock model so nothing requires a GPU or an API key.
- `packages/protocol`: error shape, auth DTOs, WebSocket envelope and close codes — all zod schemas,
  shared by both sides.
- `packages/server`: Fastify 5, zod type provider, one error handler, pino with redaction, helmet,
  CORS, cookies, per-route rate limiting, liveness and readiness probes, graceful shutdown.
- Drizzle schema and first migration: `user`, `identity`, `session`, `invite`.
- Auth end to end: argon2id (19 MiB, t=2, p=1) with rehash-on-login, HS256 access tokens, opaque
  refresh tokens in an httpOnly `SameSite=Strict` cookie scoped to `/api/auth`, rotation on every use
  and **family revocation on reuse**, invitation-only account creation, admin-gated invite issuing,
  TOTP verification (enrolment UI still to come).
- `npm run seed:admin` — the only way an empty installation gets its first account.
- WebSocket gateway: the single multiplexed socket, `system` channel, token-in-first-frame handshake
  with a 10s deadline, heartbeat, connection registry.
- `packages/client`: Vue 3.5, Vite 8, Tailwind 4, reka-ui via the shadcn-vue CLI, vue-router, login
  and invite-redemption views, an API client that keeps the access token in memory only and refreshes
  once for concurrent callers.

### Milestone 1 — containers, sync, the tree

- `packages/container-model`: fractional sibling ordering (via `fractional-indexing`) and pure tree
  helpers — forest building, ancestor walks, cycle detection — shared by the client and the server.
- Protocol: container and ACL DTOs, the `sync` and `presence` channels, and a binary frame format
  (3-byte header + raw payload) so CRDT updates do not pay base64 on every keystroke.
- Schema: `container`, `container_reference`, `acl_grant`, `crdt_update`, `crdt_snapshot`, `blob`.
- `AclService` — one recursive walk resolving inheritance, the `inheritAcl` break and ownership;
  `require()` is the single guard, used by REST and by WebSocket subscribe alike.
- `CrdtService` — the server is a full Loro peer: snapshot + append-only update log, debounced
  snapshots, compaction that drops subsumed updates, idle eviction, per-document locking.
- `ContainerService` — create, rename, move (cycle-checked inside the transaction), soft delete and
  restore of whole subtrees, keyset pagination, `hasChildren` for the sidebar's expander.
- `SyncHub` + a Redis fan-out bus — subscribe re-checks the ACL every time, updates relay to the
  other subscribers, presence is ephemeral and never persisted, an ACL change closes the
  subscriptions of whoever just lost access.
- Client: a flat container store that reconciles `containerChanged` frames and re-syncs the open part
  of the tree on reconnect; the sidebar tree with lazy expansion, context menu driven by
  `creatableIn`, inline rename, and drag-and-drop moves gated by the shared `wouldCreateCycle` check.

**Not done in M1:** the sharing dialog (the ACL API exists and is tested, the UI does not), the
`presence` channel has no consumer yet since nothing renders cursors, and the tree CRDT document
(ADR 0003).

### Milestone 2 — the plugin system

- `packages/plugin-api` — the entire surface a plugin may touch: `NotePlugin`, `ContainerTypeImpl`,
  `PluginContext`, `ContainerContext`, capabilities, the versioned shell event bus. No ambient global.
- `packages/plugin-sdk-server` — the client a plugin's **backend service** uses (D9): scoped-token
  auth, retries that distinguish retryable from safe-to-repeat, `Retry-After`, and an event stream
  over the platform socket.
- Server: install-by-URL with manifest validation, refresh/upgrade, enable/disable, uninstall,
  per-plugin settings, and a derived registry version. The **asset proxy** at
  `/api/plugins/:id/assets/*` serves manifest-allowlisted paths from the plugin's own origin with
  immutable caching for content-hashed names.
- **Scoped service tokens**: `AclService` gained one type-scoped rule for a service principal, and the
  container routes accept either a user token or a service token through a single `requireActor`
  branch. A service-created container is owned by its parent's owner.
- Client: dynamic `import()` of the proxied entry, per-instance **shadow root** with adopted
  stylesheets, per-instance Vue app and error boundary with retry, live reaction to `pluginChanged`,
  the §2.5 capability registry, and the settings dialog with per-plugin forms generated from the
  manifest's JSON Schema.
- **CSP** (§2.4.2) enforced in development as well as production, `connect-src 'self'`, no
  `unsafe-eval`. A **service worker** caches plugin assets cache-first and nothing else.
- Two first-party plugins: `dev.note.directory` (real) and `dev.note.probe` (a test fixture that
  tries to reach an external origin and ships a hostile stylesheet).

**Not done in M2:** no first-party plugin has a backend service yet, so `plugin-sdk-server` is proven
by its own tests and by the server's integration tests rather than by a running service. Capability
`invoke` is implemented but unexercised — nothing declares a capability yet.

### Milestone 3 — the document editor

- **ADR 0001** settles the editor core: CodeMirror 6 over markdown **source**, with `@lezer/markdown`
  and `loro-codemirror`. The CRDT payload is the markdown itself, which is what makes live preview a
  set of decorations rather than a conversion, and `toText()` a `toString()`.
- `packages/editor-model` — pure, Node-safe: the dialect (GFM plus an `!embed[id]` inline node), the
  AST, the text projection, the html projection and the canonical clipboard fragment. The server
  parses documents with exactly this code.
- `packages/editor-document` — `NoteEditor` (CRDT-bound or plain `v-model`) and `MarkdownView`
  (read-only, no CodeMirror). Live preview, slash commands, clipboard, task checkboxes that edit the
  source, and remote cursors over an `EphemeralStore` bridged to the `presence` channel.
- Client: `DocumentStore` reference-counts open documents, batches local updates, re-subscribes on
  reconnect; `PluginContext.document()` returns a real handle; `UiApi.embed` mounts a container in a
  nested shadow root and refuses a cycle; `UiApi.pickContainer` is a shell dialog.
- Server: a settle hook on `CrdtService`, then a title derived from the first heading (only over
  `Untitled`), `container_reference` reconciled from the embeds in the source, and
  `GET /api/containers/:id/text`.
- `packages/plugins/document` — the full §5 contract: three render modes, `toText`, `toExportable`,
  agent schemas, and embeds by slash command or by dragging a sidebar row in.
- `'wasm-unsafe-eval'` joined `script-src`; `unsafe-eval` still does not exist.

**Not done in M3:**

- **Container tables.** §7.1 wants cells that hold containers; ADR 0001 says that is a
  `dev.note.table` container type a document embeds, and that plugin is not written. GFM markdown
  tables parse, render and round-trip, which is what a document needs for a grid of text.
- The search half of the milestone's "done when" is M4's — there is no index yet. The projection it
  will index is in place and tested.
- Drag-and-drop of a sidebar row into a document is implemented but has no e2e test: Playwright's
  HTML5 drag emulation did not reliably reach CodeMirror's drop handler, and the slash-command path
  covers the same insertion. Worth a manual check before relying on it.
- Uploads by drag (§7.1) wait for blobs in M4.

### Milestone 4 — files, blobs, search, export

- **ADR 0005** settles what a blob is: content-addressed, verified before it may be served or
  deduplicated against, reached only through a container. Content addressing that believes the
  uploader's digest is a content-substitution primitive.
- **ADR 0007** settles how bytes travel, superseding 0005's transport: **everything goes through the
  platform**. A `PUT` to `/api/blobs/:id/content` is streamed into the store while being hashed — so
  an upload is two steps, not three, and there is no window in which an unverified object exists — and
  a download is streamed back out, with `Range` passed through. The browser never addresses object
  storage, so `connect-src` is `'self'` with nothing named in it and the bucket needs no CORS rule.
- **ADR 0006** settles background work: BullMQ on the Redis that already carries the fan-out bus, with
  an in-process fallback when it is unreachable; and a **container-scoped, read-only render token** so
  the render service is not a standing ACL bypass.
- `packages/server/src/blobs` — content addressing, `blob_reference` and refcounts, quota hooks, the
  orphan collector, and text extraction (`pdfjs-dist` in Node; OCR through `OCR_COMMAND`, off by
  default). Six routes, all reached _through a container_ — a blob has no ACL of its own.
- `packages/server/src/search` — `search_document` with a generated `tsvector`, an indexing job on the
  CRDT settle hook, `websearch_to_tsquery` + a recursive-CTE ACL join + type/subtree/date filters, and
  `ts_headline` over a body escaped before the markup goes in.
- `packages/server/src/exports` + **`packages/render-service`** — a separate process holding a headless
  Chromium, driven over a queue, uploading its result through the platform like any other bytes.
- `packages/plugins/file` — §7.2 in three modes plus the export projection; pdf.js on the main thread
  (its worker path needs `blob:` script URLs, which the CSP refuses); the safe/unsafe flag fails closed.
- Client: `lib/blobs.ts`, a `blobs` surface on `PluginContext`, external-file drop onto the tree, the
  **Ctrl-K command palette** (which is also where M2's command registry first becomes visible), a full
  search view at `/search`, and the container picker finally querying the index.
- **`file.create` is the first capability anything has ever provided**, closing M2's unexercised half.

**Not done in M4:**

- **SVG export is refused**, deliberately: Chromium rasterises or paginates, and picking "the page's one
  `<svg>`" out of a plugin's shadow root would be guesswork. M7's diagram plugins emit their own.
- **A rename is not indexed immediately.** `ContainerService.onChange` is a single assignable callback
  the sync hub already holds, so the search service could not subscribe. A bounded sweep (20 containers)
  rides along with every index job and repairs rows where `search_document.updated_at` is older than the
  container's. Hit titles are read from `container`, so what lags is _matching_ on a new title, not
  displaying it. Giving `ContainerService` a listener list is the real fix.
- Downloads of very large files still pass through the browser's memory when a plugin uses
  `blobs.bytes`; `blobs.link` exists for the streaming path and the file plugin's download button uses it.
- No thumbnails. `blob_reference.role` was designed for them.

### Milestone 5 — shell completeness

- **ADR 0008** settles how the shell's layout is stored: one flat node list per view group, in a
  `jsonb` column, per user. Flat rather than nested because every mutation is then a lookup instead of
  a search, and because a recursive zod schema is the thing the response serialiser handles worst. The
  invariants a tree has and a list does not — one root, no orphans, no cycles — are checked by
  `validateLayout`, which runs on **both** sides.
- `packages/server/src/shell` — view groups (list/create/patch/delete/reorder, no ACL code because a
  view group belongs to exactly one account) and notifications (emit, list, read, dismiss, mutes).
- **Who may notify whom** is the whole of §9's server side: a plugin service must name a container
  whose type it owns _and_ a recipient who can read it; a user token may only notify itself. A muted
  emission answers 204 and stores nothing.
- `NotifyHub` is a separate hub from `SyncHub` — every frame there is addressed by container and
  filtered through the ACL, while a notification is addressed to a user the service already cleared.
  It skips render sessions, which would otherwise put somebody's notifications in an exported PDF.
- A **sidebar row** can be dragged into a pane: onto the middle to open it there, onto an edge to
  split. Dragging a row is no longer gated on `edit` — the same gesture opens and embeds, both of
  which need only `view`, and the one destination that mutates the tree checks the permission itself.
- Client: `lib/layout-tree.ts` (pure, immutable, 34 tests) under `state/layout.ts`; the side rail with
  saved/open groups, the five-item context menu and an icon picker; `lib/keybindings.ts` with one
  capture-phase listener and double-tap Shift; the notification centre and its mute settings.
- **`openContainer` is the shell's single door.** Sidebar, palette, search view, deep link, a
  notification action and a plugin's `ui.open` all pass through it, so preview-vs-permanent, which
  pane, and whether the tree highlights it are decided once.
- **Containers have URLs**: `/c/:id` opens into the focused pane, and the focused tab rewrites the
  address. That closes the deep-link gap M1 left open.

**Not done in M5:**

- **A pane keeps six container instances alive** (most recently shown, active always included), so
  switching tabs no longer tears an editor down. Hidden ones are `visibility: hidden` + `inert` rather
  than `display: none` or `v-if`: only that keeps the layout box, and the box is what holds a scroll
  offset and what CodeMirror measured itself against. A tab pushed out of the six still remounts.
- **Two windows on one view group overwrite each other's layout**, last write wins. ADR 0008 says why.
- The **agent** button and double-tap Shift set state and say so — M6 renders the panel.
- Keybindings are not remappable and a collision between two bindings on one chord is resolved
  silently by precedence (shell first) rather than reported.

### Shell design pass (after M5, from live use)

- **The private root is no longer a row.** §3.2 makes the top level a directory container, so the
  sidebar now _is_ that container: its children are the top level, the empty space below them is a
  drop target that moves into it, and the header's `+` creates in it. `state/containers.ts` exports
  `homeContainer` (found by owner, not by list position), `topLevel` and `sharedRoots`; shared roots
  are still drawn as rows, because entering somebody else's tree is a decision.
- **The title bar is gone.** Theme moved into settings, search and the account became rail buttons,
  and the connection light became a line in the account menu. What was left was a row of chrome
  saying the product's own name back to the person using it.
- **A brand colour exists** (`--brand`). It marks the current view group and nothing else in the
  chrome; `--primary` is shadcn's near-black and stays a button colour. It is blue, deliberately, and
  the mark is amber — see “The mark, and the colour it brought with it” at the end of this file.
- Sidebar rows and tabs follow mdeo-cloud's shapes: `h-8` rounded rows with a rule down each nesting
  level instead of growing padding, and tabs as pills in a padded strip rather than full-height panels.
- **Double-clicking a row opens the container permanently** (the other half of the preview-tab rule).
  It used to start a rename, which put people in an edit box they had not asked for; rename is on the
  context menu.
- `npm run db:reset` empties content and the suite's `@example.test` accounts while keeping real
  users, sessions and installed plugins. The e2e run writes into whatever database is configured, and
  a few hundred assertion-named containers in the sidebar is what that looks like after a week.
- **Two bugs found by looking at it**: every shell shortcut was registered twice — once by
  `shell-bindings.ts` with its `when` guard, once by `bindPluginCommands` mirroring the same palette
  command without one, so the twin also fired on the login view; and a reka `DropdownMenuTrigger
as-child` wrapped around a `TooltipTrigger as-child` leaves the menu with no usable anchor and it
  opens off-screen. Both fixed; the first has a regression test.

### Structural container types, and the sidebar's second pass

- **`structural` is a manifest flag** (`containerTypeManifestSchema` → `ContainerTypeDescriptor` →
  `GET /api/container-types`). It means "a container of containers, with no view": the sidebar
  expands such a row instead of opening it, `openContainer` reveals it in the tree whatever door it
  came through, and `ContainerHost` refuses to mount a `full` view for one (which is what a layout
  saved before the change restores into). `directory` declares it, in the plugin manifest _and_ in
  the server's built-in floor. A structural type may still render an `embed` — the directory plugin
  does, and that is now the only thing `DirectoryView` is.
- **The client caches the type registry** (`state/container-types.ts`, one fetch, refreshed on
  `pluginChanged`). The sidebar asks "is this structural" on every click and "what may be created
  here" on every menu, and neither can be a promise — a row that awaited a fetch would do the wrong
  thing for a frame, visibly.
- **`manifestOf` parses instead of casting.** A manifest is stored at install time and never re-read,
  so every row installed before a schema grew a field is missing it — and the response serializers
  reject `undefined` where they want a boolean, which is a 500 on `GET /api/plugins` for a database
  that has been through a milestone or two. Parsing on read applies the new defaults to old rows;
  `e2e/global-setup.ts` additionally reinstalls the first-party plugins before every run, so no spec
  depends on a manifest another spec happened to refresh.
- **`min-h-full` inside a `ScrollArea` was a no-op.** reka wraps the slot in a div that shrink-wraps,
  so the sidebar's "the space below the rows is the rest of the top level" ended 146 pixels down:
  drops and right-clicks below the last row hit nothing. `.scroll-area-fill` in `index.css` stretches
  that wrapper (`components/ui` is CLI-owned and not ours to edit); content goes in a `flex-1` child.
- The sidebar is resizable and collapses past ~120px, and the same edge drags it back out
  (`SidebarResizer.vue`, widths in `state/shell.ts`, per browser like the visibility flag).
- **The account tile is gone**; settings is the account. The rail had two tiles for one room, and the
  menu's contents — name, connection, sign out — were settings in every sense.

### Milestone 6 — the AI agent (chat half)

- **A chat is a container** of type `chat`, owned by the platform (**ADR 0009**) — the first type the
  shell renders itself (`components/plugin/core-views.ts`, no shadow root: the isolation exists to
  hold third-party code at arm's length, and this is our own bundle). It therefore has a sidebar row,
  an ACL, a URL, a place in search and a tab, and the agent panel is one view of it rather than a
  place where conversations live.
- **The transcript is a tree in SQL, not a Loro doc.** `chat_message.parent_id` +
  `active_child_id`; the visible conversation is the path the pointers describe. Edit and retry are
  the _same_ operation — send again with the same parent — which is what makes the `< 1/2 >` version
  switcher work, and switching is one UPDATE that brings a whole downstream conversation back. Fork
  copies the active path into a new chat container and records where it came from. This is the one
  content type that is not a CRDT; the reasoning, and the limits, are in the ADR.
- **Streaming rides the `agent` WS channel and is ephemeral** (`ws/agent.ts`): tokens, thinking and
  tool progress go to _every_ socket of that user, and only the settled node is persisted. Nothing is
  replayed on reconnect — the client re-reads the transcript.
- **The provider is behind an interface** (`agent/provider.ts`). `LLM_PROVIDER=mock` is the dev and
  test default and answers without a model at all; `litellm` is one OpenAI-compatible endpoint away.
  Two things about that wire format are worth knowing before touching `litellm.ts`: tool calls arrive
  in fragments keyed by an `index` and must be accumulated, and reasoning comes beside the content in
  `reasoning_content`.
- **Tools act as the user, always** (`agent/tools.ts`) — the same `requirePermission` guard as REST,
  with no agent principal anywhere. The guardrails of §8 are enforced by _absence_: there is no send
  tool, no fetch tool and no HTTP client in that file.
- **`CrdtService.mutate` has its first caller.** The agent writing a document goes through the server
  as a full peer (D2) and is fanned out by `SyncHub.publishServerUpdate`, so an open editor sees the
  agent type into it the way it sees another person.
- **`PanelResizer.vue` replaced `SidebarResizer.vue`**, mirrored for both sides. The sidebar and the
  agent panel are the same gesture, and the second copy would have been the second set of bugs.
- A chat started from the panel lands in a **`Chats` directory** in the private root, found by title
  and made on first use — the top level fills up otherwise. `e2e/global-setup.ts` empties it per run
  the way it empties `Tests`.

- **A bug the browser found, not the tests**: “new chat” left the previous conversation on screen for
  the length of the `POST` that made the new one, and the composer under it was still bound to the old
  chat — so a sentence typed in that window was sent to the conversation you had just left and then
  disappeared as the panel switched. It looked like a message that vanished. The panel now goes blank
  while a chat is being made (nothing to type into), and `panelChatRequest` makes the last caller win
  when two round trips race, so the panel never switches back to a chat it superseded. The agent
  end-to-end tests had been failing one-in-three on exactly this and reading as flake.

### The mark, and the colour it brought with it

- **The logo is a real design now**, delivered as an archive and kept in [`docs/brand/`](brand/) —
  three variants, the raw path data, and the Python that solved the geometry. `BrandMark.vue` is the
  **`icon-selected`** variant inlined — the outlined one, drawn with Lucide's 2px round pen, so the
  mark sits inside the rail's icon set rather than beside it. `public/favicon.svg` is the same file
  and `public/icon-180.png` / `icon-512.png` are it rasterised, for what iOS and the install prompt
  take instead of an SVG. It holds down to about 16px on either ground; below that,
  `docs/brand/icon-badge.svg` (solid hexagon) is the variant to use. The mark's colours are literal
  hexes, not tokens: a logo that changes hue between light and dark is two logos.
- **`--brand` stays blue although the mark is amber.** The amber was tried as the brand token and
  taken back out. A logo is one shape seen once per screen; the brand token is chrome — drop
  indicators, rings, the active tile, a copied checkmark — drawn two pixels wide against white in a
  hundred places. Amber only reaches contrast there by darkening into a brown that no longer looks
  like the logo, and its tints read as a warning colour. The blue is a little more saturated than it
  was (`oklch(0.55 0.24 260)` light, `oklch(0.74 0.17 258)` dark) and the active tile's tint deepens
  to 30% in dark, because at 20% over a near-black ground it read the same as the plain grey an
  _open_ group wears.
- **The login and invite screens wear the mark**, and both forms now put `name` on every field. A
  password manager parses a form the way a server would: a field it cannot submit is not a credential
  however it is labelled, which is why Chrome ignored the pair. The password input also stays in the
  DOM (disabled) while a second factor is asked for — a form that loses its password field mid-flow
  never gets the offer to remember it.
- **`npm run set:password -- <email> [password]`** is new. `seed:admin` only ever creates, on purpose,
  so the forgotten-password case had no answer. It revokes the account's live sessions with the
  change, and allows a short password only when `NODE_ENV=development` — which is also why the
  development admin is now `admin`/`admin`, in `.env` and in `playwright.config.ts`, which loads
  `.env` so the suite signs in with whatever that machine's admin actually uses.

### The start page, and what it replaced

A second pass over the shell, from live use — the sequel to the one above.

- **A pane with nothing in it is now the start page**, not a sentence about the sidebar. The old empty
  state was drawn by `LayoutRoot` _instead of_ the pane tree, so it had no tab strip and no drop
  handlers: the one moment when "drag something out of the sidebar" is the obvious next move was the
  one moment when nothing happened. `LayoutRoot` now renders the pane tree whether or not the group
  has tabs, and `EditorPane` shows `components/start/StartPage.vue` when it is empty.
- **Tabs have a `+`**, and what it opens is a **start tab**: `LayoutTab.containerId` is nullable in the
  protocol, so a tab with no container behind it is expressible and moves, reorders, closes and
  restores like any other. Opening anything from a start tab takes its place, the way a browser's new
  tab page gives way to what you opened from it (`openTab`'s second replace rule, beside the preview
  one). A pane keeps at most one; pressing `+` again shows the one it has.
- **The start page is one search box**, live as you type. It had a second box for the agent for about
  an hour; two boxes mean deciding which one you are in before you can type, for a thing that already
  has a button in the corner of every pane. The agent's half is gone, and `state/start.ts` is a term
  seed and nothing else.
- **The filters are pills with menus** (`FilterBadge.vue`, volz-tool's filter bar, which is Google
  Drive's): grey with the name of what they filter when off, spelling out their values with a joined ✕
  when on. _Changed_ carries the ranges people actually mean (today, last 7/30/365 days) as well as
  two date fields. The always-open panel it replaced was a third of the page spent naming filters
  nobody was using. `popover` came from the shadcn CLI for it.
- **_Inside_ is a real picker.** `ContainerTreePicker.vue` browses the tree — chevrons, lazy children,
  local expansion state so the sidebar behind it does not move — and takes over with index results the
  moment anything is typed, with the loaded tree's title matches merged in so a container created a
  second ago is findable before the index has caught up. `ContainerPickerDialog` is now a dialog around
  the same component, so `UiApi.pickContainer` and the document plugin's embed flow got it too.
- **A filter is a query on its own.** `q` may be empty (protocol + `SearchService`): with at least one
  filter the scan drops `tsv @@ tsq` and ranks by last change instead of relevance, and the snippet is
  the head of the body rather than a headline with nothing to highlight. With neither words nor
  filters the answer is empty — listing the instance is not what a blank box means.
- **With nothing asked for, the page offers what you keep opening.** `state/recents.ts` is a frecency
  shortlist in local storage (a count that halves every fortnight), recorded in the shell's one door,
  `openContainer` — so a sidebar click, a hit, a deep link and a plugin's `ui.open` all count once.
- **`/search` and `SearchView.vue` are gone**, and so is the rail's search tile. The palette's "search
  everything for …" and `Mod+Shift+F` both open a start tab with the term already in the box
  (`state/start.ts` seeds it, addressed to the tab it just made). `Mod+K` is unchanged; `Alt+T` is new.
- **The agent's chat is lazy.** Opening the panel used to `POST /api/chats` before it had drawn, so
  every glance left an empty conversation in the `Chats` directory, the recent list and the index. The
  panel now opens a _draft_ (`DraftChat.vue` — the blurb and a live composer over no container) and
  `createChat()` runs with the first message.
- **The agent's button left the rail** for a floating one in the bottom right corner of the panes,
  beside the panel it opens rather than diagonally across the window from it. Rounded square, spark
  rather than a robot, and it stays put while the panel is open because it still closes it.
- **The page itself never scrolls again.** `vue-sonner` ships its positioning in a stylesheet nothing
  imported, so `[data-sonner-toaster]` was `position: static` and every toast laid itself out _in the
  document_ under the shell — which is why the window sometimes grew a scrollbar, and a horizontal one
  at that: a 356px toast is wider than the shell may be squeezed. `main.ts` imports
  `vue-sonner/style.css` (not the CLI-owned component), and `ShellView`'s root clips whatever else
  ever tries.

### The agent stops being a room of its own

- **The agent is a tab now, and only a tab** (§8.1). The split panel on the right was the one part of
  the shell that did not obey the shell's own rules — it could not be moved, split, reordered or sent
  to a second pane, it carried an "open as a tab" button that was an admission the tab was the better
  shape, and it spent a strip of every window on a header saying `Agent` beside a close button the tab
  strip already draws. `AgentPanel.vue` is gone, and with it the panel's width, collapse threshold and
  resize handle in `state/shell.ts`.
- **A container-less tab now has a `kind`.** `layoutTabSchema.kind` is `"start" | "chat"`, read only
  while `containerId` is null — except by the agent, which keeps `chat` on its tab once the
  conversation exists. That is what makes "the agent's tab" a thing the layout can name: how _new
  chat_ knows which tab to empty, and how the corner button finds a conversation already on screen. A
  chat that merely happens to be in a tab (a fork, one clicked in the sidebar) is not it. The other
  consequence is in `openTab`: the browser's give-your-place-away rule now applies to `kind: "start"`
  only, so opening a container while a half-written question is in front no longer eats it.
- **The draft's first message points its own tab at what it created**, through
  `setTabContainer` — one tree function, which also drops a second tab in the pane showing the same
  container, since that is the one mutation that could produce one.
- **A new view group opens on the start page.** `createViewGroup` seeds a start tab instead of sending
  `emptyLayout`. An empty group used to render a tab strip with no tabs in it above the same start
  page — a bar whose only content was the news that there was nothing open. Two e2e assertions counted
  on `layout-tab` being 0 to mean "nothing was opened" and now count 1 "New tab" instead.
- **An empty conversation is centred**, draft or not: `ChatBlurb.vue` over a `ChatComposer` with
  `docked: false`, laid out by `ChatView`/`DraftChat` in the middle of the pane. The composer is
  `max-w-3xl` and centred in both placements, which is the transcript's own column — a send button a
  hand's travel from the last word of the answer above it was the previous state.
- **Timestamps are live and relative everywhere** (`components/RelativeTime.vue`, vueuse's
  `useTimeAgo` on a one-minute clock), with the absolute moment on the `title`. It replaced a
  hand-rolled `Intl.RelativeTimeFormat` walk in `NotificationRow`, a `toLocaleDateString` in
  `SearchHitRow` and a `toLocaleString` in `AdminSection`.
- **The start page scrolls its results, not itself**, and pages by arriving at the bottom
  (`useIntersectionObserver` on a sentinel, `root` being the pane's scroller rather than the window).
  The "Show more" button is gone, and so is the `Find something.` line under the mark.

### The suites run in parallel

`npm run check` was two and a half minutes of tests; it is about forty seconds. Nothing was skipped or
loosened to get there — what came out was four things that made parallelism unsafe, and each of them
was a real bug or a real limit.

- **Vitest runs its files in parallel** (`fileParallelism: true`). The comment saying it could not —
  "suites share one database" — had stopped being true: every integration suite namespaces its rows
  behind `const prefix = \`<suite>-${Date.now()}\`` and deletes by that prefix, so no suite can see
  another's. 22s → 4s.
- **Playwright runs a worker per spec file, each with an account of its own.** That is the part that
  needed building: almost everything a spec touches is per user — the view groups `resetLayout`
  deletes, the `Tests` directory, the private root the sidebar draws, the ACL search filters by — so
  on one shared account the workers delete each other's tabs. `globalSetup` provisions
  `e2e-w<n>@note.local` through the invite flow (kept between runs) and clears each one's fixtures;
  `e2e/fixtures.ts` picks this worker's from `TEST_PARALLEL_INDEX`, so every spec signs in exactly
  the way it always did. `fullyParallel` stays **off**: a file is the unit of isolation.
- **Two more rate limits are configurable now**, for the same reason `LOGIN_RATE_LIMIT` already was.
  `/api/auth/refresh` and the plugin asset proxy are both unauthenticated by necessity — a refresh
  cookie _is_ the credential, and `import()` cannot carry a header — so neither can be counted per
  account, and eight workers share this machine's address. Both showed up as plugin views that never
  mounted, in whichever spec happened to be loading when the minute filled, which is exactly the sort
  of failure that gets blamed on "flaky tests" for a week. `REFRESH_RATE_LIMIT` and
  `PLUGIN_ASSET_RATE_LIMIT`, raised in `playwright.config.ts` and in `.env` for a reused dev server.
- **A real bug fell out of it.** Creating a container from the _tree's_ empty-space context menu left
  the menu's focus restore to land on the scroll viewport a moment later, which blurred the rename box
  that had just appeared — and `ContainerRow` reads a blur with a real `relatedTarget` as "the user
  clicked away", so it committed `New directory` and vanished. `ContainerRow` has suppressed this on
  its own menu since the beginning; the tree's menu is the second door to the same action and never
  got it. It only bites when the create round trip is slow enough for the box to appear before the
  menu has finished animating away, which is why it read as an occasional flake rather than a bug.

### View groups belong to the browser until they are pinned

Four changes to what a view group _is_, all from the same complaint: the shell was treating "which
tabs this window has open" as though it were a document.

- **A new group has no tabs.** It is the start page and nothing else — no strip, because a bar
  carrying one "New tab" pill above a page that is itself the offer to open something is furniture
  describing its own emptiness. Opening anything, or the agent, makes the first tab (§6.3). The strip
  is `v-if`'d on the pane having tabs, which is only ever the root pane: `normalize()` prunes an empty
  pane out of a split.
- **The last group does not close under you.** §6.1 still closes a group when its last tab does, but
  not when it is the only one open: the successor would be a new empty group in the same place showing
  the same page, so the whole event was a flicker that threw away the group's name and icon on the way
  past. An empty group is a fine thing to be now that it is the start page.
- **Only pinned groups are on the server** (`lib/local-view-groups.ts`). A saved layout belongs to the
  account and should be the same on every machine; an unpinned one is where _this window_ is pointing,
  and syncing that means the tabs opened on a laptop reorganise the desktop left running at home. The
  store treats this as a question about transport and nothing else — one `groupsById`, one debounce,
  one `save()`, two destinations — and local ids are `local-<uuid>` so that "which side of the wire is
  this" is a total function of the id rather than a flag to keep in step. Pinning is the one crossing:
  a POST, then the local row is dropped and the id it had is swapped for the server's.
- Everything read back out of storage is treated as hostile — it is JSON a user can edit, written by
  a version that may be older than this one. `reviveGroup` drops what it cannot make sense of, checks
  the layout with the same `validateLayout` the server uses, and refuses a row claiming to be pinned.

### One tooltip in the product

The table plugin's buttons used `title`, and a native browser tooltip in an application that has a
designed one is immediately recognisable as a control nobody finished. Plugins cannot reach the
shell's reka tooltip — their buttons are inside a shadow root, so there is no trigger element out
there to wrap — so the platform offers one: `ui.tooltip(element, label)`, drawn by the shell in its
own DOM (`components/PluginTooltip.vue`), returning a detacher, taking a ref so that "Column 3" can
become "Column 2" without being reattached.

`v-tooltip` is the same thing as a directive, for the shell's own three cases where a wrapper
component is the wrong shape: an element that is already somebody else's `as-child` trigger, an
element mounted inside a plugin's shadow root, and a long list of small controls. **That first case
was a live bug.** The rail's view group tile was a `ContextMenuTrigger` wrapping a `TooltipTrigger`
wrapping the button, and with two `as-child` primitives on one element the context menu lost the
pointer position it anchors to: right-clicking a tile opened its menu at `y = -358`, off the top of
the window, so "Save as pinned layout" could not be reached at all. One trigger, and it opens at the
pointer.

`title` is gone from the shell as well — tabs, sidebar rows, embedded container headers, the icon
picker, and `RelativeTime`'s absolute-date hover. Everything in `App.vue` now renders inside the
`TooltipProvider`, which the dialogs were outside of: reka's trigger _injects_ that context rather
than defaulting, so a search hit's timestamp threw while rendering and took the whole list down with
it.

### The table's cells are just content

`Embed a container in this cell` is gone, along with `CellEmbed.vue`, `addCellEmbed` and the `embed`
block kind. A cell is a text container of its own — which is what buys the pipe, the newline and the
concurrent edit that a `|`-separated line cannot have — and that is all it is. A document written by
the older version still opens: `cellText` checks the block kind, so a leftover embed contributes
nothing and is not rendered.

Two smaller things in the same pass. Hovering a **row** grip now lights its row, which hovering a
column grip had always done for its column — and both highlights survive the pointer travelling from
the grip to the menu, or the answer to "which row am I deleting" disappears on the way there. And a
table opened in a tab of its own has the inset every other full-page container has (`note-table-page`,
`full` only): embedded, it still takes the margins of the text around it, because the grid's left edge
lining up with the paragraph above it is the thing a reader notices.

### A pass over the small things that were wrong

Eight fixes from a session of looking at the running instance, none of them large and three of them
bugs rather than preferences.

- **The code block's copy button is an icon**, drawn with lucide's own paths rather than by giving the
  editor package an icon dependency for one button. The word "Copy" sat on top of the code.
- **The agent's composer is one colour again.** The field's dark variant is a 4.5% white wash — nothing
  against a page, unmissable inside a card — so the box was one colour above the fold and another
  below it, with the seam across the middle.
- **The icon picker offers every lucide icon**, read from lucide's own index rather than from a
  shortlist kept by hand; the shortlist survives as what the grid opens on. Two bugs fell out: the
  grid ran out of the bottom of the dialog, because a scroller sized at `100%` cannot resolve against
  a `max-height`, and the picker's names are derived from the export names and checked by
  round-tripping through `resolveIcon`, so a name it offers is a name that resolves.
- **`Mod+T` opens a new tab**, alongside `Alt+T`. A browser tab keeps `Mod+T` for itself and never
  delivers the event; an installed window and the desktop shell (ADR 0002) do, and there it is the
  key people actually reach for. The palette advertises `Alt+T`, which works everywhere.
- **Menu items have icons**, in all four menus the shell has. Which turned up the reason one of them
  looked different: `ContextMenuItem` mutes its icons with `[&_svg:not([class*='text-'])]`, meant as
  "leave a coloured icon alone" — and lucide writes the icon's own name into its class list, so
  `lucide-file-text` matched the escape hatch and **"Document" was the one entry in the New… menu
  drawn in full black**. Every icon in a menu now names its colour explicitly.
- **"Save as pinned layout" is "Save layout".** Pinning is what the code calls it.
- `ChatToolbar`'s history button had the same doubled `as-child` trigger that sent the rail's context
  menu off the top of the window; it uses `v-tooltip` now, like the rail.

### An embed says whether it can be edited

`!embed[…]{mode=embed,edit=on}`, set from a `⋯` menu in the corner of the embed, and **off by
default** — which is a change: an embed in an editor used to be editable always.

The flag lives in the source rather than in a setting, and that is the whole design: it moves with the
text under a CRDT splice, undoes with it, copies when the text is copied, and is the same for everyone
who opens the document. The menu is therefore built by the _widget_ — turning editing on is an ordinary
edit to the document, and the shell has no way to write into a document it is only mounting a container
into. The range is resolved at click time rather than remembered, because a widget survives edits
elsewhere (that is what `eq` is for) and a position captured when it was built has since moved.

`readonly` remains a clamp on the way down: a reading surface stays read-only whatever the flag says,
and nothing here makes a container editable by somebody who may not edit it. Inline embeds have no
menu — a chip inside a sentence has nowhere to put a button and nothing to gain from being editable.

### Containment, links, and one drop meaning one thing

A container type now says **where it may live** (`creatableIn`, which was already there and now
governs moves as well as creates) and **what it will hold** (`contains`, new). Both ends have to
agree. The three rules that motivated it are all one-sided, which is why one list could not have
expressed them: a table belongs in a document, a chat belongs in a `chats` folder, and a `chats`
folder holds nothing but chats. `chats` is a new built-in type — the agent's folder used to be a
directory found by its title — and migration 0007 converts the one every account already has.

A drop the rules refuse is not a dead end. A type marked `referencable` leaves a **link**: the new
built-in type, a real row with a `link_target_id`, its own place among its siblings and its own ACL,
and nothing else of its own — title, icon, children, content and what a click opens are all the
target's, resolved when the row is drawn. `ContainerHost` resolves a link before it mounts anything,
so a tab, an embed and a sidebar click all get the target without any of them knowing. Links follow
their target into the trash and back out, a link to a link collapses to what that one points at, and
they are never indexed (the target already is).

That made the sidebar's **cut / copy / paste / paste reference** possible, because each of the four is
just a containment question with a different verb. Copy is **shallow** — the container's own content
and none of its children — so a copied page embeds the same containers rather than a second set of
them, and `copyable` is false for the types where even that is meaningless (a chat, a file, a
directory). The clipboard is the sidebar's own; nothing crosses to or from the system one.

Two drag behaviours changed with it. The insertion point is now a **line between two rows** rather
than an inset shadow on one edge of one — a row is a rounded rectangle, so an edge shadow curves round
its corners and reads as half a border. And a container dropped into the layout does **exactly one
thing**: a tab strip takes it as a tab where it was dropped, a pane's border strip splits, and the
middle of the body goes to whatever is open there — a document takes it as an embed (`acceptsEmbeds`),
anything else opens a tab. The pane decides on the capture phase and stops the event when the answer
is its own; before that, dropping on the edge of an open document split the window _and_ left an embed
behind.

### The editor learns to be an editor

Nine changes to the document editor, of which three are about the caret and were the same bug wearing
different clothes.

**Arrow keys.** `atomicRanges` was handed the _whole_ decoration set, so every styled span — emphasis,
a code span, a link — was one indivisible object and → jumped from one side of a bold word to the
other. The inline pass now sorts what it makes into two: things that _style_ text, which the caret
walks through like any other text, and things that _stand in for_ source (a hidden marker, a checkbox,
a bullet, a badge), which it crosses in one press. In the other direction, a block embed used to be
stepped clean over; it is entered now — ↓ into a table lands in its first cell, and ↓ off the last cell
comes back out below the embed. That is a DOM contract in `@note/plugin-api` rather than an API call:
the container marks its first and last caret stop with an attribute and fires a composed event when the
caret leaves, because the two ends are in different shadow roots and neither holds a reference to the
other.

**A selection** is `--accent` now — the colour a selected sidebar row and the active tab already wear —
instead of CodeMirror's lilac, which was unreadable over this editor's text. It had to be a theme
rather than a rule in `style.css`: the base theme's selector is four classes deep and adopted
stylesheets lose ties to a shadow root's own `<style>`. And a selection brings up a **format bar**
(bold, italic, strikethrough, code, link) whose edits come from `toggleFormat` in `@note/editor-model`,
which parses the source: it splits a span the selection sits inside, absorbs spans the selection
contains, and keeps whitespace outside the markers. Thirteen unit tests, because "insert `**` at each
end" is wrong in more ways than it is right.

**References.** `!embed[…]{mode=link}` — which the model has always had — now renders as a badge: the
container's icon, its name, a click that opens it. Drawn by the shell through a new `reference` render
mode, so the ACL check, the icon and the title are the same ones every other embed gets, and a host
only needs an id and an element. `/reference` and `/embed` **search inline**: typing past the command
turns the slash menu into results, which replaced a modal picker opening over the document you were
writing in.

**Also**: a right-click menu (cut, copy, paste) in place of the browser's; embeds in a document are
always editable — what is embedded in a page is part of the page, so yesterday's `edit=on` flag is
gone; tables have rounded corners (which needed `border-collapse: separate`, since a collapsed border
belongs to neither cell and ignores a radius); and the code block's copy button is bigger and no longer
clipped by the block's top edge.

### Milestone 7 — accounts: mail and RocketChat

**Accounts are containers people add.** A mail account or a chat server is created from the sidebar's
"New…" like anything else, and then asked a few questions: the shell generates that dialog from the
type's `configSchema`, so `requiresConfiguration` — declared in manifests since M2 and read by nobody
— finally has a consumer. The answers land in `container.config`, the column that has carried the
comment "mail account, wiki URL, chat login" since M1.

**A password is not settings.** A manifest names which properties are `secrets`; the platform strips
those out before storing anything and keeps them in `container_secret`, encrypted (AES-256-GCM, key
from `SECRETS_KEY` or derived from `AUTH_SECRET`), with the container id and property name bound in as
additional data. **No route returns a secret to a browser.** A user writes one and is afterwards told
only that it is set — the dialog says "Unchanged" and means it. The plugin's own service reads it.

**Both directions of D9 exist now.** A service could already call the platform; it could not write
_content_ (it holds no CRDT documents, and the gateway refuses binary frames from one on purpose), and
nothing could call _it_. So: `PUT /api/containers/:id/content` writes markdown through the same
`crdt.mutate` full-peer path the agent uses — the same code, lifted into `containers/content.ts` — and
`POST /api/plugins/:id/rpc` forwards an action to the plugin's backend after checking the caller's
permission on the container. All of it is ADR 0010.

**The rule for what a service may touch grew one clause.** It reaches its own types, and — this is
new — a container inside one of its own when _both_ manifests name each other explicitly: `file`
declares `creatableIn: [… "mail-message"]` and `mail-message` declares `contains: ["file"]`. A
wildcard does not count. Without it a mail service could mirror a message and not its attachment; with
only half of it (create but not list) it created the same attachment on every pass.

**Mail** (§7.6, D11): `MailProvider` behind IMAP/SMTP, mirroring account → folder → thread → message
as real containers. The service keeps no state — which folders exist and how far each has been read
live in the tree — so it is disposable. Nothing bulk-loads: a folder is first read as a window of its
most recent mail and then only for what arrives. Threading is by `References`, never by subject.
A body is markdown declared `document@1`, so a mirrored mail is searchable, agent-readable and
embeddable the moment it lands. Attachments are File containers flagged `unsafe`. Replies are written
in the real document editor and rendered to mail-safe HTML by the platform's own projection.

**RocketChat** (§7.7): server → channel → message, the same shape, over the REST API the official
clients use. Uploaded files are kept locally because RocketChat's retention deletes them, which is the
half §7.7 calls out as _especially_ important.

**Three bugs the browser found that the tests did not.** Two mirror passes could run at once — the
poll timer, a reconnect, "Check now" — and each stored the same attachment, so one mail arrived with
three copies of one file. `jsonb` reorders keys shortest-first, so a generated form asked for the host
and the port before the address and the password (the manifest column is `json` now, migration 0009).
And the shell's floating agent button sits over the bottom-right corner of every pane, so the chat
composer's Send button could not be clicked at all — the shell exposes `--note-inset-bottom-end` for
that corner now, inherited through every shadow root.

### The agent gets a column, and two things M7 got wrong

**The agent opens beside your work, not on top of it.** Pressing the button makes a pane of its own at
the right-hand edge of the layout — full height, beside everything that is open — instead of a tab in
whatever pane happened to be focused. `splitRoot()` in `lib/layout-tree.ts` is the new operation:
`splitPane()` halves the pane it is given, so an agent summoned into a window that was already a row
of two landed inside one of them. A tab in the pane that is there is the **fallback**, for a window
too narrow to hold both — `state/agent.ts` decides, from the measured pane area (`paneAreaWidth`, kept
by `ShellView`), a 380px minimum for the column and 420px that every pane already open has to keep.
The column does not take the focus: "where the next tab opens" stays where you were reading.

**The button hides while the agent is on screen**, because it floats over exactly the corner the
agent's own composer is in, and `--note-inset-bottom-end` goes to zero with it — the corner belongs to
a plugin again. The same collision one level in: the new-chat and recent-chats controls are absolutely
positioned over the transcript, which is invisible in a wide pane (they sit in the margin beside the
reading column) and lands on top of the first message in a 380px one. The transcript reserves that
strip now.

**A chat upload could not become a File.** `rocketchat-message` declared `contains: ["file"]` and the
file plugin did not name it back, so the mirror was refused by exactly the mutual-naming rule this
milestone introduced — every RocketChat attachment failed, silently apart from a log line, and the
pass stopped there. Mail was right because mail is where the rule was written. It took a real upload
in a real channel to find; both unit suites use fake platforms with no ACL in them.

**Neither plugin service could read its own token.** They read `NOTE_SERVICE_TOKEN` while `.env` (and
`dev.mjs`'s message) said `MAIL_SERVICE_TOKEN`, and `tsx service/main.ts` loaded no env file at all —
so `npm run dev` printed "exited with code 1; continuing without it" for both, every time, and mail
and chat quietly did not work. They take `<PLUGIN>_SERVICE_TOKEN` first now and load the repo `.env`
themselves. One `.env` carries a token per service, so a shared name could never have worked.

### The mail reader learns what a mail actually is

**A mirrored mail is stored twice now, and the second copy is the sender's own HTML.** Everything
above `imap.ts` still works from the markdown turndown produced — it is what search indexed, what the
agent reads and what a copy-paste yields — but that is not the mail. An invoice is its columns, a
newsletter is its layout, a signature is its logo, and turndown flattens all three. The original goes
into a blob on the message container (`config.htmlBlobId`, marked `unsafe` like any byte nobody chose
to receive) and `MailBody.vue` draws it whenever it exists. (It offered an "As sent" / "As text"
switch at first; see "The reader stops asking questions it knows the answer to" below for why that
went.)

**Three layers make a stranger's document safe to look at**, and it is worth knowing why there are
three, because each fails in a different way: a `sandbox`ed iframe without `allow-scripts` (no
scripts, whatever the markup says, whatever the sanitiser missed); a CSP of its own inside that
document, `default-src 'none'`, so nothing loads even if markup names a URL; and a sanitiser
(`src/html.ts`) that strips scripts, frames, forms, event handlers and `javascript:` URLs before any
of it gets that far. `test/html.test.ts` is the only suite in the repository that needs a DOM
(`// @vitest-environment jsdom`), because the sanitiser parses with `DOMParser` and a security
boundary tested against a hand-rolled matcher only agrees with itself.

**Remote images are held back until somebody asks, and the fetch happens in the service.** A remote
image in a mail is a read receipt. Plugin code is held to `img-src 'self'` (D4) so the browser
_cannot_ make that request — which is the right shape anyway: the `loadImages` RPC fetches them
server-side with no referrer, stores them, and the reader inlines them as `data:` URIs. `data:` and
not a URL of ours, because `img-src data:` is the whole of what that document may load. The mail's
own `cid:` parts are the opposite case — they arrived with the message, so they are resolved from the
stored attachments and shown without asking, which is why `MailAttachment` carries a `cid` now.

**The mirror went silent whenever a mailbox was rebuilt, and had done since it was written.** IMAP
uids only mean anything under a `UIDVALIDITY`, and the mirror stored the high-water mark without it.
When the development GreenMail restarted and its uids began again at 1, "everything after 7" matched
nothing — for ever, looking exactly like an empty inbox rather than like a failure. `fetchRecent` now
takes and returns the validity, a change resets the mark, and the baseline for advancing it is zero
in that case (otherwise the mark stays above every uid the server has and the folder re-reads its
window every minute). This is the bug to remember when a real Exchange mailbox is restored from
backup in M9.

**A message's children are not all attachments.** A `mail-message` is a `document@1` container, so the
document projection creates a `document.section` per heading in its body (ADR 0011) — a newsletter
with an `<h1>` listed its own heading as a file. The attachment strip filters to `type === "file"`.

**The folder view is two columns when there is room.** §7.6 always asked for it; every click used to be
a tab, so reading five mails left five tabs. The split is drawn _inside_ the folder's own view with
`ui.embed`, not by asking the shell for a pane — a plugin arranging its own surface is its business,
a plugin placing its successor in the shell's layout is not, and `ui.open` is still the only way out
to a tab. Under 900px of pane, a click still opens one. With a thread open the list is fixed at 24rem,
which is under the rows' 44rem container query, so they are in their stacked three-line form by
construction rather than by a second decision.

**Rows say what a mail is about.** The mirror writes a `preview` into each message's config as it
stores the body, so the list can show the opening words without opening anything — the property the
whole config-drawn list depends on. Messages mirrored before this have their bodies read once, capped
and after first paint. Senders get an avatar: initials on a colour hashed from the address, _drawn_
rather than fetched, because an avatar lookup keyed by an address is a tracking pixel in better
clothes and `img-src 'self'` forbids it anyway.

**Reply, reply all and forward** are three pure functions in `src/compose.ts` — reply-all removes this
account (a reply-all that copies you sends you your own mail, and on a mirror that re-reads the
mailbox it grows the thread every time you answer), forward quotes the original, carries the
attachments and drops the threading headers. Forwarded attachments are read by the _service_ from the
platform rather than re-uploaded by the browser. Subjects gain exactly one prefix; `AW:`, `SV:` and
`FW:` all count as one already being there. A bare address in the quoted header rendered as **nothing**
in the editor, so every forward went out with an empty `To:` line — addresses are in angle brackets
now, which is the autolink form markdown defines.

**Threads and messages are draggable** (ADR 0012), through `dataTransfer` and the shell's window-level
listener, so a mail can be embedded in a document or dropped on the agent.

**`scripts/seed-mail.mjs`** puts eight deliberately awkward mails into GreenMail — newsletter, invoice
with a PDF, inline `cid:` images, tracking pixel, a hostile mail carrying a script tag and a
`javascript:` link, a plain-text mail, a three-deep quoted thread, and a mail whose pictures are
**all** remote (a wide photograph, a portrait beside text, a CSS background, a slow one and a tracking
pixel, each labelled) so that "nothing is fetched until somebody asks" can be seen rather than
assumed. `SEED_MAIL_ONLY=remote` sends that one alone instead of all of them again. Remember
`docs/STATUS.md`'s own warning: mirrored mail in this database breaks three search integration tests,
so delete the account before `npm run check`.

**The plugin services had no `--watch`**, so every service edit needed the whole dev stack restarted
before it took effect. Both use `tsx watch` now.

### The reader stops asking questions it knows the answer to

**A mail nobody has answered is no longer a thread of one.** Every mirrored message used to get a
thread container wrapped around it on arrival, which put a level in the tree holding exactly one thing
for ever — for a receipt, a newsletter, a notification, which is most mail. A message now sits in its
folder as itself carrying `config.threadKey`, and `MailMirror.promote` builds the thread and **moves**
the original into it the day a reply arrives (moves, so an embed or a search hit pointing at that mail
still points at it). `collapseSingles` unwraps what the old shape left behind, once per folder, marked
by `config.singlesCollapsed` so it is not a listing per thread on every poll. The manifest had to
learn the same thing: `mail-folder` now `contains` `mail-message`, and the platform refused the
promoting move until it did — the containment check doing exactly its job.

`MailMessage.vue` is therefore the common case rather than the odd one, and has what a reader of a
single mail needs: the sender's avatar, a drag handle, and the composer. Reply, reply all and forward
moved into `MailComposer.vue` so both shapes have them, and it finds the account by walking up until
the type says `mail-account` — a mail is two levels under it or three, depending on whether anybody
replied.

**The frame measures itself, and that is why `allow-same-origin` is now in the sandbox list.** A mail
sat in a fixed 28rem box with a "Show more" that opened it to 85vh, so a three-line mail was followed
by half a screen of white and the button did nothing but add more of it. An iframe cannot report its
height; the host has to measure it, which needs access to the document. The dangerous pairing is
`allow-scripts` **with** `allow-same-origin` — a document that can run code and reach its host's origin
can remove its own sandbox — and there is no `allow-scripts` here, so there is nothing in the frame
that could use the origin. `script-src 'none'` is stated in the document's CSP as well now rather than
left to `default-src`.

Two things about the measurement are worth keeping: it reads **`body.scrollHeight`, never
`documentElement.scrollHeight`**, because the latter is at least the height of the viewport it is
displayed in — the frame — so it answers with the height it was just given; and the document sets
`display: flow-root` on `body`, without which a child's bottom margin collapses through it and a float
is not counted, and the last line of a mail is clipped by a frame sized to fit it.

**The reading pane and the embed caption were two bars saying one thing.** `ui.embed` takes a
`chrome` option now (`"card" | "none"`, defaulting to the embedded type's own `embedChrome`), so a
host that has already drawn a caption can say so; the mail reader puts the subject, the message count
and the close/open-in-a-tab controls in one strip.

**Loading a mail's images is a decision, and decisions are remembered.** `loadImages` stores each
image as a **file container** of the message with `config.remoteUrl` — bytes in this product are
containers, permissioned like the message they belong to — and marks the message `imagesLoaded`. On the
next visit the reader resolves those containers and inlines them without asking, and the service serves
a repeat request from what is stored rather than fetching again: every extra fetch would tell the
sender "opened again, at this time" as loudly as the first. They are deliberately _not_ listed in the
attachment strip, which is what the sender attached; a newsletter has fifteen of them.

**Attachments are draggable** — they were the one card in the platform that could not be picked up.

**The plugin restates the platform's scrollbar** (`::-webkit-scrollbar` + the `@supports` guard), as
`table` and `editor-document` do, and so does the mail frame's own document: a stylesheet is adopted
per shadow root and a frame inherits nothing at all, so both were drawing the operating system's bar.
Embedded, the mail views drop to `height: auto` so the host owns the scrolling instead of two bars
sitting side by side.

**A converted body still names the sender's image URLs**, so rendering the markdown while the HTML
loaded fetched them from _this_ page, where the platform's CSP refused them one console error at a
time. `MailBody.vue` decides from `config.htmlBlobId`, which is known synchronously, instead of from
the markup, which is not.

### A view's state stopped dying every time the layout moved

**Opening a pane below another one wiped what was in the one above** — a half-written prompt, the mail
open beside a folder's list, the scroll offset of both. Nothing about those views changed. The pane
tree is rendered recursively, so a leaf that becomes a split is a different _shape_ at that position:
`LayoutNode` switches from an `EditorPane` to a panel group containing one, and Vue cannot carry an
instance across that. The pane id and the tab id are the same throughout; every `ref` inside the
components is not. Dragging a tab into another pane, closing a pane so its sibling is promoted, and a
tab falling out of `EditorPane`'s six-instance window all do the same thing.

**ADR 0013** is the fix and `state/view-state.ts` is the whole of it: a map of view key → named `Ref`s,
outside the components, handed back identical to whatever is built next. Keys are views —
`tab:<id>`, `pane:<id>` for what an empty pane shows, and `tab:<id>/<containerId>` for an embed,
resolved by the same walk out through the shadow roots that stops a document embedding itself.
Released when the layout no longer has that tab or pane; capped at 400 as a backstop; never persisted,
because a reload is a new session.

Plugins get it as **`ctx.view`**, since a plugin's instance is rebuilt for exactly the same reasons.
What now survives a rearrangement: the agent's draft (and the model chosen for it), the start page's
search term, and in mail the filter, the open conversation, the list's scroll offset, which messages
of a thread are expanded, and an unsent reply with its recipients. `e2e/shell.spec.ts` pins it down
with a liveness probe on the composer's DOM node — the probe is gone afterwards, proving the instance
really was rebuilt, and the text is there anyway.

**It does not make a rebuild free.** CodeMirror's undo history and an iframe's loaded document live in
DOM nodes, so a document editor being split still loses its undo stack. The answer to that is the
option ADR 0013 records and does not take: mount every live tab once and `<Teleport>` it into the pane
that owns it. View state would still be right afterwards, because instances are torn down for reasons
a teleport cannot prevent.

### One mail, and one divider you can pull

**A thread and a single mail were two different-looking things**, and the boxed one was worse: each
message in a conversation was a bordered card with a grey bar on top, which reads as a list of objects
rather than as a sequence of messages — and the frames were what invited each message to scroll inside
itself. `MailEntry.vue` is now the whole of how a mail looks; a thread draws several of them separated
by a hairline, collapsed to one line each until they are opened, and a lone mail is the same view with
one in it.

**The reading frame is exactly as tall as the mail.** It was capped with a "Show more" under it, which
is what a client does when it cannot measure a message — and this one can. What the cap actually bought
was a second scrollbar inside the one the reader was already using. Long conversations are dealt with
where they should be: the messages you are not reading are collapsed.

**The folder's separator is draggable**, and where it is left is view state (ADR 0013), so it survives
a split. That made three resizers on one screen with three appearances — the sidebar/agent edge
(`PanelResizer`), the border between panes (shadcn's `ResizableHandle`), and this one. There is now one
description of a divider you can pull: **`.note-resizer`** in `client/src/index.css` — a one-pixel line
in `--border`, a hit strip either side of it, and a `--brand` highlight that fades in under the pointer
and goes solid while it is dragged or focused. `PanelResizer` wears it, `PaneResizer` (a wrapper of
reka's handle, because `ui/` is CLI-owned) wears it, and the mail plugin restates it inside its shadow
root exactly as it restates the scrollbar.

### The sidebar follows the panes

**Switching tabs moves the tree with you.** The selection lands on what the tab in front is showing,
every level above it opens, and the row is scrolled into view — VS Code's auto-reveal, and what
mdeo-cloud does. It is `components/sidebar/auto-reveal.ts`, watching one new computed,
`activeContainerId` in `state/layout.ts`, and there is no setting for it: the tree has no other job
while a tab is in front of the user, so the alternative is not "less interference", it is a tree that
answers "where is this?" about the wrong thing.

Two details are the whole of it. The row usually **does not exist yet** when the tab comes forward —
the levels above it open one fetch at a time — so the reveal waits for it to appear rather than
scrolling once and hoping; a newer tab switch cancels an older walk. And a reveal is **skipped when
the selection already points at what is showing**, which is what makes clicking a link (§2.3) still
leave the highlight on the row that was clicked instead of jumping three folders away to the target.

Rows now publish `aria-selected`, which is what a `treeitem` is supposed to do and what the e2e test
reads.

### RocketChat becomes a chat client

The mirror worked and the view did not: one flat list of rooms in the tree, a transcript with a name
and a time on it, and a composer. What §7.7 asks for is the thing people already know, so this is now
RocketChat's own shape — **rooms on the left in sections, the conversation in the middle, a thread
beside it, and the message box at the bottom**. Everything below is in `packages/plugins/rocketchat`.

**The sections are containers.** `rocketchat-group` is a new type: _Discussions_, _Channels_,
_Direct messages_, created lazily by the mirror when a room first belongs in one. They are folders in
the tree that expand like any other, and they **open**, into the same rail with one section in it —
which is what makes them worth having rather than three labels. A server is no longer `structural`:
it opens into the whole client. A tree mirrored before this is carried across by `ensureRoom`, which
_moves_ a stray room into its section rather than making a second copy of it.

**A discussion is a room with a `prid`**, not a channel with an odd name, and a direct message is
titled after the person rather than after the pair of usernames. Both come from `subscriptions.get`,
which is what RocketChat's own sidebar is drawn from and the only place four of these live: `fname`,
`prid`, whether the conversation is still open, and the unread count the rail's badge shows.

**Threads are threads.** A reply carries `tmid`, so it is kept out of the transcript and shown in a
panel beside it, under the message it answers — the parent carries "4 replies", and the panel has its
own composer that posts back into the thread. The first pass has to ask for `showThreadMessages=true`
or RocketChat leaves every reply out of the history, which is right for a client that draws them in a
panel and silently wrong for a mirror.

**A message is drawn the way a chat draws one**: the person's real picture, their display name, their
handle, the time, the words, the reactions, and the count of replies. The picture is mirrored — the
service fetches `/avatar/<username>` and stores a blob on the server container, keyed by handle in
`config.avatars` — because a plugin cannot fetch an image from another origin (D4) and because
drawing our own initials would make the same colleague look like a different person in every other
client. Initials remain the fallback. Reactions are chips with counts and the people in the tooltip;
clicking one adds or removes yours through the service.

**Later passes read `chat.syncMessages`**, which answers by `_updatedAt` rather than by `ts`. That is
the difference between a mirror that sees a conversation's first hour and one that notices an edit, a
reaction or a reply afterwards — the old mirror paged by `ts` and could not see any of the three. A
message deleted upstream is deleted here, because the alternative is being the only remaining copy of
something somebody took back.

**The composer is the document editor, and what a chat message cannot carry is exported.** Markdown's
`**bold**` is RocketChat's `*bold*` and markdown's `*italic*` is its `_italic_`, so `src/outbound.ts`
converts the three emphasis marks, turns a heading into a bold line, fences a table (the only way
columns survive a chat) and leaves code alone in both forms. A container dropped into the box becomes
a **reference** (§7.7, ADR 0012) and goes out as a link. A container _embedded_ is rendered to a PNG
by the platform (D13) and attached to the message, with the link beside it: the picture is the record
of what was sent, the link is where the work continues.

**Rendering from a plugin is new plumbing.** `ctx.exports.render(containerId, { format })` creates the
export job, polls it and resolves to a blob (`plugin-api`, implemented in `state/plugins.ts` over two
new `ApiClient` methods). It is the first consumer of D13 outside the render service itself.

**The export is handed to the room, not passed by id.** A service may only reach containers of the
types it declares, so the chat service can no more read a blob hanging off a _document_ than read the
document — the first version 404'd on exactly that. The browser, which may read both, fetches the
rendered bytes and uploads them against the room container; the service reads them from there and
uploads them to RocketChat with the message in one call. `readBlob` on `PluginServiceClient` is the
new half of that.

**Navigation and refresh are the mail list's**, deliberately: a draggable splitter whose position is
view state, a room that opens in a tab instead of a column when the pane is under 820px, "check now"
as an icon rather than a call to action, and rows that drag out under the one shared container
flavour. Drafts, the open thread, the filter, the collapsed sections and the rail's width all live in
`ctx.view`, so splitting a pane keeps them.

**Test data**: `node scripts/seed-chat.mjs` fills the development RocketChat with people whose display
names differ from their handles, a thread, a discussion, direct messages, a private channel,
reactions, an upload and a message that is nothing but formatting. It is re-runnable — rooms and
people that exist are left alone, and a message is posted only if that room has none with the same
text.

**Verified in a browser, not only in tests.** 24 unit tests cover the conversion and the mirror
(sections, threads, reactions arriving late, deletions, faces, the move of a legacy room). There is
still **no e2e test** for chat, for the reason the rest of M7 has none: the suite needs
`docker-compose.test.yaml` up, and running it attaches to whatever dev stack is on 4242.

### The chat opens instead of loading, and stops flickering while it does

Six things were wrong when the client above was used rather than demonstrated, and one of them was
architectural.

**A room is opened, not mirrored in advance.** Adding an account used to take a window of _every_
room's messages on connect — a hundred rooms of somebody's real RocketChat, years deep, none of which
anybody had asked to see. Now the mirror stores the rooms and nothing in them; `lastSync`'s absence
means "never opened", the browser asks for a page with the new `history` action when it first draws
the room, and only from then on does the poll keep it up to date. Scrolling to the top asks for the
page above through `fetchBefore` (`latest=<oldest we have>`, `inclusive=false`), and a page that
comes back short sets `reachedStart`, which is how the browser knows to stop asking. `recent` is now
"messages per page" and defaults to 50.

**Two writers on one room is one too many.** The poll and a reader scrolling both read "what is
stored", decide what is missing and create it, so overlapping them stored the same page twice — a
channel of 140 messages arrived as 290. Everything that writes about one server now goes through a
promise chain keyed by the server (`ChatMirror.serialize`), and the browser only asks for history
when it is _opening_ a room, never on the reload that each mirrored message triggers. Those reloads
are also coalesced, because a page of history arrives as forty separate change events.

**Nothing is drawn until all of it can be** (the user's "rather take a bit more time loading"). The
conversation now reads the room, its server, its messages and every message's text _before_ the first
paint, and the faces are drawn as initials with the photograph laid over them rather than swapped in
afterwards. Reading fifty messages needed a way to read a document without opening it live, so the
platform grew one: `GET /api/containers/:id/content` returns the markdown source — the counterpart of
the write that was already there, and not the same thing as `/text`, which is the §5 projection with
the marks stripped out. It is `ctx.containers.content(id)` for plugins. A transcript that opened a
live CRDT document per message held one socket per line of a conversation nobody is editing.

**The scroll is a scroll**, with no button in it: reaching the top _is_ the request, and if a page
does not fill the pane another is fetched, because there is nothing to pull on otherwise.

**Three pieces of chrome were this plugin's own inventions** and are now the platform's: the splitter
is `.note-resizer` restated (as mail already does), the scrollbars are the shell's restated (likewise),
and the unread count is a quiet number rather than a filled pill on every row. Message text is
left-aligned at any width — `editor-document` centres its markdown in a 56rem measure, which is right
for a page and wrong for a line of speech.

**Reactions are drawn, not typed.** `:thumbsup:` printed as a character is a hollow box on a machine
with no colour emoji font, which is this one; the dozen people actually press are Lucide line icons
now, and anything else falls back to its own name.

**A PNG export is a picture of the content, not of the paper it sits on.** The render service
screenshotted the whole page — a viewport-tall white sheet with a paragraph at the top — so an
exported note arriving in a chat was a white rectangle. It photographs `.note-export-page` instead:
the probe went from 2480×3200 mostly white to 1472×552 of note. This changes every PNG export, not
only the chat's.

**Test data**: the seeded uploads are now a chart and a screen mock drawn by the script rather than
four coloured stripes, and `#backlog` holds 140 messages so that scrolling up through history has
something to do.

## Deviations from the spec

| What                                                                                                                      | Why                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vite 8, not Vite 7 (`Note.md` §2.2)                                                                                       | vitest 4 pulls Vite 8; two copies in one tree break plugin types outright. Aligned everything on 8.                                                                                                                                       |
| `otplib` v13's functional API, wrapped in `auth/totp.ts`                                                                  | v13 dropped the `authenticator` singleton the spec's shape implied.                                                                                                                                                                       |
| No Google Font                                                                                                            | The shadcn-vue CLI adds an `@import` from fonts.googleapis.com. That is exactly the kind of external origin D4's CSP exists to forbid, so it was removed.                                                                                 |
| SQL-authoritative containment tree                                                                                        | ADR 0003. Must close before the offline work in M9.                                                                                                                                                                                       |
| Plugins share the shell's Vue through a runtime global                                                                    | ADR 0004. §2.3 types `render()` as returning a Vue component, which only works with one Vue instance; an import map would need a CSP hole.                                                                                                |
| Embeds live in the markdown source, not a sibling Loro container                                                          | ADR 0001. §3.3 asks for a structured object "inside the source's CRDT doc" for the sake of undo and copy-paste; text inside the text does both better.                                                                                    |
| The editor core is split into `editor-model` + `editor-document`, not the single `packages/editor-document` PLAN.md names | The server derives titles and text projections, so half of it must compile with `tsc` and run in Node. The other half is `.vue` files only Vite compiles.                                                                                 |
| PDF text extraction with `pdfjs-dist` in Node, not the `pdftotext` binary (§3.6)                                          | No system dependency, and the file plugin's viewer already ships the same library — so a PDF is parsed by one implementation in both places.                                                                                              |
| `connect-src` names the object store's origin (D4)                                                                        | A presigned upload `PUT` is by construction on the bucket's origin. One named origin, and an unsigned request to it is refused by the bucket, so it is no exfiltration channel. Downloads needed nothing: a 302 target is not re-checked. |
| The search text configuration is `simple`, not a language stemmer                                                         | The corpus is mixed German and English (§7.6, §7.8); a stemmer for the wrong language mangles more than it helps.                                                                                                                         |

### Milestone 9 — MediaWiki (§7.8), taken out of order

Built on a branch (`worktree-mediawiki`) while the mail work was in flight, so it is the M9 wiki item
finished ahead of the calendar item that PLAN.md puts before it. **Read-only, by design and not by
omission**: there is no edit action, no write RPC, no mutating capability, and `WikiSource` — the
interface everything above the API talks through — has no method that writes. The wiki stays the place
where wiki pages are written.

- `packages/plugins/mediawiki`: two container types. `mediawiki-site` is the account (URL, optional
  credential, namespace, page bound; `requiresConfiguration`, structural); `mediawiki-page` is a
  mirrored page declared `document@1`, holding **markdown** as its content — see "The wiki page
  becomes a document" below and ADR 0014; it held the raw wikitext until then.
- **Reading wikitext is the feature** (§7.8: "the default output is unusable").
  `service/wikitext.ts` parses core wikitext to an AST — headings, the apostrophe emphasis rules
  including overlap, internal and piped and section links, external links, nested `*`/`#` lists,
  definition lists, tables with caption/alignment/spans, `<nowiki>`, `<pre>` in both forms, `<code>`,
  rules, categories, redirects, file embeds, and the inline HTML core allows (`<b>`, `<strong>`,
  `<i>`, `<em>`, `<br>`; every other tag is dropped and its text kept). Templates are dropped quietly
  rather than printed. Parsing is pure and has no DOM in it, which is why it can be tested as a
  function.
- **The update check is a revision-id comparison.** One `generator=allpages` request returns every
  page's current `revid` with no text; only pages whose id moved are fetched, 50 titles at a time. A
  pass over an unchanged wiki is one HTTP request and no writes. Poll is 5 minutes, not chat's 30
  seconds — a wiki page is edited a few times a year. (Since ADR 0023 the _first_ pass no longer
  fetches anything either — see "The wiki lists, and fetches when asked" below.)
- Redirects are **recorded, not mirrored**: a page whose whole content is `#REDIRECT [[X]]` becomes an
  entry in the site's `redirects` config, and link resolution follows it, so `[[Wiki]]` opens
  `Note (software)` the way it does upstream. A page renamed on the wiki renames its container rather
  than growing a second one.
- A link to a page the mirror does not have renders muted rather than as a wiki's inviting red link.
  (It still goes to the wiki now; it used to go nowhere at all.)
- `infra/docker-compose.test.yaml` gains a **MediaWiki 1.43 on `127.0.0.1:8082`**, SQLite-backed, which
  installs itself on first boot (the image lands on the setup wizard otherwise, same trap as
  RocketChat) and allows anonymous read only. `node scripts/seed-wiki.mjs` writes five fixture pages
  through `maintenance/edit.php`, each exercising one thing the renderer has to get right.
- Tests: 72 unit tests — 36 over the parser, 17 over the wikitext-to-markdown translation, 4 over the
  pipe-table reader, 15 over the mirror against a fake wiki (that a second pass fetches nothing, that
  only the page whose revision moved is re-fetched, that a redirect is recorded rather than stored,
  that two pages embedding one picture share one container, that a picture is not downloaded again
  because the page around it was edited, and the rest below).

**Run inside the shell since**, which is what the branch owed. Merged onto `main`, and the wiring it
had never been through was exercised end to end: `npm run plugins:sync` installs `dev.note.mediawiki`,
a service token sits in `.env` as `MEDIAWIKI_SERVICE_TOKEN`, `wiki-svc` connects to the platform and
reports `mirroring mediawiki-site, mediawiki-page`, and a **`mediawiki-site` was created through the
sidebar's own "New…" menu at the top level of the private root** — "Note Test Wiki", pointed at the
dev wiki on 8082, no credential because it reads anonymously. The mirror brought all five fixture
pages in as children and a browser pass over them found headings, nested and numbered lists, the
table, inline `<code>`, `<nowiki>` literals, indentation-preserving `<pre>`, category chips, the
resolved redirect and the muted red link all correct — no console errors, no horizontal overflow.

**One thing the branch had missed:** `src/cli/sync-plugins.ts` lists the first-party plugins by hand
and `mediawiki` was not in it, so `plugins:sync` refreshed the other seven and never installed this
one. Nothing says so — the container type simply does not exist and a create answers "Unknown
container type". Fixed here; a new plugin with a service has to be added to that list.

**The mirror was re-triggering itself**, found afterwards by asking why the UI felt slow: 2292
requests a minute at the dev wiki against a five-minute poll, and 17.7 `containerChanged` frames a
second at every open browser. Two faults that are harmless alone. A redirect is deliberately never
given a container, so nothing held its revision id and the update check had to call it changed on
every pass; and a pass that finds anything changed writes `lastCheckedAt` back to the site, which
arrives at the service's own `onContainerChanged` as a reason to mirror again. Redirect revision ids
now live in the site config beside `redirects`, and the handler compares a fingerprint of the
settings a pass depends on (URL, username, namespace, page bound) instead of reacting to any update
— so a password change waits for the next scheduled pass rather than reopening the loop. Verified
after the fix: 0 wiki requests and 0 WebSocket frames over a minute idle, `lastCheckedAt` frozen at
one pass. **Mail and chat were checked for the same shape and are safe, but only by luck**: both have
the identical `onContainerChanged` handler pointed at their own account/server type, and what saves
them is that neither ever writes to that container — mail's bookkeeping goes on the folder
(`lastUid`, and only when it moved), chat's on the channel. The rule for the next mirror is that a
service must not write to a container it re-syncs on, or must be able to tell its own writes apart.

Worth knowing about "Check now": it is a whole-site pass, not a page refresh, and it costs ~110ms
(measured, cold and warm). It never was the slow part.

### The wiki page becomes a document

Four things reported after looking at the running mirror; all four are done and verified in a browser.

**The subcontainers of a page were nonsense, and that was the load-bearing one.** _Export pipeline_
listed `Collect`, `Render`, `Paginate` — three items of its numbered list — while `Stages`,
`Ordering` and `Comparison` were nowhere. The page container declares `document@1`, the platform
splits `document@1` content at its **markdown** headings into `document.section` rows (ADR 0011), and
`# Collect` is a heading in markdown and a list item in wikitext. The declaration was a contract about
the content and the content was not markdown. **The mirror translates now** (`service/markdown.ts`),
once per revision, in the service; ADR 0014 has the reasoning and the list of what does not survive
the crossing (cell spans, `<dl>`, the caption). Sections are the wiki's sections, search indexes prose
instead of `'''`, and `ContentWriter`'s refusal to write anything but markdown is no longer being
worked around.

**The rendering is the platform's**, which is what §7.8's "rendered like a document" was meant to
mean. `WikiBody.vue` calls `renderBlocks` from `@note/editor-document` and adopts that package's
stylesheet; the plugin's three renderer components and most of its CSS are gone. Two things stay its
own: **tables**, because the markdown dialect has no table node (a table is a container, and a
read-only mirror may not create one) — so the mirror writes pipe rows and `pipe-table.ts` reads them
back, styled like the table container; and **links**, because a link is a URL on the wiki in the
source and a container to open in the view. `config.ts` holds both halves of that mapping, deliberately
in one file.

**Copy-paste into a document works, and was checked rather than assumed.** Selecting a page and
pasting it into a document produces the same markdown back: headings, bold, nested lists, a pipe table
(which the document turns into a real `table@1` on arrival), the links, and the picture as an embed of
the same file container. That last one needed a fix in `editor-model` — only inline nodes were checked
for `data-note-embed`, so a block embed came back as the `<img>` it had rendered to, with a `blob:`
URL that means nothing where it lands.

**`[[File:…]]` is mirrored as a File container** in a `Media` container **under the site** — not under
the page, which is where the first attempt put it by analogy with a mail attachment. A file on
MediaWiki is not part of an article: it has its own page in the `File:` namespace and any number of
articles embed the same upload, so two pages using one diagram would have mirrored the same bytes
twice. The page's text embeds it by id instead. It is mirrored rather than linked because
`connect-src 'self'` makes a linked picture a broken picture in every reader's browser; the bytes are
skipped when MediaWiki's `sha1` has not moved; it is marked **safe**, unlike a mail attachment,
because somebody deliberately pointed Note at this wiki. `scripts/seed-wiki.mjs` uploads
`scripts/fixtures/export-pipeline.png` and _Export pipeline_ embeds it, so the case exists in the dev
wiki.

**"Check now" is an icon button**, the same one the mail toolbar has.

**A file preview no longer flickers through three states.** An embedded picture showed a red "this
file has not been marked safe" panel, then a broken-image icon with the filename beside it, then the
picture. The first two were both false. The safety flag lives on the blob row, which is a fetch away,
and `FileView` folded "not known yet" into "unsafe" — so every safe picture in the product carried a
warning for a few hundred milliseconds — and then rendered an `<img>` with an empty `src` while the
bytes loaded, which is a broken-image icon and its alt text. Unknown now draws a box the size the
picture will be (dimensions are measured at upload and carried over by the wiki mirror) and the
`<img>` waits for its object URL. It is still closed: a preview needs the row to have arrived _and_
to say safe. The fix is in the file plugin, so mail attachments get it too.

**A format change needs a re-mirror.** The update check compares revision ids, so pages mirrored
before this keep their wikitext until the wiki edits them. In development:
`update container set config = config - 'revisionId' where type='mediawiki-page';` then hit refresh.

**Still owed:** `npm run test:e2e`, and for the same reason as before — `playwright.config.ts` sets
`reuseExistingServer` and its `globalSetup` deletes the shared `Tests` directory, so running it
against a dev stack somebody is using takes their fixtures with it. There are no e2e specs for the
wiki yet. Everything else in `npm run check` passes (766 unit tests, typecheck, lint).

**Unrelated flake, seen while verifying:** `packages/server/test/search.integration.test.ts` fails
roughly one run in five as part of the whole suite ("stops at a container that breaks inheritance",
"filters by subtree") and never fails when that file is run alone — so it is cross-file interference
over the shared database, not a search bug. Not chased down here.

### Milestone 8 — Excalidraw (§7.4, D14)

Built on a branch and merged into `main` on 2026-08-13, which is why it lands before M9's calendar
item. `packages/plugins/excalidraw`
is one container type, `excalidraw`, declaring `excalidraw@1` — a Loro map keyed by element id, each
key holding one serialised Excalidraw element. The reasoning is in
[ADR 0015](adr/0015-a-drawing-is-an-id-keyed-map-of-elements.md); what follows is what exists and what
was seen working.

- **Unforked.** The published `@excalidraw/excalidraw` package, driven through the imperative API it
  documents. `src/binding.ts` writes the local scene into the map — diffing against the versions it
  last stored, so a pointer move costs a string compare and no write — and on a remote update hands
  local and remote elements to Excalidraw's own `reconcileElements`, which picks a whole element by
  `version`/`versionNonce` and never replaces the one under the user's hands. Loro decides what
  everyone has; Excalidraw decides what everyone sees.
- **React lives in `src/react/` and nowhere else** (ADR 0004 anticipated this). `mountEditor` takes
  plain values and hands back plain functions; no VNode, ref or component crosses the boundary. **One
  copy of React only**: the plugin asks for the version Excalidraw's own dependency tree resolves,
  because two copies give a null dispatcher, a blank canvas, and an error message that mentions
  neither.
- **Presence, not a collaboration server.** Pointers, buttons and selections ride the platform's
  presence channel at 12 Hz; `handle.presence.peers` becomes Excalidraw's `collaborators` map, so it
  draws the cursors, the names and the remote selection outlines itself. Colour is a hash of the user
  id, so every tab computes the same one without a round trip.
- **A container dropped on the canvas is an `embeddable` element** the shell mounts through
  `ui.embed` — read-only, in its own shadow root, permission-checked, and rendered by whichever plugin
  owns it. Shift drops a reference instead, exactly as in a document, and so does a drop the platform
  refuses to embed because it would close a loop. The element carries the container's URL in `link`,
  so the scene is honest outside this product and a click opens a pane rather than navigating.
- **Images are blobs** (§3.4), not base64 in the CRDT: the document holds `fileId -> blobId`, uploads
  happen when Excalidraw first sees a picture, and a peer's picture is fetched and handed back to the
  editor.
- **It looks like the product.** `src/react/theme.css` points the twenty-odd Excalidraw variables that
  matter at the design tokens, so panels, menus, dialogs and the accent are ours and follow the theme.
  The sheet is constructed and adopted into **both** the shadow root and the document, because
  Excalidraw portals its dialogs and tooltip to `document.body`. The handwriting fonts ship in the
  plugin's own assets and the library's CDN fallback is stripped from every `FontFace` before the
  browser sees it — `font-src 'self'` blocked it anyway, but a dozen CSP violations per open is
  indistinguishable from something being broken.
- **An embed is a picture, not an editor** (`DrawingPreview.vue`, also the export projection): a
  canvas in a page would eat the page's scroll. It is redrawn when a peer edits.

**Verified in a browser.** A rectangle and a label drawn with the mouse survive a reload (they come
back from the CRDT, in Excalifont — so the fonts load from our origin). Two clients on one canvas: the
second sees the first's rectangle and ellipse, the first sees the second's diamond, and each sees the
other's named cursor, avatar and selection outline. A document dropped on the canvas renders as the
shell's embed card inside the element; shift-dropped, it is a linked text label. The same drawing
embedded in a document renders as a scaling SVG. In dark mode the editor's islands take
`--popover`/`--foreground`. 10 unit tests cover the schema: the diff writes nothing when nothing
changed, tombstones survive, z-order is compared by code unit rather than by locale, and two peers who
both move one rectangle converge on the same set.

**Still owed:** the **Hylimo** half of M8 (§7.5) is not started. No e2e specs — same reason as M7 and
M9: the suite attaches to whatever dev stack is on 4242 and its `globalSetup` deletes the shared
`Tests` directory. Tombstones are never compacted. The shape library is hidden, because its shapes
come from excalidraw.com and a plugin may not reach another origin. A drawing's **words are not in the
search index**: the server projects `document@1` only, and `toText` is browser code — a platform gap,
not a plugin one, and the same is true of every table in the product.

**To run it**, nothing special: it is an ordinary first-party plugin, listed in `build:plugins`,
`typecheck:plugins` and `sync-plugins.ts`, so `npm run build:plugins && npm run plugins:sync` installs
it from 4310 like the others. A running instance that was up before the merge does not have it —
`plugins:sync` is what tells the server the type exists.

**Test data**: `node scripts/seed-drawings.mjs` puts a "Drawing samples" directory into a running
instance — a diagram, a canvas holding one container twice (embedded and as a reference), a canvas
with a picture whose bytes are a blob, and a document that embeds the diagram. It is the only seed
script that writes through the platform's own `sync` socket rather than an external system, because a
drawing has no upstream to mirror: sign in, subscribe, import the snapshot, write elements, send the
update. Elements have fixed ids and `version` 1, so a second run rewrites the same scene and loses
nothing that was moved by hand.

### A container dropped on a canvas was five fields long (2026-08-13)

Moving the pointer near one threw `Cannot read properties of undefined (reading 'length')` on every
tick, and dragging it was impossible. The stack decodes to `isTransparent(element.backgroundColor)`,
reached from `hitElementItself` — so the element had no `backgroundColor`, and hit-testing asks that
about everything under the pointer.

The cause is a hole in `convertToExcalidrawElements`: it fills in the missing half of a skeleton for
every element type it knows how to build, and passes three through **verbatim** — `freedraw`,
`iframe` and `embeddable` — because Excalidraw's own drop handler builds those with a factory it does
not export. Our embed was therefore stored as the five fields the drop knew about: enough to draw, not
enough to touch.

An `ExcalidrawEmbeddableElement` is `_ExcalidrawElementBase & { type: "embeddable" }` and nothing
else, so `embeds.ts` now makes a **rectangle** through the library's own factory and re-types it
(`asEmbeddable`) — which stays right when a field is added to the base. And `readElements` completes
any element that reached the document missing its base, so the drawings that already have one work
again rather than needing a repair pass.

### Three things a background tab, a bar and a Return key were doing wrong (2026-08-13)

- **A drawing went on drawing after you left it.** Inactive tabs are hidden with `visibility: hidden`,
  because that is the only way to hide the pixels and keep the layout box a scroll offset lives in —
  but `visibility` is _inherited_, so a descendant may argue with it, and Excalidraw's bottom bar does
  exactly that (`.zen-mode-visibility { visibility: visible }`). Its zoom and undo island stayed on
  screen over whatever tab was in front. `EditorPane` adds `opacity-0`, which no descendant can undo.
  Anything hiding somebody else's UI should reach for opacity rather than visibility.
- **The agent's button sat on the agent's own composer.** ADR 0016 gave plugins `ctx.ui.reserve` and
  the shell never used it on itself. `ChatComposer` reserves now — the _bar_ when docked, not the box
  inside it: the box has a `max-inline-size` and would leave the corner free, but the bar around it is
  opaque chrome the full width of the pane, so a button floating in its corner is on the composer as
  far as anybody looking is concerned. Undocked, on an empty chat, the box is the reservation.
- **Return sends a chat message.** `sendOnEnter` in `editor-document`, so the composer keeps being the
  document editor and only its Return key differs; Shift-Return starts a line, and an open slash menu
  gets the key first (`completionStatus`), so `/embed` still picks a command rather than posting the
  word.

### One request per screen, not per line (2026-08-13)

"Loading the backlog takes about five seconds, and there seem to be countless small requests."

There were: **one HTTP request per message body.** A page of a transcript is forty messages, and
`Conversation.vue` asked for each one's markdown on its own — forty round trips, forty token checks
and forty ACL lookups to put one screen up, then forty more for every page scrolled up. Measured
against the running instance, opening a mirrored room made 49 requests and paging up made 40; the
same forty bodies read server-side took 158 ms one at a time and 19 ms together.

`GET /api/containers/contents?ids=…` reads up to a hundred at once (`CONTENTS_LIMIT`), in batches of
sixteen so a page of a room cannot take the database pool for the length of the read. A container the
caller may not read is **absent** from the answer rather than empty in it — the same silence
`children` keeps. `ContainerApi.contents(ids)` is the plugin-facing half; anything drawing a _list_ of
mirrored text should reach for it rather than for `content` in a loop. Opening that room is now 10
requests, and a page is 1.

A websocket would not have fixed this on its own — forty reads over a socket are still forty reads;
what was missing was asking for the page rather than for its lines. What a socket is still owed for is
_new_ messages: the mirror polls RocketChat every thirty seconds (`ROCKETCHAT_POLL_MS`), so a message
can be that late. The platform's own push already works — a container the service writes reaches the
open room over the shell's socket, with no request from the client — so what remains is realtime DDP
between the service and RocketChat, which `service/rocketchat.ts` has recorded as owed work from the
start.

### A round of what using it actually feels like (2026-08-13, after the merge)

Seven things, all found by somebody looking at the product rather than by a test:

- **The theme is two settings, not three.** "Match the system" is a first guess, not a preference, so it
  is taken once on a first visit and written down as light or dark; `lib/theme.ts` owns the one
  instance of it, the rail has the toggle back above settings, and the settings dialog offers the same
  two. There is no `auto` left in the product.
- **A drawing has no colour of its own.** A new canvas is `transparent`, so the pane's own surface shows
  through and follows the theme — Excalidraw's white default is right in one theme and a lamp in the
  other. A colour picked in the menu is still stored and still wins.
  - Which made the picker look broken, and it took a second pass: Excalidraw offers white and four
    papers within nine per cent of white, and the dark theme _inverts_ the canvas rather than drawing
    dark — so all five arrive at the same near-black, as do the five swatches, which carry the same
    filter. The plugin draws the control itself now (`react/CanvasBackground.tsx`, in place of
    `MainMenu.DefaultItems.ChangeCanvasBackground`): the transparent default first — the one thing
    Excalidraw's row cannot express — then tints with enough colour to survive the inversion, then a
    colour input for anything else.
  - And a third pass, for the real cause: **every Excalidraw menu was dead to the mouse.** It closes a
    popup by listening for `pointerdown` on the _document_ and asking whether the popup contains
    `event.target` — and a shadow root retargets that to the host, so every press inside the plugin
    read as a press outside it. The popup unmounted before `mouseup`, so no `click` ever landed;
    keyboard users were fine, which is exactly how it was reported ("clicking does nothing, tab and
    enter works"). The host now carries Excalidraw's own escape hatch for portalled UI,
    `data-prevent-outside-click`, and `editor.tsx` closes what is open when the press really was on
    the canvas. Anything mounted in a shadow root that brings its own popups will need this.
- **An embed with a caption was one caption too tall.** `.note-embedded` was 100% of its box _plus_ the
  strip above it, so every embed in a fixed box — a container on a drawing's canvas — scrolled by
  exactly that much. It is a flex column now.
- **A drawing quoted in a page had margins down both sides**, because the _picture_ was height-capped
  while the frame stayed full width. The frame is capped instead, from the scene's own proportions, and
  the picture fills it.
- **Selecting a container on a canvas showed its URL.** Excalidraw's link popup is hidden for links that
  are containers (`:has(> a[href*="/c/"])`) and the plugin floats the shell's own reference badge over
  the element instead — the same badge as everywhere else, with the same one click.
- **The two composers are one control.** The mail reply box never had `note-composer`, so it was a fixed
  slab that grew without a ceiling and centred its text in the middle of a wide pane; the measure and
  the 40vh of scroll room are now dropped in the editor's own composer mode, for every composer. Both
  boxes stand on the floor of their pane rather than at the end of its scroller.
- **Opening a chat room from the sidebar was a request storm.** `Conversation.vue` takes `roomId` as a
  prop and the shell mounts a type's component with `ctx` alone, so it was `undefined`: every history
  request 400'd, and `showOlder`/`fillTheView` called each other with no floor under them — **18,784
  requests in thirty seconds**, whose only symptom is "chat is slow". The room is `ctx.containerId`, the
  loop stops when a round adds nothing, and the first fetch from RocketChat now happens _after_ the
  mirrored transcript is on screen. A room opens in ~40 ms from our own database, with one RPC only when
  it has never been read.
- **A picture opened by hand is shown even when nobody has vouched for it** (Note.md §7.2, changed
  today), with a line saying so and a button that marks it safe. Everywhere it was not asked for —
  embedded, quoted, listed — the flag still holds, and a PDF still waits.

### Workspaces get folders, and drags stop being a dead end (2026-08-13)

**Spring-loaded targets** (`state/drag.ts`). Resting a drag over something closed opens it: a sidebar
row expands, a tab comes forward, a rail folder opens. Everything in this product nests, and without
this the only way to reach a target that is not on screen is to drop what you are carrying, open the
place, and pick it up again. One timer for the window — only one thing is hovered at a time — and it is
cancelled by leaving, by the drop and by `dragend`.

**Folders in the rail** (§6.1, and the model is in `protocol/layout.ts`). A folder is nothing but a
**name on each view group**: `ViewGroup.folder`, one nullable column, no folder table, no folder id.
Two groups are in one folder exactly when the string matches, and the last one leaving takes the folder
with it — which is the behaviour this idiom already has everywhere else, and it costs no way for an
empty folder to exist. Closed, the box is a 2×2 grid of up to four members; open, they are drawn in a
tinted column under it, so nothing else in the column moves. Which folders are open is per browser
(`state/rail.ts`), like the sidebar's expanded rows.

Dragging a tile: onto another tile makes a folder of the two, onto a folder joins it, into a gap
reorders, and crossing the separator pins or unpins — where **pinning a local group creates its server
row** (`saveViewGroupAsPinned`) while unpinning only clears the flag, so a saved layout cannot be lost
by dragging. Migration `0010_view_group_folders`.

### Milestone 9 — the calendar and literature (§7.9, §7.10), on the `m9-external-world` branch (2026-08-14)

Built in a **second worktree** while another session held `main`, against a second installation of the
whole stack: its own database (`note_m9`), its own Redis db index, its own bucket, and ports
8086 / 4244 / 4320–4323. The external targets in `infra/docker-compose.test.yaml` — GreenMail,
RocketChat, MediaWiki — are shared with the other checkout, which is what they are for. What that
setup taught is under "Things the next session should know", and it is worth reading before the next
person tries it.

**The calendar** (`packages/plugins/calendar`) is two container types and no service, because §7.9's
calendar is local: `calendar`, whose children are its entries, and `calendar-event`. Month, week and
day, drawn by hand out of CSS grid — a month is six rows always, so paging does not change the grid's
height; a week and a day are one component, because they differ in nothing but the number of columns.
The view you were on and the date you were looking at live in `ctx.view` (ADR 0013), so two panes on
one calendar are not obliged to agree. Embedded, it is an **agenda** rather than a month grid: a
month at the size a paragraph gives it is unreadable, and what belongs in a page is what is coming up.

**An event's fields are `container.config`, not a CRDT** — [ADR 0021](adr/0021-an-event-is-configuration-not-a-document.md),
which also covers the literature source. A month is then one `children` page instead of forty CRDT
documents opened to find out when things are. What it costs is written down in the ADR and repeated
here because it will be noticed later: **the server indexes an event by its title only**, so the
sentence in its notes is not findable, and `read_container` sees no projection of it either.

**The mail pairing works end to end** (§7.6, §2.5). A message that carries a `text/calendar` part —
or, failing that, has a date written in its prose — draws a bar under the body saying what it thinks
this is, with a button. Nothing is created until the button is pressed: a newsletter with a date in it
is not an appointment. The reading is the calendar's own `calendar.readInvitation` capability and the
writing is `calendar.createEvent`, so **mail carries no iCalendar parser**, and an instance without
the calendar plugin shows no bar at all rather than failing. Verified in a browser against GreenMail:
`scripts/seed-mail.mjs` now sends a real Outlook-shaped invitation (`SEED_MAIL_ONLY=einladung`), the
mirror brought it in, the bar parsed "Mon, Aug 17, 2026, 02:00 PM–03:30 PM" out of the attachment, and
pressing the button put an event in the chosen calendar with the mail as its `source` and
`Raum 1.204, Universitätsstraße 38` — the escaped comma — as its location.

**Which calendar** an invitation goes to is asked once per browser session with the shell's own
container picker, and remembered in a module variable. There is deliberately no "default calendar"
setting: plugin settings are instance-wide while a calendar is a container that can be renamed, shared
or deleted, so the setting would be a container id in a text box that goes stale in silence.

**Literature** (`packages/plugins/literature`) is one container type. The fields are a **bag of BibTeX
names**, not a schema of its own, so a source imported with `eprint` and `archiveprefix` keeps them
and exports them again; the form gives boxes to the thirteen fields anybody fills in and lists the
rest underneath. The BibTeX box is an editor, not a display: pasting a publisher's entry and pressing
Apply fills the form, and a paste containing several entries sends the rest to
`literature.fromBibtex`, which makes one container each. `embed` renders the compact citation §7.10
asks for, with `embedChrome: "none"` — a citation belongs in the sentence quoting it, not in a card.
The parser is deliberately not a LaTeX interpreter; it reads what publishers emit, resolves the
accents German needs, and leaves anything else exactly as it was rather than mangling it.

### Literature stops being a form, and both plugins get examples (2026-08-14, after the merge)

Reported after looking at it: filling twelve fields by hand is not how a bibliography is made.

**Paste a DOI.** The literature view now leads with an import box that takes a **DOI, an arXiv id, an
ISBN, a link or a BibTeX entry**, works out which it is, and fills the source — JabRef's "new entry
from ID", which is what §7.10's comparison was always about. An empty source shows the box and keeps
the form and the BibTeX collapsed underneath; a filled one keeps it behind one line of text. A paste
with several entries in it fills this source and sends the rest to `literature.fromBibtex`.

**This is the first plugin service that mirrors nothing** (`service/main.ts`, port 4314). It exists
only because `doi.org`, `export.arxiv.org` and `openlibrary.org` are foreign origins and plugin code
in the browser is held to `connect-src 'self'` (D4), so the browser hands the string to the platform,
which checks the caller's permission on the container and forwards it (ADR 0010). No event stream, no
poll loop, one action. BibTeX never makes the trip: somebody who pasted an entry has already done the
lookup.

Four sources, chosen because none needs an API key: **DOI** through content negotiation on `doi.org`
(which covers Crossref, DataCite and mEDRA alike and returns the publisher's own BibTeX), **arXiv**'s
Atom API, **Open Library** for ISBNs, and for a plain link the page's Highwire `citation_*` meta tags
— or the DOI it names, which is followed instead.

**It fetches a URL a user typed, which is an SSRF by default.** `assertFetchable` resolves the
hostname and refuses loopback, RFC 1918, link-local and the rest, and the user-supplied case follows
redirects by hand so every hop is re-checked rather than trusted because the first host was public.
`http://127.0.0.1.nip.io/` is why the check resolves rather than pattern-matches.

**Files.** A source takes one or several uploads, by drop or by picker, through the same
`file.create` capability the sidebar uses — this plugin never sees the bytes. That needed the other
half of the containment rule: `file`'s manifest now lists `literature` in `creatableIn`, and until it
did, every upload was refused with "A File cannot be put inside a Literature source" — a message that
names the end of the rule that is _not_ missing. The seed script found it, not a test.

**Examples**, since both plugins were being judged against an empty grid and an empty form:
`node scripts/seed-calendar.mjs` writes a month that has something for every part of the three views
(a standup every weekday, two meetings that overlap, a multi-day trip across a week boundary, an
evening event below the fold, one in the past and one next month), all relative to the day it runs;
`node scripts/seed-literature.mjs` writes six real sources — a book, an article with a DOI, a
conference paper, an arXiv preprint with `eprint`/`archivePrefix`, a thesis, and a German book with
umlauts — one of them with a PDF attached. Both are re-runnable and land in one container each.

One thing the browser pass caught that no test would have: **Crossref deposits HTML entities in its
BibTeX**, so a KDD paper's `booktitle` arrived as `Knowledge Discovery &amp; Data Mining` and the
citation printed it. `cleanValue` decodes them now.

**What M9 still owes:** §7.9's "created via … agent and workflows" is only half true — the manifests
declare `agentSchema` for both types and nothing reads it until M10's capability work; there are **no
e2e specs** for either plugin (the same state mail, RocketChat and the wiki are in); an event cannot
be dragged or resized in the grid, only opened and edited; recurrence (`RRULE`) is neither stored nor
read, so a weekly meeting is one event; and a zoned `DTSTART;TZID=…` is read as local time, which is
right in one time zone and an hour or two out in another.

Owed by the import specifically: a lookup **replaces the whole source** rather than merging into what
is already there, so importing over a filled entry loses hand-typed fields; there is no _search_ by
title (the sources answer identifiers, not queries — PubMed and Crossref's `/works?query=` would be
the next providers); and nothing fetches the PDF an open-access record points at, so a file is always
one the user attaches.

## Not started, in the order PLAN.md wants them

M8's Hylimo half · M9's Exchange item (point the mail provider at the real host) · M10 workflows and
the agent's server side · M11 deployment/desktop. The wiki, the calendar and literature are done,
above.

The numbering changed on 2026-08-13: mail and RocketChat were pulled forward into a new M7 (now done),
and the agent's remaining server-side work — workflows, memory between chats, turn durability — went
the other way into M10. Milestones 0–6 kept their numbers; only the unstarted ones moved.

Owed from M7: **RocketChat polls rather than holding a realtime DDP socket**; the **mail** mirror
still does not **page backwards**, so mail older than its first pass stays on the server (RocketChat
does now — scrolling up fetches the page above); mail **does not convert embeds
to attachments** when sending (D13); the `mail.received` and `rocketchat.message` triggers fire into
nothing until M10's runner exists; and there is **no e2e test** for either, because both need
`docker-compose.test.yaml` up — the coverage is 11 unit tests over the two mirrors against fake
servers, plus browser passes recorded above.

## Things the next session should know

- `.env` exists locally with `SEED_ADMIN_PASSWORD` set; it is gitignored. The seeded account is
  `admin@note.local`. `PLUGIN_BOOTSTRAP_URLS` installs the first-party plugins at boot.
- **The development instance has two accounts in it**, at the top level of `admin@note.local`'s tree,
  pointed at `infra/docker-compose.test.yaml`: _Alice (GreenMail)_ (IMAP `127.0.0.1:3143`, SMTP 3025,
  login `alice` — the login GreenMail declared, **not** the address, which it would try to create a
  second user for) and _RocketChat (dev)_ (`http://127.0.0.1:3000`, `admin`/`adminpass`). Both hold a
  few mails and channels' worth of test data. Bring the targets up before `npm run dev`, or the two
  services log a connection failure per poll. **Delete both before `npm run check`**: three search
  integration tests assert exact result sets against this database and mirrored mail fails them.
- **The development RocketChat has five accounts now**, put there by `node scripts/seed-chat.mjs`:
  `admin`/`adminpass` and `nik`, `anna`, `ben`, `chris`, all on `notepass`. `nik` exists so one person
  can hold a conversation with themselves from a second browser; there is already a direct message
  between the two. The script is re-runnable and adds nothing the second time. `#backlog` is 140
  messages deep on purpose — it is the only room where scrolling back through history does anything.
- **A second checkout needs six things moved, and `NOTE_URL` is the one nobody expects.** Running a
  whole second stack beside `main` (M9 was built that way) means its own database, its own Redis **db
  index** — the queues and pub/sub channels are namespaced by nothing else — its own S3 bucket (blobs
  are refcounted against _a_ database, so a shared bucket means one instance's orphan GC deleting the
  other's objects), and four ports: 8086 / 4244 / 4320 for the API, the client and the plugin origin.
  The fourth is the trap: **4311–4313 are the mail, chat and wiki _services_**, whose manifests bake
  `backend.baseUrl` at build time from `MAIL_SERVICE_URL` and friends, and whose own `NOTE_URL`
  defaults to `http://127.0.0.1:8080` — the _other_ checkout's platform. Left alone, this worktree's
  mail service authenticated against the other installation with a token issued by this one and said
  only `Service token rejected by the platform`.
- **`npm run test:e2e` is checkout-safe now, and was not.** `playwright.config.ts` hard-coded 4310,
  8080 and 8090 in its `webServer` health checks, so a second checkout's run attached to the first
  one's stack — deleting its `Tests` directory and asserting against its database. The three now come
  from `PORT` / `PLUGIN_ORIGIN_PORT` / `RENDER_HEALTH_PORT` (and `e2e/fixtures.ts`'s `serverUrl` from
  `PORT`), defaulting to what a single checkout has always used, and `.env` is loaded _before_ they
  are read rather than after. `CLIENT_URL` was already there for the client half of this.
- **The suite rebuilds the plugins and then the running instance is stale.** Known
  ([[note-plugins-sync]] territory, and recorded above), but it bit again here in a new way: the run's
  own `build:plugins` re-hashed every bundle while the server it attached to still held the old
  manifests, and four specs failed on plugins that would not mount — `documents`, `files`, `plugins`
  and one of `agent`'s. `npm run plugins:sync` between the build and the run is the fix; there is no
  failure message anywhere that says so.
- **Two checkouts cannot both own 4242.** Another session's worktree had the client on it while this
  one worked, which is worth knowing because everything still looks fine: the plugin assets (4310),
  the API (8080) and the database are shared, so the browser shows _their_ shell serving _your_
  plugin, and a change to `packages/client` appears not to take. `CLIENT_PORT` moves the dev client
  and `CLIENT_URL` moves what Playwright tests; the render service is not so lucky — `PUBLIC_ORIGIN`
  points it at 4242, so an export fails while nothing is listening there.
- **One end-to-end test fails on main and did so before this session's work**: _the agent › references
  a container dropped into a prompt, and never embeds it_. The drop lands and the badge appears; what
  never arrives is the message after pressing Enter, and the page snapshot at the failure has no agent
  panel in it at all but does have a tab named after the dropped container. It reproduces as far back
  as `e00d978`, so it is older than the editor work above and not the auto-reveal that broke the other
  two (fixed by `expandRow` in `e2e/fixtures.ts`).
- Plugins must be built (`npm run build:plugins`) before they can be installed; Playwright does this
  itself, `npm run dev` runs a watch build per plugin.
- The integration tests write to whatever `DATABASE_URL` points at, namespacing rows and deleting them
  afterwards. `vitest.config.ts` sets `fileParallelism: false` — the suites share one database.
- **`POST /api/plugins` upserts.** It is the upgrade path, and it deliberately does not reset a
  plugin's stored settings; uninstalling is how configuration is thrown away.
- **`Idempotency-Key` is sent by the SDK and ignored by the platform.** Until a store of completed
  mutations exists, the SDK does not retry `POST` on 5xx. Closing this is a server-side change.
- **ADR 0002, Tauri vs Electron, is still unwritten.** It blocks M9 and nothing before it.
- **The canonical clipboard flavour does not survive the system clipboard.** Chromium drops
  `application/x-note-fragment` from a `copy` event, so a paste sees only `text/html` and
  `text/plain`. Fidelity survives anyway — `text/plain` _is_ the markdown source, which is the payoff
  of ADR 0001 — and `readFragment` still prefers the fragment when it is there, which it will be for
  an in-page transfer. Do not "fix" this by moving to the async clipboard API without checking what
  it costs in permissions.
- **Fractional sort keys are byte-ordered now.** `container.sort_key` and `view_group.sort_key` carry
  `COLLATE "C"` (migration 0005). Without it Postgres's `en_US.utf8` sorts "a0" before "Zz" while
  JavaScript — and `compareSiblings`, and the fractional-indexing scheme — sort them the other way, so
  a "move to the front" landed at the back on the server. drizzle-kit does not model collation, so it
  neither generates nor reverts this; the columns say so in `schema.ts`.
- **`LOGIN_RATE_LIMIT` exists because of the e2e suite**, which signs one account in dozens of times a
  minute. Default 30/minute per address _and_ account; Playwright's `webServer` raises it — but
  `reuseExistingServer` means a dev server you already had running keeps its own value, and the suite
  will then fail on rate-limited logins halfway through. Restart it if that happens.
- **Two capture-phase listeners on the same window both fire** — `stopPropagation` does not stop a
  sibling. The search palette used to bind Ctrl-K itself; with the keybinding layer added, that would
  have toggled the palette twice per press. Everything global goes through `lib/shell-bindings.ts`.
- **A peer who published presence before you subscribed stays invisible** until they publish again,
  because `subscribe` sends no presence snapshot. Self-healing for cursors (they republish on every
  move); a real hole for anything that publishes once and goes quiet.
- **An edit made while offline is lost if the last holder of a document releases it before the socket
  returns**, since the doc is forgotten at refcount zero. Commented at the release site.
- **A second cookie exists: `note_media`.** An `<img src>` and an `<a download>` send cookies and no
  headers, and the access token is in memory by design — so blob reads accept the same signed token
  from a cookie scoped to `path=/api/blobs`, `httpOnly`, `SameSite=Strict`, `GET` on `/content` only.
  It authenticates and decides nothing; `AclService.require` still answers every permission question.
  Both `requireUser` **and** `requireUserOrService` have to know about it — the first version only
  taught one of them, and every download 401'd.
- **Fastify's built-in parsers consume a request body before the handler runs.** The upload route
  therefore calls `removeAllContentTypeParsers()` in its own encapsulated scope; a catch-all `*`
  parser is not enough, because `text/plain` and `application/json` already have one. The symptom is
  a zero-byte upload that the client believes succeeded.
- **A dead API server is a 502 on every `/api` call**, from Vite's proxy rather than from anything of
  ours — `packages/client/vite.config.ts` forwards `/api` to `127.0.0.1:8080` and reports that it
  could not connect. The stack looks healthy while it happens: `npm run dev`'s tree is intact, Vite is
  serving, and the `tsx watch` supervisor for `@note/server` is still there **with no child process**,
  which is what a watcher that lost its process looks like (a burst of saves racing the old process
  off the port is the usual cause, and the watcher then waits for the next change, which may never
  come). `ss -ltnp | grep 8080` is the check; `touch packages/server/src/index.ts` is the fix.
- Integration suites point `REDIS_URL` at a closed port so jobs run in-process and `jobs.idle()` is
  exact. A suite that uses the real Redis leaves jobs in the dev instance's queues for a real worker to
  pick up later — which is how a stale export job was found being retried against a stopped API.
- **A plugin service needs a token, and the CLI issues it**: `npm run plugin:token dev.note.mail`
  prints one `NOTE_SERVICE_TOKEN=…` line, shown once, and re-issuing invalidates the previous one.
  `npm run dev` starts the mail and RocketChat services with whatever `.env` gives them and **keeps
  going without them** — an unconfigured service exits with a message rather than taking the stack
  down.
- **`npm run plugins:sync` now publishes a plugin change on the bus.** It writes to the database from
  a process of its own, so before that a _running_ server kept its container-type cache and answered
  "Unknown container type" for a freshly installed plugin until somebody restarted it. With no Redis
  the publish goes nowhere and a restart is still the answer.
- **Test targets live in `infra/docker-compose.test.yaml`**: GreenMail (IMAP 3143, SMTP 3025, accounts
  `alice`/`bob` at `note.test`) and RocketChat on 3000 with `admin`/`adminpass`. GreenMail rather than
  dovecot+postfix, because it starts in a second with its accounts declared inline. Neither image can
  run its own healthcheck — there is no HTTP client inside either — so readiness is probed from the
  host. Point a mail account at it with `MAIL_TLS_INSECURE=true`, since a test server's certificate is
  self-signed.
- **Leftover mirror data breaks the search tests.** They assert exact result sets against the shared
  development database, so a mail account left mirrored into `Home` makes three of them fail with
  extra hits. Delete scratch accounts when a probe is done — the same rule as every other e2e leftover,
  with a louder failure.
- **The end-to-end suite shares the development database.** It invites one `@example.test` account per
  run and leaves its containers behind, both of which pile up in the sidebar and the admin list.
  `npm run db:reset -- --yes` clears content and test accounts and keeps everything that makes the
  instance yours. Objects in rustfs are left alone — that is `docker compose down -v`.
- **The agent's tool set is fixed, not plugin-extensible.** §2.5's capability registry is the door
  that opens it, and per-type `agentSchema` (§5.4) is declared in manifests and read by nobody. Until
  then `create_container`/`edit_container` can only fill a `document`, because `document@1` is the
  one CRDT layout the platform itself knows.
- **A turn does not survive a server restart**, and there is one running turn per user. Both are
  deliberate (ADR 0009) and both are visible: the composer is disabled while an answer streams, and a
  restart leaves a prompt with no reply.
- **The agent has no memory between chats and no context compaction.** A long conversation will one
  day be refused by the provider rather than summarised; volz-tool's `compact` node is the precedent
  when that day arrives.
- `Note.md` and `PLAN.md` live in the parent directory, outside this repository, and are therefore not
  version-controlled with the code that implements them.
- **A margin inside `.cm-content` silently breaks clicking.** CodeMirror measures a line with
  `getBoundingClientRect`, which excludes margin, and answers `posAtCoords` from those heights, so
  spacing set as margin is space the height map cannot see and every click below it lands a line low —
  worse the further down the document you go. Heading spacing, the table widget and block embeds all
  had it. Use padding in that stylesheet, always. The `npm run drift` check that caught it lived in
  the editor workbench, which is gone.
- **`WidgetType.ignoreEvent()` defaults to `true`** — "ignore all events". A live-preview widget that
  does not override it swallows every click, and any `EditorView.domEventHandlers` registered for it
  never fires: that is why ticking a checkbox did nothing at all for two milestones. Every widget in
  `editor-document/src/editor/widgets.ts` now answers explicitly.
- **Plugin manifests are not compiled by `build:plugins`** — `vite build` does not typecheck — which is
  how four of the five went months without compiling after `structural` became required. The root
  `npm run typecheck` now runs each plugin's own typecheck; keep new plugins in that list.
- **The editor workbench is gone.** `../editor-lab` — a worktree of this repo served on :8042 with no
  server, database or auth — carried the awkward-case fixtures, a two-tab collaboration probe and the
  click-drift check, and was removed once the editor work it existed for was done. Its unit tests
  moved into the packages they cover before it went. Nothing in this repo depends on it; the loss is
  the click-drift check, which had no home here because it needs a browser and a dev server.
- **Rebuilding a plugin breaks the running instance until you sync it.** The registry fetches a
  manifest once, at install time, and stores it; a plugin build content-hashes its entry, and
  `emptyOutDir` deletes the old one. The instance then asks for a file that is gone, the plugin 404s,
  and every container of its type fails to mount — while the sidebar keeps working, because the
  directory plugin's bundle rarely changes and its hash rarely moves. `npm run plugins:sync`
  re-reads every installed manifest and installs any first-party plugin that has no row yet. Run it
  after `npm run build`.
- **A plugin build must use a relative `base`.** Plugins are reached through the asset proxy at
  `/api/plugins/<id>/assets/*`, so a bundle has no idea at build time what path it is loaded from.
  With the default base of `/`, Vite's preload helper writes `/assets/<chunk>.js` into the entry —
  absolute, resolved against the _page's_ origin, 404 every time. It only bites a plugin that
  code-splits, which is why it lay dormant until the document plugin gained lazy language grammars.
  `scripts/vite-note-plugin.mjs` sets `base: "./"`; do not remove it.
- **There is no markdown table anywhere in the product, on purpose.** `Table` is out of the dialect,
  so pipe syntax parses as a paragraph and no renderer, exporter or clipboard path knows about it.
  Tables are the `table@1` container type, whose cells hold arbitrary content — which a `|`-delimited
  row cannot, at any amount of escaping. The one remaining reader of pipe syntax is
  `plugins/document/src/table-import.ts`: it scans the text (there is no `Table` node to ask the
  parser for any more), builds a real container through the `table.fromCells` capability, and
  replaces the pipes with an embed. That runs only on a focused document with write permission, so
  two clients opening the same document cannot both convert it. Pasted HTML tables still arrive as
  pipes from `htmlToMarkdown` — that is the input to the importer, and the last place a `|` means
  anything.
- **An embed never shows its source, unlike every other construct.** Live preview reveals markup when
  the caret reaches it because that is how you edit the markup — but an embed's source is
  `!embed[<uuid>]{mode=embed}`, which nobody types or reads. Revealing it meant the container you had
  just inserted appeared as a line of raw markup and stayed that way until you moved the caret, and
  the same for any paste ending in an embed; `e2e/documents.spec.ts` was pressing Enter to work
  around it. Embeds are atomic ranges, so the caret steps over the whole thing and one Backspace
  deletes it. Rules still reveal — `---` is three characters a person actually edits.
- **Custom properties are the only thing that crosses a shadow boundary.** A plugin's stylesheet is
  adopted into its shadow root, where the shell's `.dark` class is unreachable — no selector can see
  it — so a stylesheet in `editor-document` cannot ask which theme is on. What does get in is
  inheritance: `--foreground` and friends declared on `:root` are readable inside every shadow tree.
  The code-token palette therefore lives in `client/src/index.css` under `:root` and `.dark`, and
  `editor-document/style.css` only reads it with a mid-lightness fallback for hosts that set nothing.
  Declaring a fallback _as a property_ on `.cm-note-host` is the trap: a local declaration shadows the
  inherited one, so the host's palette is silently overridden on exactly the elements it was for.
- **A container embedded in a reading surface is read-only, and only the host can say so.** An
  embedded container has no way to know what it is mounted inside, so `permission` was the only signal
  and by that measure an embedded table is as editable as one in its own tab — it offered grips, an
  add-row button and editable cells inside a document being read. `UiApi.embed` takes `readonly`;
  `EmbedHost` (the read-only renderer) passes it, the editor's widget does not, which is what keeps a
  table editable in place in a document being written. It clamps `ctx.permission` to `view` and never
  grants anything: the API still decides.
- **CodeMirror base themes cannot be beaten from an adopted stylesheet.** Their selectors are three
  and four classes deep (`.ͼ1 .cm-tooltip.cm-tooltip-autocomplete > ul > li`) and CodeMirror injects
  them into the same shadow root as a `<style>` element — and a shadow root's _adopted_ sheets are
  ordered before its own, so an equally specific rule in `style.css` loses every tie. `EditorView.theme`
  is mounted after every base theme by construction; that is where the slash menu's look lives.
- **The rendered markdown path is a second renderer, and it drifts.** `render/nodes.ts` is what an
  embed, an agent answer and a PDF export go through, and three separate bugs in one session came from
  it having quietly fallen behind the editor: code blocks with no highlighting at all, task items
  where the checkbox and its text were on different lines, and list items carrying a paragraph's
  margins. When something changes in how the editor draws markdown, check whether the renderer draws
  it the same way — `MarkdownView` is not exercised by opening a document in a tab.
- **A core view mounted as an embed loses the shell's stylesheet.** `ui.embed` gives every embedded
  container a shadow root of its own and adopts only `embedSheet` — deliberately, so an embedding
  plugin cannot be handed the shell's classes. But the chat is not a plugin: `core-views.ts` says a
  core view is mounted _without_ a shadow root precisely so it keeps the shell's own components, and
  an embed is the one path that puts it behind a boundary anyway. It rendered as unstyled text for as
  long as chats have been embeddable. The shell's compiled CSS is now snapshotted from
  `document.styleSheets` and adopted alongside the chrome sheet; a plugin is mounted one boundary
  further down and adopted sheets do not cross into a nested root, so nothing leaks. Anything else
  added to `core-views.ts` gets this for free — and anything mounted in that root needs the `.dark`
  class mirrored onto it, because `dark:` compiles to an ancestor selector.
- **A drop belongs to whatever the pointer is over, and to nothing above it.** Two bugs in the
  sidebar, one rule. The middle of a row means "into it", but most rows cannot hold most things, and
  offering nothing there left half of every such row dead; a refused `inside` falls back to an insert
  beside _that_ row, and stops — walking up the ancestors for a level that would accept it is how a
  gesture aimed at one row lands three levels away. The indented box an open row draws its children
  in is the same rule from the other side: it is not a row, so `ContainerTree` read its gutter as the
  tree's empty space and offered the top level. Anything drawn in the tree that is not a
  `[data-slot=container-row]` needs to say which level it belongs to, or the top level will claim it.
- **A container that has no index row is permanently stale, and the sweep spends every run on it.**
  `SearchService.sweep` takes the twenty most recently changed containers with a missing or outdated
  `search_document` row — and `index()` refuses some types outright, so those types have no row, never
  get one, and come back at the front of the next sweep forever. It was invisible while `link` was the
  only refused type, because links are rare and the twenty slots were mostly real work. Sections are
  not rare: one document with an outline was enough to fill the batch and stop the sweep repairing
  anything at all. Anything added to `index()`'s refusal list has to be added to the sweep's `not in`
  as well; they are two halves of one decision sitting forty lines apart.
- **Fixing that made the search suite flaky, and it is worth knowing why before "fixing" it back.**
  The sweep is global, the tests share one Postgres, and `fileParallelism` is on — so a working sweep
  indexes rows another suite is asserting on, and one full run in three now fails somewhere in
  `search.integration.test.ts`. The suite was only deterministic because the sweep was doing nothing.
  One fixture (`Project folder`) is indexed explicitly now for that reason; the rest of the suite
  still races. Do not make the sweep lazier to quiet it.
- **A parent does not learn it has children unless the level is open.** `reconcile` refetched a level
  on `created` only when that level had already been listed, which is right for a listing and wrong
  for the chevron: a document gaining its first section is a row that has to start being expandable
  while nobody is looking at its children. Sections made this obvious — the server creates them as you
  type — but it was always true of anything created by something other than this browser.
- **A section is a container whose content is not addressed by its own id** (ADR 0011), and that is a
  new shape in the data model. `document.section` rows have no CRDT: they carry a `config.path` naming
  their position in the document's outline, and the range is recomputed from the source every time.
  Anything that assumes "container ⇒ its own document" needs a branch for them — the export path and
  the agent's `read_container` both still assume it and have not been taught yet.
- **`dragstart` is the only moment `dataTransfer` may be written, and it is synchronous.** Everything
  a drag will ever say has to be decided in that handler: `getData` reads as the empty string during
  `dragover` (the browser protects the data store so a page cannot inspect what is being dragged over
  it), and by `drop` it is too late to add anything. Two bugs came out of that in one session — a
  section id resolved with an `await` inside `begin`, which arrived after every target had decided the
  drag carried nothing; and the shell not seeing a drag that started inside a plugin at all, because
  the plugin fills `dataTransfer` and the shell reads a ref. The shell listens for `dragstart` on the
  window (bubble phase, the one place `getData` still works) and the document plugin caches its
  outline instead of fetching it mid-drag.
- **A payload that fails to parse must not clear the drag.** The window listener above assigned its
  decode result unconditionally, so an unreadable payload erased the ref `beginDrag` had set one
  handler earlier — the shell's own drag deleting itself on the way out of the element that started
  it. It only ever _sets_ now. What made it unreadable was `tabId` being validated as an `idSchema`: a
  tab id comes from the layout document and looks like `tab-87wn3a-3`, not a uuid.
- **`acceptsEmbeds` reads the plugin registry, so it is blind to core types.** The pane used it to
  decide whether the middle of its body belongs to what is open there, which meant a chat — a core
  type, not a plugin — never got its own middle and a container dropped on a conversation opened a tab
  instead. Ask the narrower question the pane actually has ("does what is open here want the middle")
  rather than the plugin-shaped one.
- **The editor reserves `40vh` under the last line.** That is right for a document — the end of one
  should be scrollable to the middle of the screen — and it _is_ the whole box when the editor is used
  as a composer three lines tall. `.note-composer` in `editor-document/src/style.css` undoes it, and
  lives there rather than in the shell because mail and RocketChat compose with the same editor.

## Editor work in progress (2026-08-13)

Four reported editor faults are **done and verified in a browser** (commit `editor: fix
table-to-table arrow nav, block grips and the measure`):

- arrow navigation chains into a second adjacent block embed (`embed-nav.ts`'s `land`),
- fenced code is draggable and block embeds carry their own grip inside the widget,
- every grip's glyph is one fixed size, the box is one line tall from the block's first line,
- `--note-measure` (56rem, centred) applies to `.cm-content` and `.note-markdown` alike,
- a paragraph reveals as a whole rather than by source line.

**Two items from the same report are not started.** Both are larger than they look.

### Fenced code blocks should be containers

The user wants a multi-line code block to be a container, as a table already is. There are two
precedents and they disagree:

- **The table model** (`plugins/document/src/table-import.ts`): the markdown is an _import format_,
  converted into a real container with its own CRDT and replaced by an embed. Applying it to fenced
  code means removing `FencedCode` from the dialect, which is a much bigger compatibility promise
  than dropping GFM tables was — fenced code is the most common block in every document already
  stored, and export would have to re-emit it.
- **The section model** (ADR 0011): a derived container that names a _range_ of the document and
  holds no bytes. No source rewrite, no CRDT split, works for a reader with no write permission, and
  it already has the reconciliation machinery (`projection.ts`'s `reconcileSectionLevel`).

**Recommendation: the section model**, as a new core type beside `document.section`, reconciled on
the same settle. It gives a code block an id, a tree row, an ACL, a backlink and a drop target —
which is what "become their own containers" is asking for — without touching ADR 0001. It needs an
ADR, a projection pass, and a branch anywhere that assumes "container ⇒ its own CRDT" (the same list
ADR 0011 left behind: the export path and the agent's `read_container`).

### Links should survive edits

Most of this already works and the remaining gaps are specific:

- **Moving a container in the tree** — embeds and references are by id, so a move cannot break one.
  Believed fine; not re-verified.
- **Renaming or reordering a heading** — handled. `reconcileSectionLevel` pairs by _name_ first
  (so a moved heading keeps its id) then by _position_ (so a renamed one does). A heading renamed
  **and** moved in the same settle is still a new section and the old one's embeds die with it —
  ADR 0011 accepts this; a third pass matching on the section's body text would close it.
- **A link in a directory to something deleted** — `link_target_id` is `on delete cascade`, but the
  platform _soft_-deletes (`deleted_at`), which no foreign key sees. A link to a trashed container is
  therefore still a row in the tree. Needs handling in `ContainerService.remove`.
- **An embed or reference whose target is gone** — currently falls into `ContainerHost.vue`'s
  `problem` branch: a red destructive card with a "Try again" button. That is wrong twice, because an
  absence is not a fault and retrying cannot fix it. It needs its own quiet tombstone, distinguished
  from a real load failure by the API answering 404 rather than by the mount throwing.

## 2026-08-14 — sections hold their embeds, and arrows can reach them

Two bugs reported against the same page ("The container model"), fixed and verified in a browser
against the running instance.

- **`document.section` now holds the containers written under its heading** (ADR 0020). It never did:
  the registry declared `contains: ["*"]` and no code path ever parented anything but a section
  there. The level's sort keys were also assigned across sections alone, so a table created earlier
  and a section shared a key and a table sorted above the heading it sits under. Both are in
  `reconcileSectionLevel`, which now reads the embeds alongside the headings and keys the whole level
  in the document's order.
- **Arrow keys enter an embed from any column.** `embed-nav.ts` gated entry on the caret being at
  `line.to`/`line.from` and now asks `moveVertically` whether the key leaves the line at all.

**Existing documents needed a backfill** — the projection only re-derives on a settle, so documents
written before today kept the old parentage until edited. A throwaway CLI built the app and called
`documentProjection.project(id)` over every `document`, `mail-message` and `mediawiki-page` (59 rows);
it is not committed. Anything restored from a backup older than today needs the same treatment.

**Not run: `npm run test:e2e`.** A second stack was live in a worktree at the time (ports 4244/8086)
and the suite attaches to whatever is listening and deletes fixtures. `build`, `lint:check`,
`format:check`, `typecheck` and `npm test` (854) all pass.

## 2026-08-14 — dragging an embedded table

An embedded table could not be dragged at all. Two causes, both fixed; see the commit for detail.

- **Block-embed-ness is a per-line question in the editor.** Two embeds on consecutive lines are one
  markdown paragraph, so `isBlockLevelEmbed` said neither was a block and neither reached
  `draggableBlocks` — while the grip was visible anyway, because the embed widget draws its own
  regardless. `embedFillsItsLine` (editor-model) is the line-level rule; `isBlockLevelEmbed` stays for
  `ast.ts`, which turns a whole paragraph into one block and genuinely needs the paragraph question.
- **A grip inside a replaced line has no position.** `posAtDOM` does not map widget DOM back to the
  line, so the lookup is by container id now, taken from the mount point beside the grip.

**Known, not fixed: the read-only renderer disagrees with the editor about the same documents.**
`toAst` on two stacked embeds gives `heading, paragraph, paragraph` — the tables inline inside one
paragraph — where the editor shows two cards, and a blank line between them gives
`heading, embed, embed, paragraph`. That is export, the HTML/clipboard projection and the agent's
view of the page, all of which read stacked embeds as prose. Fixing it means `paragraphBlock`
splitting one paragraph into several blocks, which changes export output, so it was left alone rather
than folded into a drag fix.

**Also unverified: the drop indicator.** A synthetic `dragover` did not produce
`cm-note-block-drop-before` over an embed _or_ over an ordinary prose line, so the harness is not
exercising that path and says nothing about whether the indicator appears in a real drag. The reorder
itself was verified end to end against the running instance.

## 2026-08-15 — chats in ordinary folders, appearance, and settings that have an owner

Three proposals in `docs/proposals/` implemented, in five commits. Each proposal now carries the
commit that did it, and the reasoning behind each decision is there rather than repeated here.

**A per-user settings store exists now**, and did not before: `user.settings jsonb`, carried on the
user DTO because every key in it decides how the first frame is drawn. Platform preferences live
there (`defaultChatFolderId`, `typeIcons`); a plugin's per-user settings live in `plugin_user_setting`
instead, keyed by (user, plugin) and cascaded, so uninstalling a plugin takes them with it.

**`chats` is gone as a container type.** Migration `0012` converts every row to a `directory`, keeps
its `sparkles` glyph, and points its owner's `defaultChatFolderId` at it. 124 rows converted here;
three real accounts got a pointer. A user whose folder had been renamed gets no pointer and will make
a fresh "Chats" on their next placeless chat — the migration matches on the title, and only e2e
leftovers were in that state.

**Two dialogs replaced three menu entries.** Workspace settings (name, icon, colour) and container
appearance (icon, colour, and "use this icon for every X, for me"). The appearance dialog lives in the
shell, not in the directory plugin, because `builtIn` is a fallback the plugin overrides while
`container.icon`/`color` are platform columns.

**Found and fixed on the way:** a picker opened from inside a dialog was invisible. Both sat at
`z-50`, so DOM order decided and the shell-mounted `ContainerPickerDialog` lost to the dialog that
opened it — it rendered, took focus, and could not be seen. Both nested pickers are raised now.

### Not done, deliberately

- **Appearance and Configure are still two menu entries**, where the proposal sketched one dialog with
  an Appearance section and a Configuration section. `ConfigureContainerDialog` also drives the
  _creation_ flow through `pendingConfigure`, and folding a second concern into that was more risk
  than the tidiness was worth in the same pass. The proposal's argument still holds if it is wanted.
- **The workspace dialog holds name, icon and colour only** — not `folder` or `pinned`, which the
  proposal listed. Those are rail placement rather than identity, and they already have direct menu
  entries.
- **`toDto` sends `userSettings` on the admin plugin row for the asking user.** Correct for the
  settings dialog, and worth knowing before that DTO is cached anywhere per-plugin rather than
  per-user.

### Known flake, pre-existing

`search.integration.test.ts > filters by subtree` fails intermittently in a full run — it asserts
exact result sets against the shared development database. Confirmed pre-existing: with this work
stashed, the suite failed on two of four runs. It passes in isolation every time.

## 2026-08-15 — the pane tree draws itself

Reported: "the pane splitting stuff is a bit fragile — when I do that, other panes resize sometimes
too, and there are also scenarios where it breaks". Both halves reproduced in the browser before
anything was changed, and the cause was one thing (ADR 0022): `LayoutNode.vue` drew the pane tree with
reka's `SplitterGroup`, and a `SplitterPanel` tells its group its size and its order **once, when it
mounts**. Panes come and go while the window is up, so both went stale and the group recomputed the
whole layout from them.

Measured, on a row of two panes, splitting the left one:

- The **untouched** right pane moved from 643px to 514px, with
  `Invalid layout total size: 50%, 50%, 25%` in the console — the group normalised the stale sizes to
  make them add up, emitted the result, and `@layout` wrote it back to the document.
- Inserting a pane **before** an existing one left two panels claiming the same order: the document
  said 40/40/20 while the screen showed 40/20/40, so a divider dragged from there moved a different
  pair of panes than the one it sat between.

**The fix is flexbox and a divider of ours** — `PaneResizer` is now a sibling of `PanelResizer`
(the sidebar's and the agent panel's edge) rather than a wrapper around a library handle. The document
is the only source of a pane's size; nothing measures the panes and writes back what it found. After
the change, splitting the left of two panes leaves the right one at exactly x957 w643, and every
scenario below reports the document and the screen in agreement.

### Four more found while testing, all fixed

- **The divider between stacked panes could not be grabbed.** Its rules were selected by reka's
  `[data-orientation="vertical"]` — the _group's_ axis — so a horizontal line got the vertical
  styling: one pixel wide, no pixels tall, and a hit area to match. It is a class now, agreeing with
  the `aria-orientation` beside it.
- **`normalize` never settled.** Rescaling a sibling group to add up to a hundred rounds to a
  thousandth, so a row of six lands on 100.001 and the next pass took a thousandth off the largest
  pane, and the one after that took another. Nothing moved on screen, but the arrangement was never
  equal to itself twice — which is what ADR 0019 compares to decide whether a saved workspace has
  anything to save, so the dot on the tile could never go out.
- **A pane's only tab, dropped on that pane's own edge, rebuilt the pane.** The window ended up
  looking identical and the pane had a new id, so the editor inside it was torn down and remade —
  losing its selection, scroll position and undo history for a gesture that did nothing. `splitPane`
  answers it as the no-op it is.
- **A pane could be divided until it was shorter than its own tab strip** (57px was reached by
  ordinary dragging), with no way back: the dividers are hidden under the strips and the panes are too
  small to drop anything on. One minimum in pixels now serves both places — a divider will not pull a
  pane below it, and a pane that cannot give both halves that much is not offered a split zone at all.
  The edge of a pane that small is the pane itself, and a drop there opens there.
- **The divider swallowed drops aimed at the border.** Its hit strip is wider than its line and sits
  above the panes either side, which is right for a pointer and wrong for a drop: measured, the point
  two pixels inside a pane hit the divider, so a tab aimed at the very edge — where somebody aims a tab
  they mean to split with — landed on something that accepts nothing. It stops taking pointer events
  while anything is being dragged.

### How it was tested

- `test/layout-fuzz.test.ts` — 500 seeded sequences of 50 random operations against the pure tree,
  checking after every one that the document is a tree, that no empty pane or one-child split
  survived, that a parent still precedes its children in the flat list (`prune` depends on it), that
  splitting and moving neither lose a tab nor invent one, and that `normalize` is a fixed point. Run
  at 2500×60 while hunting; committed at 500×50 to keep the suite quick.
- Four browser probes against the running stack, all in `scratchpad/`: a split probe (the reported
  case, measured pane by pane), a divider probe (both orientations, drag, keyboard, the minimum, and a
  reload), a teardown probe (the last tab dragged out of a pane, and the collapse chain), and a border
  probe (what is really under the pointer at a pane's edge). Plus a stress probe: 40 real gestures
  from a seeded sequence, comparing the document against the screen for every split after every one —
  eight seeds, no complaints, no console warnings, no page errors.

### Not done

- **No e2e spec for any of this.** The suite attaches to whatever stack is listening and deletes the
  `Tests` directory in the shared database, so it stays unrun while the development stack is up. The
  rendering half is covered by the probes above rather than by anything committed, which is the gap to
  close if this area is touched again.
- `components/ui/resizable` is now unused. Left in place: it is shadcn CLI output, not ours to curate,
  and a form with a fixed set of panels is what it is good at.

## 2026-08-15 — opening a mail or a chat marks it read

Reported: "the mail and rocketchat mark as read by opening a chat/mail does not seem to work/not be
implemented." The second half was right. Both plugins mirrored unread state **inwards only** — IMAP's
`\Seen` into `config.seen`, RocketChat's subscription count into `config.unread` — and nothing in
either of them ever wrote the other way. There was no `read` action, no `markSeen`, no
`subscriptions.read`: a mail read here stayed bold here and stayed new on the phone, and a room read
here kept its badge until somebody opened it in RocketChat's own client.

### Why it has to go upstream

Zeroing our own copy would have been half a feature and would not even have held. `unread` is read off
the subscription on **every** mirror pass, so a count cleared only locally comes back thirty seconds
later wearing the server's answer. The same is true of mail the moment a folder's `UIDVALIDITY`
changes and its flags are learned again from scratch. Both plugins therefore tell the far end first
and write our copy second — and a server that refuses leaves the mark where it was, which is the
truth.

- **Mail.** `MailProvider.markSeen(path, uids)` → `UID STORE +FLAGS (\Seen)` (`imap.ts`), behind a
  `read` action that accepts a **message or a thread**. A thread marks every message in it: the folder
  lists one row per conversation and a reader who opens one and finds it still bold has been told
  nothing. Opening a mail that is already read costs one listing and no connection.
- **RocketChat.** `ChatSource.markRead(roomId)` → `subscriptions.read`, behind a `read` action on a
  channel. `rid` rather than `roomId` — both are accepted today, only `rid` by the older servers, and
  they are validated as alternatives with no extra properties, so sending both satisfies neither.

### The browser half

`MailMessage` marks on the body being drawn, `MailThread` after its load finds anything unseen, and
the conversation is driven by the **count** rather than by the mount, so a message arriving in a room
already on screen is read too. All three guard the same two ways, in `mail/src/read.ts` and inline in
`Conversation.vue`: one call in flight at a time, and nothing ever again once the platform has refused
— a reader with `view` on somebody else's account may not write the flag, and the trigger is a value
the poll rewrites every thirty seconds.

Nothing writes the config locally and nothing is shown on failure. The bold row goes out when the
container change arrives, which is the same path a mail read on somebody's phone would come back
through.

### Two things found on the way

- **The folder list never heard about a mail being read inside a thread.** It redrew on changes whose
  `parentId` was the folder, and a thread's messages are children of the _thread_. So the row it was
  drawing stayed bold. It now also watches its own rows.
- **Three views reloaded once per revision.** Reading a conversation of fifteen writes fifteen, and
  each was a full reload of the list or the thread. Coalesced at 200ms, as the conversation already
  was.

### How it was tested

- `mail/test/read.test.ts` — the guards, which are the part that can loop: one call while one is in
  flight, asking again after it finishes, silence after a refusal, and a refusal kept to the container
  it was refused for.
- Against the running stack: the chat action on a genuinely unread room (1 → 0, and **still 0 after a
  full mirror pass**, which is what proves the upstream call landed); `markSeen` against the real
  GreenMail, where uid 1 went from no flags to `\Seen`, and a uid that no longer exists came back a
  no-op rather than an error.
- In a browser, through the sidebar rather than a URL (a URL loses to the restored layout): the rail's
  "Nik 1" badge gone the moment the room was clicked, and a folder row drawn in normal weight while
  every other row stayed bold — 7 unread rows before the click, 6 after.

### Two follow-ups, from looking at it

Reported straight after: "mail behaves now very weird, it seems to reload once I click on a mail" and
"the read and unread ones have no visual distinction (do this like on gmail)". Both fair.

- **The list and the reader reloaded themselves when a mail was opened.** Marking a conversation read
  writes a revision per message, and both views answered every one of them by _listing again_ — which
  puts "Loading…" up in place of the thing that was just clicked and sends the list back to the top.
  The list now redraws **one row** for anything that happened inside a conversation already on screen
  or to a row's own container, and only lists the folder again when the set of rows can actually have
  changed (a mail arriving, a conversation deleted). A reload it did not ask for is `quiet`: no
  loading state, no scroll restore. Measured by sampling the DOM every 40ms for two seconds after a
  click — "Loading…" never appears, the row count never dips, the reader is up in 40ms and its three
  entries never flicker.
- **Read and unread looked the same.** The only difference was `font-weight: 600` on the sender and
  subject, at 14px, in the same near-black as everything else — which at a glance is no difference at
  all. Drawn the way Gmail draws it now: an unread row sits on the page's own background in
  full-strength type; a read one recedes into a faint band with its sender, subject and date in the
  muted colour. The tint is a third of `--muted` on purpose — that token is also `--accent`, so a read
  row at full strength would look permanently hovered. The three states are now ordered: plain, faint,
  accent. Checked in both themes.

### Not done

- **Nothing learns that a mail was read somewhere else.** The mirror only ever visits messages above
  its high-water mark, so a mail opened in Thunderbird stays bold here for ever. Closing it means
  re-reading flags for the whole window on every pass, which is a change to the shape of the poll and
  not to this.
- **No e2e spec**, for the reason recorded above: the suite deletes the `Tests` directory in the shared
  database, so it stays unrun while the development stack is up.

## 2026-08-15 — the calendar gets its gestures

Five things asked for by hand, plus the heading.

- **A multi-day event is one bar.** It was a chip repeated in every cell it touched, so nothing on
  screen distinguished one conference from three meetings with the same name. A week is now laid out
  in lanes (`layOutWeek` in `model.ts`) and an entry spans the columns it covers, cut only at the week
  boundary — the halves are drawn flat against that edge to say they continue. The lane is what makes
  it possible: a run reserves one row for its whole width, so a cell can no longer own its own list,
  which is why `MonthGrid` is now two layers (cells for the pointer, lanes for the bars).
- **How many lanes fit is measured**, not fixed at three: the rows share whatever height the pane has,
  and a maximised month was hiding two thirds of itself behind "+n more".
- **Clicking a slot no longer creates anything.** It opens a quick-create popup — title, when, all-day
  — and nothing is written until Save. (It had a "More options" button that opened the full editor;
  that was taken out on 2026-08-16 — see below — because opening the editor meant creating the event.)
- **Dragging draws a span**: down a column for a time (quarter-hour snap, with a ghost block showing
  what it currently means), across days for an all-day run. The hour boxes became lines
  (`pointer-events: none`) so a drag can stop at half past.
- **Every surface has a context menu.** An event offers Open, Duplicate, Move to today, Delete; empty
  space offers to create where it was opened. One component for all of them, so the same event does
  not offer different things in the month and in the week. Items are disabled rather than hidden
  without permission, so nothing moves about.
- **The wheel pages the month**, borrowed only once the rows have finished scrolling natively, with a
  threshold and a cooldown so a trackpad's stream of small deltas is one month rather than five.
- **The heading is a control**: it opens a year of months with arrows for the year, keeping the day of
  the month (clamped to the target month's length).

`movedToToday` came out of the container action on the way past — it rebuilt an all-day event from a
default, which silently turned a three-day workshop into a one-day one.

### How it was tested

23 measured checks in a real browser against the running instance (a standalone Playwright script,
not the suite — see below), including: a three-day event is _one_ element three columns wide; a
nine-day one is two halves carrying `is-continued-before`/`after`; no two bars overlap; clicking
creates nothing and Escape leaves no trace; a dragged span saves the times it drew. 49 unit tests
cover the lane packing, the range arithmetic and `movedToToday`.

**The bug that justifies measuring rather than screenshotting.** The month picker shipped `static`
instead of `fixed` at first. It opened, listed twelve months, and navigated correctly — every
functional check passed — while being drawn at the bottom of the pane, because a static element
ignores `left` and `top`. Only its bounding box said so. The checks now assert that the quick popup
and the context menu are drawn _at the pointer_, not merely that they are visible.

### Not done

- **No e2e spec**, for the reason recorded above: the suite deletes the `Tests` directory in the shared
  database, and another session was working in this tree at the time.
- **Nothing can be moved or resized by dragging** — a drag creates, it does not edit. Moving an event
  to another day still means opening it, or "Move to today".
- **The picker has no year grid.** Months and days are both one flip away and the year can be typed,
  so the only thing left is choosing a year by pointing at it, which nothing has yet asked for.
- **Timed events in the month still do not overlap-pack** within a lane: two meetings at the same hour
  take two lanes, which is correct but spends vertical room a side-by-side split would not.

## 2026-08-15 — the calendar moves, and the picker becomes a calendar

Follow-ups to the entry above, all asked for by hand while looking at it.

- **The go-to popup is a miniature month.** It offered twelve months, which is not an instruction the
  week and day views can act on: "go to March" has to land on a _day_, and choosing which one is what
  the person opening it there is doing. So it draws a mini month grid, and the twelve months are one
  flip behind the header, which is where the "next March" case is answered. Today is outlined and the
  day the calendar is pointed at is filled — two different questions, so two different marks, and
  they coincide often enough that one alone would read as both.
- **The year is typeable** as well as steppable: 2031 is five presses of an arrow otherwise.
- **The picker's panes slide**, in the direction they are going, and fade when flipping between days
  and months.
- **The grid itself moves when the calendar does** — a 1.25rem nudge with a fade, 170ms, in the
  direction of travel; a change of view fades without travelling.

### A burst does not animate

Holding an arrow down, or scrolling continuously, arrives as steps a couple of hundred milliseconds
apart, and animating each one turns a fast scan through the year into a queue of little animations
lagging behind the pointer. A step within 260ms of the last one cancels whatever is running and
simply lands. Measured: one deliberate click animates, one of six rapid clicks does, and none of six
continuous wheel steps do — the wheel's own 220ms cooldown puts it inside that window by design.

It is animated **imperatively on a wrapper** (`element.animate`), not by keying the grids and letting
a `<Transition>` cross-fade them. A key rebuilds the component, and `TimeGrid` opens itself at the
working hour on mount — so paging a week would throw away wherever the reader had scrolled to, every
time. There is a check for exactly that: scroll to 900, step a week, still 900.

### Two layout bugs, both found by measuring rather than by looking

- **`position: static` on the picker card.** Every functional check passed — it opened, listed twelve
  months, navigated — while being drawn at the bottom of the pane. One shared rule gives three popups
  their `fixed`; the new one was simply not in the selector list.
- **`height: 100%` against a parent with only `min-height`** resolves to auto, so the months pane
  collapsed to its three rows and sat at the top of a hole. The stage is a grid now and the pane is an
  auto track that stretches.

### Not done

- **Escape's two meanings are hard-coded.** Escape in the year field cancels the edit and a second one
  closes the popup, which is right, but `dismissible` learns about it through a `reason` argument
  rather than anything like a focus stack. A third nested editor would need the same trick again.
- **The nudge is the same distance whatever the pane's width.** It looks right from a half pane to a
  maximised one, but it is a constant, not a proportion.

## The wiki lists, and fetches when asked (ADR 0023)

The wiki mirror said "nothing bulk-loads" in three places and, on the first pass over a site nobody
had mirrored yet, fetched the wikitext of every page in the window and downloaded every picture they
embedded. The comments were describing the _update check_, which is genuinely cheap; "every page
whose revision differs from what is stored" is simply every page there is when nothing is stored.
Chat had the right shape already — add a server, get the rooms, read a room when somebody opens it —
so this is the wiki brought into line with it, plus the door that shape needs.

**What a pass does now.** `listPages` returns ids, titles, revision ids and a redirect flag, 500 per
request, and `readSite` turns them into a row per page with `revisionId: 0` and no content.
`latestRevisionId` is what the wiki has; `revisionId` is what is stored; equal means done. Text is
read for exactly two things: a page already mirrored whose revision moved, and a redirect whose
target may have changed (fifty bytes, and it is what makes every other page's links land).

**Opening a page fetches it** — that one page and the pictures it embeds, not its links, which are
other rows that fetch themselves when somebody goes there. `PageView` says "Fetching this page from
the wiki…" while it happens, which is once per page.

**The `pages` window is by recency now**, which is what the setting always claimed. `allpages`
enumerates alphabetically and there is no generator that sorts by last edit, so the walk collects ids
and timestamps up to `MAX_SCAN` (5000) and sorts here. Alphabetical order made `pages: 200` mean
"everything up to Barometer" — a wiki whose edits were under S was mirrored once and never updated
again. Recency also makes the update check right by construction: a page that changed is by
definition recently edited, so the window is where changes arrive.

**Bulk fetching is a context-menu action**, which the platform had no way to express. Manifests can
now declare `actions` per container type — id, label, icon, optional confirmation, permission — and
`ContainerRow` draws them and calls the plugin's RPC route. The platform does not know what any of
them mean, exactly like every other plugin RPC. Declared today:

- wiki site: check for changes now, fetch every page's text, fetch everything with files, stop;
- chat room: fetch the whole history, stop fetching this room, check for new messages.

**`BulkJobs` in `@note/plugin-sdk-server`** is the shared shape both use: one job per subject, a pace
between upstream requests (`MEDIAWIKI_BULK_PACE_MS`, default 1000; `ROCKETCHAT_BULK_PACE_MS`, default
1500), cancellation that lands at the next pause, and `cancelAll()` on the way down. Jobs answer the
RPC immediately — a fetch outlives the request — and post one deduplicated notification when they
end. Resumable by construction: the work list is "what the containers say is missing", so a stopped
or crashed job carries on where it left off.

**A chat paging bug fell out of it.** History paged backwards from the oldest _stored_ message, and
join notices are deliberately not stored — so a page of nothing but notices moved the cursor nowhere
and the next request asked for the same window. Rooms now carry `oldestSeen`, which is how far back
the mirror has _looked_; the whole-room fetch stops when it stops moving, and a reader's scroll no
longer stalls in the same place.

**Verified in the browser** against the dev wiki on 8082: adding a site made five rows and fetched no
text (`[wiki] Lazy wiki check: 5 new pages listed`, five containers with `revisionId 0`); opening
_Export pipeline_ showed the fetching note and then the page with its diagram embedded; the menu
carried all four wiki actions and all three chat ones; "Fetch every page's text" confirmed, toasted,
ran in the background and filled all five pages; "Fetch the whole history" on `general` reported "0
messages; this is the whole room" as a notification. The **existing** `Note Test Wiki` migrated with
no requests at all — its pages already held the current revision, so the first listing pass set
`latestRevisionId` and found nothing stale.

**Not done.**

- Nothing prompts for the bulk fetch, so a fresh wiki is invisible to the agent until somebody runs
  it. A `fetchAll` site setting is the obvious follow-up and was deliberately left out (ADR 0023).
- `filesAt` is a second mark: a page can be current in text and behind in pictures, which is what
  makes "text only" and "with files" separate questions. A wiki fetched text-only re-reads the pages
  that have pictures when the files are asked for later.
- `MAX_SCAN` caps the listing at 5000 pages; beyond it the window is the first 5000 titles
  alphabetically, which is the old bug at a higher threshold. `list=recentchanges` on top of the walk
  is what a wiki that large wants.
- The mediawiki and literature services ran `tsx` without `watch`, so editing their service code did
  nothing until a restart — three sessions' worth of "the fix did not apply". Both say `tsx watch`
  now, like mail and rocketchat.

## 2026-08-15 — the calendar files its own entries

A calendar's entries are its children, so a year in, the tree row for one opens into a thousand
appointments in no order anybody can use. Entries are now filed under `calendar / year / month`.

- **A third container type, `calendar-period`**, for the year and the month. **Structural**, exactly
  as a directory is — a month _is_ the entries under it, so the shell expands it rather than opening
  it, and it needs no `render` at all. It is in no "New…" menu: `creatableIn` names only the two
  places the plugin itself puts one, because these are made as entries land, not chosen.
- **The truth is in `config`, never the title.** A folder carries `{ period, year, month }`, so
  matching, sorting and re-filing never parse a name — the title is a label in whatever locale first
  needed the folder, and renaming it must not break where the next event goes.
- **Position is computed, not appended.** Entries do not arrive in order: importing last year after
  this year, or a January after a March, would otherwise leave the tree in creation order, which is
  the disorder the folders exist to remove. Creating appends (the create contract carries no index),
  so a folder that is not last is created and then moved — once, on the first entry of a month.
- **Everything that writes a date files it**: the grid, the quick-create popup, Duplicate, and the
  `calendar.createEvent` capability, which mail and the agent reach the calendar through and which
  should not have to know the folders exist.
- **Changing a date re-files.** The editor after a write, and "Move to today", both call `refile` —
  an entry that keeps March's folder after being moved to April is how the filing would quietly stop
  meaning anything.

### The unexpected half: it made reading cheap

A view that knows its own dates asks for the three folders it can see instead of a calendar's whole
history. `loadEntries` takes a window and skips year and month subtrees outside it; `CalendarView`
reloads on the _months_ on screen rather than on the anchor, so paging inside one month is free.
`toText` asks for the quarter it prints. The export is the one reader that still walks everything, on
purpose — an export missing the years either side of today would be worse than a slow one.

### What that costs, said plainly

An entry is filed by the month it **starts** in, so the fetch widens by two months back. An entry
longer than that, beginning before the window, is not drawn. Two months is where cheap stops and
guessing starts; it is a real limit, not a rare case explained away.

### Migration is offered, not done

`calendar.organise` ("File loose entries") files what is lying directly in a calendar, behind a
confirm that says how many. Moving a hundred of somebody's containers while they are looking at a
month is not a thing to do on sight — and every reader handles loose entries anyway, so nothing is
broken until it is run.

### Sample data

`node scripts/seed-calendar.mjs` now writes **fourteen months of history** as well as this month —
a weekly team meeting, a monthly close, quarterly reviews and trips, ~110 entries across 18 folders —
all filed, so the structure has something to organise. It also files anything an earlier run left
loose in its own fixture calendar, which is the one place doing that silently is right.

### How it was tested

11 checks against the running instance: the shape straight from the API (years in order, months in
order inside them, entries inside those), the tree expanded to `Work calendar → 2025 → June →
Team-Meeting`, the month view drawing entries read out of folders, paging ten months back loading a
folder it had never read, a new entry landing in its own year and month, and "Move to today" carrying
an entry from `2025/October` to `2026/August`. The earlier suites still pass — 41 browser checks in
all — after their own assumption that entries are direct children was corrected.

### Not done

- **Two tabs can race a folder into existence twice.** Nothing is cached between calls precisely so
  that another browser's new month is seen, but two creates in the same instant would make two
  Augusts. A unique constraint on `(parent, config)` is not a thing the platform offers, and the
  honest fix is for the plugin to re-read and merge, which is not written.
- **Weeks and days are not folders.** A month with two hundred entries in it is the next version of
  this problem, and it is not one this instance can produce yet.
- **Nothing rebalances after a rename.** A person who renames "August" to "Sommer" keeps the folder
  and everything still files into it — the config decides — but the label is theirs from then on.

## 2026-08-15 — three small ones: the chat folder, the file gate, the paper

Three things the user reported in one message, each independent of the others.

### "New chats go here" left the folder menu

Where a placeless chat lands is a per-user pointer (`UserSettings.defaultChatFolderId`), and it was
set by a context-menu item on every directory in the sidebar. That put a question about _chats_ in
front of somebody right-clicking a folder about something else, and hid it from everybody who was in
a conversation wondering where it had been filed. It is a gear at the top right of a chat now, beside
new-chat and recent-chats in `ChatToolbar` — a label saying where they go, and "Choose a folder…"
opening the shell's own container picker restricted to directories.

There is deliberately **no** reset item. Clearing the pointer does not mean "back to the Chats
folder": `ChatService.home` creates one unconditionally when the pointer is absent, so an account
that already has a folder called Chats would end up with two. Picking that folder is the same intent
and leaves the tree alone.

### The file gate can be answered

`FileView`'s unsafe panel offered "Show it anyway" and a download. The durable answer — "Mark it
safe", which is what the flag has been waiting for since §7.2 was written — lived on the _caution
strip_, which only appears over a file that is already being shown, which for a gated type never
happens. So a PDF could be revealed as often as you liked and never marked, and the gate came back on
every open, for ever. Both buttons are on the panel now (`file-gate-mark-safe`), and the caution strip
stays after a reveal rather than disappearing, because revealing answered nothing.

### An arXiv import fetches the paper

`lookup` now also answers **where the PDF is**: arXiv always says (`https://arxiv.org/pdf/<version>`,
the version the entry cites), and a page says when it emits `citation_pdf_url`, resolved against the
page and kept even when the page's DOI is what fills the fields in. A DOI on its own says nothing, so
it offers nothing.

`downloadPdf` fetches it through `followSafely` — the same DNS-and-redirect guard as a pasted URL,
because the address came back through the browser — bounded by `LITERATURE_MAX_PDF_MB` (64) and read
incrementally, since `content-length` is a claim by the far end. **The bytes are checked, not the
promise:** a sign-in page answered at a PDF's address is a `200 text/html` that would otherwise be
stored as `attention.pdf` and open as a broken document some weeks later. `%PDF-` settles it.

`attach.ts` then does the container half: a `file` child, an upload flagged **safe** (§3.4 — the
paper is the thing the person asked for by name), and `sourceUrl` in its config so a second import,
or a rename, does not fetch it twice. A failed upload deletes the container it made rather than
leaving an empty drop zone under the paper.

This made the literature service the first RPC-only service that _writes_: it holds a
`PluginServiceClient` now, and still no event stream.

Two things came with it:

- **`fetchPdf` on the source's context menu**, for everything that predates this — seeded entries,
  hand-typed ones, an import on a day the publisher was down. It re-runs the lookup from the record's
  own `eprint` or `url` rather than storing a fourth copy of the address.
- **A menu action may answer `ok: false`**, which `ContainerRow` shows as a warning rather than as a
  success. "Nothing there says where the PDF is" is neither an error to throw nor a result to
  announce, and it is the only convention that contract has beyond "say something".

### How it was tested

997 unit tests (up 17: nine on where the paper is and what `downloadPdf` refuses, eight on the
attach). Then in a browser against the running instance: the gear's menu reading _"New chats go to /
Chats / Choose a folder…"_, the picker titled _Where new chats go_, the toast, and the name still
right on reopening; a folder's context menu with no mention of chats in it; a scratch literature
source taking `arXiv:1706.03762` and coming back titled _Attention Is All You Need_ with
`1706.03762v7.pdf`, 2,215,244 bytes, `sourceUrl` set; that file flipped to `unsafe`, showing the gate
with _Show it anyway · Mark it safe · Download_, and the real fifteen-page paper rendering after the
vouch. The scratch source was deleted afterwards.

### Not done

- **`citation_pdf_url` is only as good as the publisher.** A paywalled page names a PDF that answers
  with a sign-in page; the import says "The PDF could not be fetched" and leaves a perfectly good
  citation. There is no OpenAlex/Unpaywall lookup for an open copy elsewhere.
- **`literature.fromBibtex` fetches nothing.** A `.bib` file with forty entries creates forty sources
  and no PDFs — each of them can be asked individually from its menu, which is forty menus. A bulk
  job like the wiki's (ADR 0023) is the obvious shape if this turns out to matter.
- **The agent cannot ask for a paper.** `fetchPdf` is a context-menu action, not a capability.

## 2026-08-15 — the PDF viewer becomes a reader

The old one showed one page at a time behind Previous and Next, zoomed by button in 25% steps, and
left finding anything to the browser — which could only ever search the single page in the DOM. The
user's word for it was "shit", and the instruction was to be highly inspired by the volz-tool, whose
reader is a Vue/pdf.js component solving exactly this. So this is a port of `PdfDocumentView` +
`PdfPage` from `workspace/volz-tool/volz-tool/web`, adapted to a plugin: plain CSS instead of
Tailwind, no vueuse, no reka-ui, a shadow root, and pdf.js running **without a worker** (see
`pdf.ts`), which makes laziness load-bearing rather than a nicety.

**What it does now.** Every page in one scroller. Page navigation, a page box you can type into, and
a counter that follows the scroll. Zoom by button, by Ctrl+wheel and by trackpad pinch (which arrives
as a wheel event with `ctrlKey`, so one handler covers both), plus fit-to-width — which is also what
a document opens at, capped at 150% so a wide pane and a small page do not open at 300%. Ctrl+F opens
find-in-document: every hit in the _document_ counted, boxed over the text layer, walked with Enter
and Shift+Enter, the current one emphasised and scrolled to.

**The three ideas worth naming**, all of them the volz-tool's:

- **A page renders when it comes near** (`IntersectionObserver`, 150% of the viewport as slack) and
  resolves its own `PDFPageProxy` at the same moment. Until then it is a box sized from page one's
  dimensions, so the scrollbar is honest without three hundred pages having been parsed.
- **Zoom reflows before it re-rasters.** The page box is sized by arithmetic at the target scale
  immediately, and the bitmap already on screen is CSS-scaled to fill it; a fresh raster lands on a
  150ms cadence and snaps the transform back to 1. Without it, a wheel zoom on the main thread is a
  freeze per tick.
- **The new bitmap is blitted, not painted in place.** Rendering into a detached canvas and drawing
  it in one step means the visible page never blanks, which is what resizing a live canvas does.

**Search is two halves that must agree.** The counter walks text extracted from the whole document;
the painter walks one page's rendered text layer. `pdf-search.ts` is the pure matcher both use, and
it joins text items the same way in both places so that "hit 3 of 97" boxes the same words the
counter counted. Extraction is deferred to the first Ctrl+F — on this thread it is a stutter, and one
nobody asked for if they only wanted to read.

**Ctrl+F and several open readers.** The shell mounts plugin instances for panes and for tabs that
have scrolled out of the live window, so a keystroke reaches all of them. The reader holding focus
wins; if none does, the only one on screen takes it; if two are on screen the key goes to the browser
rather than being guessed at. The registry is a module-level `Set` in the component's plain `<script>`
block — the bundle is loaded once and mounted many times, so module scope is exactly "this tab".

Two things came back from looking at it. The scroller had the volz-tool's muted backdrop behind the
pages, which reads as a document viewer inside a document viewer when the pane is already a reading
surface — gone, so a page is a white sheet with a shadow on whatever the pane is. And it scrolled with
the operating system's bar: a stylesheet is adopted per shadow root and the shell's does not cross the
boundary, so the platform's scrollbar has to be restated inside the plugin, exactly as
`plugins/mail/src/style.css` does. It is the same `@supports` split as `client/src/index.css`, for the
same reason — Chromium disables `::-webkit-scrollbar` styling on any element that sets a standard
scrollbar property, so declaring both would leave every browser with the plainer one.

One thing the port got wrong on the first pass and is worth remembering: the volz-tool's wheel
handler feeds `deltaY` straight into `Math.exp(-deltaY * 0.01)`, which is right for a trackpad's
stream of small deltas and wildly wrong for a mouse wheel's notch of 120 — one notch tripled the
scale and four hit the ceiling. It is normalised by `deltaMode` and capped at a notch now, so a wheel
click is about an eighth either way.

### How it was tested

Nine unit tests on the matcher (joining, overlap, the split of a match across text items — the case
that matters, since PDFs break words across items constantly). Then in a browser against the running
instance, on the fifteen-page arXiv paper: 15 page boxes in the DOM with 2 painted, 5 painted and the
counter reading 6 after scrolling a third of the way down, one Ctrl+wheel notch moving 150% → 169%
and a plain wheel scrolling instead, Ctrl+F finding **97** occurrences of "attention", Enter walking
to 3/97 with the active hit boxed and centred, Escape closing it, and Fit landing on 171%. The
`preview` half was checked separately, in a document embedding the PDF (one canvas, no toolbar) and
through an actual export job — the render service's own Chromium waits for `data-export-ready`, which
is the viewer's `ready` emit, and it came back a PDF.

`npm run test:e2e` was **not** run: `e2e/files.spec.ts` covers this component, but the suite attaches
to whatever stack is listening and deletes its fixtures, and the user's is up.

The scrollbar is the one thing that could not be checked by driving the browser: headless Chromium
draws no scrollbar at all, styled or not — a control div with an explicit `::-webkit-scrollbar` width
measures the same zero gutter as one without, and screenshots to nothing. What was checked is that the
ten rules are in the shadow root's adopted stylesheet and that they are the shell's own; the pixels
want a real window.

### Not done

- **No text selection across pages.** Each page's text layer is its own; dragging from one page into
  the next selects only where the pointer started, which is also what the browser's built-in viewer
  does with its own layers.
- **Nothing is remembered.** Page and zoom reset when the tab is rebuilt. `ctx.view` exists for
  exactly this and the viewer does not take a `ctx`.
- **No outline, no thumbnails, no rotation, no annotations.** `getOutline` is one call away and would
  be the obvious next thing for a long report.
- **Search is literal.** No regex, no whole-word, no diacritic folding; a query spanning a hyphenated
  line break does not match, because the text items do not contain the hyphen the eye sees.

## 2026-08-15 — date and time fields of our own

`<input type="date">` and `type="time"` were two problems wearing one coat. They draw the operating
system's popup — a different control on every machine, in the platform's colours rather than the
theme's — and they only offer it from a small icon at the end of the field, so a field that is
focused and obviously the thing being edited shows nothing until you find and hit a nine-pixel
target.

- **`DateField`** is a button showing the formatted day, and a popup with `MiniMonth` in it. Today is
  outlined, the chosen day is filled, and the arrows browse months without changing the value.
- **`TimeField`** is the list every calendar shows, at quarter-hour steps, opened scrolled to the
  value rather than to midnight. It is an `<input>`, not a button, because a list is right for "half
  past two" and useless for 08:47 — and a time, unlike a date, is unambiguous to parse: `9`, `930`,
  `9:30`, `9.30`, `21:30` and `9 pm` all mean something exact. What it cannot read it leaves alone.
- **Focus opens them**, which was the request: the control being active is what shows the picker,
  including when focus arrived by tab. Click and `ArrowDown`/`Enter`/`Space` open them too, Escape
  closes, and the field keeps a visible `:focus` outline — `:focus`, not `:focus-visible`, because
  it is true however the focus arrived.
- **`MiniMonth`** came out of `PeriodPicker`, which now uses it too. Two copies of the same grid
  would have drifted within a milestone, in the way that leaves one of them marking today.

### Nested dismissal, properly this time

A picker inside the quick-create popup is two dismissibles at once, and the previous entry called
this out as not done. Two things had to be true, and only the second is load-bearing:

- **A stack of what is open**, which is not a stack of what is _mounted_. Vue runs a child's
  `onMounted` before its parent's, so a field living permanently inside the popup registered first
  and ordering by mount put the outer one on top.
- **The event itself carries the claim.** Listeners on one node all run whatever `stopPropagation`
  says, and closing pops the stack entry — so the next listener for the same keypress found _itself_
  on top and closed too. One Escape shut the date picker and the half-written event behind it. A
  `WeakSet` of answered events fixes it in either order; the stack only decides who should act.

### Three bugs the browser found, none of them visible to a unit test

- **Picking a day reopened the picker.** Handing focus back to the field after a pick fires `focus`,
  which is what opens it. A flag around the `focus()` call — focus events dispatch synchronously, so
  nothing can run in between.
- **The time list opened showing one row.** It narrows as you type, and the box already contained
  the current value, which matches exactly one of ninety-six. It only filters once something has
  actually been typed now.
- **Escape after picking looked broken.** It is not: the field keeps focus, so re-focusing it is a
  no-op and `ArrowDown` is the way back in, which is what a combobox does.

### How it was tested

15 checks: no native inputs left in either surface, focus alone opening each, the popup anchored
under its field, Escape closing the picker and _not_ the event being written, `ArrowDown` reopening,
picking a day and a time writing back, a typed `0847` landing as 08:47 in the stored container, and
the full editor using the same fields. All five suites still pass — 67 browser checks — with the 49
unit tests, eslint, prettier and `vue-tsc` clean.

### Not done

- **No range awareness between the two dates.** Picking a start after the end still relies on
  `gather()` to push the end along, which is the behaviour the native inputs had; a picker that greyed
  out impossible days would be better and is not written.
- **The time list has no keyboard cursor.** `ArrowDown` opens it and Enter takes what was typed, but
  the arrows do not walk the options once it is up.
- **`MiniMonth` has no keyboard navigation either** — the days are buttons, so Tab reaches them, but
  arrow keys do not move between them the way a date grid should.

## 2026-08-15 — the month grid, broken by a long title

Reported by eye, and obvious in a screenshot: bars in the wrong columns, titles running across
neighbouring days and off the right-hand edge of the grid.

**A chip could not be narrower than its text.** A flex item's `min-width` is `auto`, so
"Interview (overlaps the review on purpose)" made the bar as wide as its own title and it overflowed
the day it belonged to and everything after it. The ellipsis on `.chip-title` never had a chance,
because nothing above it was ever narrower than the text. `min-width: 0` and `overflow: hidden` on
the chip, the title and the "n more" button.

**And the grids were declared with a bare `1fr`.** `1fr` is `minmax(auto, 1fr)`: a track that refuses
to shrink below the widest thing in it. It was not what bit here — both layers are width-constrained,
so the tracks stayed even and only the items overflowed — but it is the same bug waiting for a
container that is _not_ constrained, and the two layers of a week have to agree about where Thursday
is. Every seven-column grid is `minmax(0, 1fr)` now: the month's weekdays, both week layers, the
week view's heading, all-day band and body, and the agenda row.

### Why nothing caught it

Every fixture title was short. "Conference", "Standup", "Long haul" — none of them wider than a day
cell at 1400px, so 67 passing browser checks all drew inside their columns by luck. The check added
here uses a title nobody would shorten, and it fails against the old stylesheet on two of its six
assertions: a bar hanging outside the grid, and a title whose `scrollWidth` equals its `clientWidth`
because it never needed clipping.

The lesson is the same one this file keeps recording in different words: measure the thing that would
be wrong, and give it something to be wrong _with_. A fixture that is comfortable proves nothing.

### Also

Five `Filed by the check …` entries from an earlier verification run were sitting in `Work calendar`
and are in the screenshot that reported this. Removed. A check that writes into a calendar somebody
is looking at should make its own, which the other five suites do.

### How it was tested

6 checks: day cells equal with a long title on the grid, both layers agreeing on their column widths,
no bar outside the grid, the title clipped with an ellipsis, and the same two for the week view's
all-day band and headings. Confirmed failing before the fix and passing after. All six suites now
pass — 73 browser checks — with 49 unit tests, eslint, prettier and `vue-tsc` clean.

## Calendar — the event being written is drawn where it will be (2026-08-15)

Asked for: a drag in the month should already render as the bar it will become, and what is drawn
should stay drawn until the event is created or abandoned, in every view.

**The month drag draws the bar.** Tinting the cells under the pointer answers "which days", and the
question a drag asks is "what will this look like". So the draft is now packed into
`layOutWeek` alongside the entries — the same lane assignment, the same column span, the same flat
ends where it crosses a week boundary — and it takes a lane of its own instead of being drawn over
whatever is already running through Wednesday. `.month-cell.is-selected` and
`.grid-allday-cell.is-selected` are gone; so is `.grid-ghost`, replaced by `.grid-block.is-pending`,
which is the block itself with a dashed ring rather than a different shape.

**It survives the release.** `Draft` gained a title and `Pending` (fields + title) is what the grids
draw. `QuickCreate` emits `change` on every edit, so moving the day, turning off the clock or typing
a name moves and renames the bar behind the popup — the preview is the answer to "what am I about to
create", and one that showed only where the drag stopped would go stale on the first edit. Escape or
a press outside takes it away with the popup.

**Saving does not blink.** `create()` holds the same pending event on the grid until the reload that
brings the real one back, because a bar that vanishes for the length of a round trip reads as "it did
not work".

Each grid still answers its own drag locally (`preview` = the live drag, else `props.pending`) rather
than telling the view about every `pointermove`; both produce exactly the fields they hand upwards on
release, so what is drawn cannot drift from what is made.

### Not done

Dragging an existing event to move or resize it — still the obvious next gesture, still not this.
A draft that lands in a week with more bars than lanes is pulled back to the last visible row rather
than being given room, so it can cover an "n more" for as long as it is open.

### How it was tested

`verify-preview.mjs`, 20 checks: the bar drawn mid-drag with nothing tinted underneath, covering the
days dragged over, the height of a saved bar, in a lane of its own with a saved all-day event already
lying across those days; then still there once the popup opens, renamed by typing, moved by the date
field, gone on Escape, and replaced by the real bar on save. Same again for the week's columns and
all-day band (one chip per covered day, as the band draws saved ones) and for the day view. All seven
suites pass — 93 browser checks — with 49 unit tests, eslint, prettier and `vue-tsc` clean.

`npm run test:e2e` is still skipped: it attaches to the running dev stack and deletes the shared
`Tests` fixtures.

### A test-harness bug worth recording

Every one of these scripts had been leaving its fixture calendar in the developer's sidebar. The
cleanup `DELETE` sent `content-type: application/json` with no body, Fastify answered 400, and the
`.catch(() => {})` around it swallowed that. Twelve stray calendars had accumulated; they are
removed, and the header is now only sent when there is a body.

## Sidebar — the strips between the rows belong to the rows (2026-08-15)

Reported: dragging something in the sidebar, in a nested level where it cannot be placed, outlines the
whole indented box at certain points instead of showing where it would be inserted — "weird and
flickery".

**What was actually under the pointer.** A row does not fill the strip it is drawn in: there is a 2px
gap above and below it, the 7px gutter its level is indented by, and another 21px for every level
above that. None of it is the row, so a pointer crossing between two rows, or drifting a few pixels
left of a nested one, left the rows entirely — and the only thing a _level_ can offer is "inside this
container", drawn as a ring around the whole box. Measured with `elementFromPoint`, a slow drag down
the far-left column of the tree hit a box outline at **165 of 165 sample points**, and one straight
down the middle of the rows flashed one for two pixels between every pair.

**The fix is a hit area, not a rule change.** While something is being carried, each row grows a
transparent pseudo-element: a pixel above and below, and leftwards across every gutter to the edge of
the tree (`-(6 + 21 × depth)`, the tree's `px-1.5` and each level's `ml-3.5` + rule + `pl-1.5`). Every
point level with a row is now that row's, and answers the way its own edge does — the insertion line
between two things, which is where a person aims. Nothing moves and nothing is drawn, and the reach
does not exist unless a drag is in flight, so clicking and right-clicking in the indentation still mean
what they meant.

What the indented box still answers for itself is the "Empty" line of an open level with nothing in
it — the only way into a deep, empty folder, and now the only thing it rings.

### Not done

The run below the last row still rings the _whole_ tree, which is honest — it is the top level's own
space — but it is a large outline for a small intention. Left alone; it was not what was reported.

### How it was tested

`verify-tree-drag.mjs`, 12 checks driven through `elementFromPoint` so that hit testing is what is
being measured: each strip in turn (the gap between two rows, the gutter, the indentation one level
out, the far edge of the tree), then two 165-point crawls down the tree asserting no box outline and
no point offering nothing, then a real drop in the gutter landing where the line was drawn. Seven of
the twelve fail against the previous build. The two e2e drag tests were rewritten to the new
behaviour and a third added for the empty level; `e2e/containers.spec.ts` and `e2e/shell.spec.ts` pass
(17 tests) along with 1021 unit tests, eslint, prettier and `vue-tsc`.

One pre-existing failure on the way through, not from this change: `shell.spec.ts`'s plugin-editor
test could not mount the document editor until `npm run plugins:sync` was run against the rebuilt
bundle. There is uncommitted work in `packages/editor-document/` that is not part of this commit.

## 2026-08-15 — a block embed is a thing you can select

Five complaints about embeds in the document editor, all of them the same complaint underneath: a
card in the middle of a page was a line of markdown wearing a picture, and the editor kept treating
it as the line.

- **The caret cannot land on an embed's line any more.** A `transactionFilter` turns any empty cursor
  on one into a selection of the whole line — so an arrow key onto a card, a click in the margin
  beside it, a drag that ends on it, and a remote edit that maps a collaborator's cursor onto it all
  produce the same visible state. There is no caret to the left or the right of a card, because there
  was never anything there to type. The state is _derived_ from the selection rather than kept in a
  field, which is what makes undo, the CRDT and a collaborator's cursor work on it for free.
- **Selected looks selected**: a `--brand` ring on the card and a tenth of the same colour behind it,
  drawn on the card so it traces a table's own edge (which asks for no card at all). While exactly one
  embed is selected, `drawSelection`'s rectangle and caret are hidden — the ring says it better.
- **The same ring is the range-selection rendering.** A sweep from a paragraph above to one below
  marks every card it fully covers, instead of painting a slab of accent colour over someone else's
  plugin.
- **Backspace below a card selects it; the next Backspace removes it** — and removing takes the line,
  not just the text, so the paragraphs around it close up. Delete does the mirror image from above.
- **A ⋯ menu in the card's corner** does the same for the mouse (one item: Remove). It is on the
  wrapper rather than in the container's own DOM, absolutely positioned so it adds no height to a line
  CodeMirror has measured, and it is not built at all in a read-only editor.
- **↓ no longer walks into a table; Enter does.** Entering on the arrow key was right for the one
  container type that has an inside and wrong for every other — a PDF, an image, a calendar has
  nowhere for a caret to be, so ↓ either landed you in someone else's text field or skipped the card
  with no way to tell which. Now the arrow key selects, and Enter enters whatever declares an entry
  (`@note/plugin-api`'s `data-note-embed-entry`). Enter is consumed either way: falling through would
  replace the selection — the whole embed — with a line break.

### Two bugs found on the way

- **Every item on the editor's right-click menu was dead.** The dismiss listener is on `document` and
  the menu lives in the plugin's shadow root, so a mousedown on one of its own buttons arrived with
  `target` retargeted to the shadow host, the menu closed itself in the capture phase, and the button
  was detached before its click could fire. Cut, copy and paste opened, closed and did nothing.
  `event.composedPath().includes(menu)` is the fix, and it is now written once: `menu.ts` draws both
  menus, since two of them must never be open at once.
- **The format bar came up over a selected embed.** Every button on it would have wrapped
  `!embed[…]` in markers that stop it being an embed.

### How it was tested

`verify-embeds.mjs` against the running instance: a scratch document holding an embedded table and an
embedded document, 17 checks — both cards unselected and their ⋯ hidden; select-all marking both as a
_range_ rather than a node selection; a click beside a card selecting it with the caret and selection
layers gone; Enter landing in `textarea.note-table-field`; ↑ off, ↓ back on, ↓ past; Backspace
selecting then removing; the ⋯ menu offering one item and that item removing the card; and the
document's markdown afterwards. All 17 pass, plus 15 new unit tests (`embed-select.test.ts`, 1021
total), lint, format and typecheck.

**A note for the next browser test**: the restored layout keeps other documents' tabs mounted, so a
bare `.cm-note-embed-block` query finds _their_ cards at plausible coordinates. Scope every deep query
by container id — the first run of this script measured a different document's editor and failed
twelve checks that were all fine.

`npm run test:e2e` skipped as usual: it attaches to the running dev stack and deletes its fixtures.

## 2026-08-15 — an embedded table stopped making the document wider than its pane

Reported as "tables do not size down correctly", and the table was innocent. Measured through the
whole chain at a 1000px window, from `body` down to the `<table>`: the pane was 687px, `.cm-editor`
818, and the grid 770 of those — drawn straight over the pane beside it, off the edge of the window,
with no scrollbar anywhere.

Two things had to be true and neither was:

- **`.cm-note-host` is a flex row, so `.cm-editor` is a flex item on the main axis**, where
  `min-width: auto` resolves to min-content — the widest thing inside that cannot be made narrower.
  Prose can always be made narrower; a table cannot. `min-width: 0` is the fix, and it is what stops
  _any_ wide embed pushing the editor past the pane.
- **A card must not be sized by what is in it.** `contain: inline-size` on the block embed's card says
  exactly that: its inline size comes from its parent, and the container inside stops contributing to
  the width of everything above it. Without it the table's `width: max-content` propagated up through
  the shadow host to `.cm-content` — a flex item that cannot shrink below its contents — so the
  document had to be as wide as the table.

Now the table shrinks to the card and wraps; below its min-content it scrolls inside its own
`.note-table-scroll`, which is what that scroller was written for and never got the chance to do. At a
680px window the card is 319 and the grid scrolls at 360. Verified at both widths, and the 17 embed
checks and the PDF-embed/export check still pass.

### The stale plugin registration that made this session confusing

Half an hour of "my change is not in the browser" was the document plugin **404ing**: the manifest in
the database pointed at `index-D-jU880U.js` while the dist held `index-D6Zwhepv.js`. Another session
ran a build in the same working tree, which rewrote the dists of every plugin that bundles
`@note/editor-document` (document, mail, rocketchat) and did not re-register them. `npm run plugins:sync`
fixes it, and a browser tab opened before that keeps running the _old_ bundle without any sign that it
is doing so — which is exactly what "↓ still skips the embed" turned out to be.

## Containment — the client stopped answering a question it could not answer (2026-08-15)

Reported: "for some reason I was able to drag a publication into another, that does not make any
sense". It does not: a literature source declares `contains: ["file"]`, and the server refuses the
move with `A Literature source cannot be put inside a Literature source`.

**Where the yes came from.** Both halves of the containment rule read the client's copy of the
container-type registry, and both treat an unknown type as permitted — which is right for a container
whose plugin is gone, and catastrophic when the registry itself is empty, because then _every_
question is unknown on both ends and the answer to all of them is yes. The registry is one fetch. It
is empty for a moment on every cold start, and it was empty for the whole session if that fetch ever
failed: `load()` logged a warning, and both refresh paths — `pluginChanged` and reconnect — were gated
on having loaded once, so the one case that needed a retry was the one case that never got one.

Measured with the fetch aborted: the middle of another publication's row offered the ring for "inside
it", the drop went to the server, and the answer was a toast. With the registry loaded the same point
offers the line beside it, which is correct and always was.

**Two changes.** `canContain` returns false while the registry has not landed — the client does not
know the rules and stops pretending to; an unknown type in a _loaded_ registry keeps its permissive
meaning, so an uninstalled plugin still does not strand what it made. And `load()` retries on failure,
1s doubling to a minute, with the two refreshes ungated so that the first socket to open is also a
chance to recover.

`packages/plugins/literature/manifest.ts` said `creatableIn: ["directory", "literature"]` while
declaring `contains: ["file"]` — "the PDF, the supplementary material. Nothing else". Both halves must
agree, so nothing was ever permitted by it, but a manifest that contradicts itself is how a reader
concludes a paper inside a paper was meant. It now says `["directory"]`. Rebuilt and `plugins:sync`ed
locally; a deployed instance needs the same, since the stored manifest is what the registry answers
from.

### How it was tested

`packages/client/test/container-types.test.ts`, 5 unit tests: nothing is placeable before the registry
lands, both halves once it has, an unknown type in a loaded registry still movable, a failed first
load retried on its timer, and again when the socket first opens. One e2e test, which drives the
sidebar with `/api/container-types` aborted and asserts no ring, no line and nothing moved — it fails
against the previous build. The whole suite: 1026 unit tests, 50 of 52 e2e, eslint, prettier and
`vue-tsc` clean.

The two e2e failures are `agent.spec.ts`'s "answers a question" and "references a container dropped
into a prompt", both waiting on an answer from the model; they fail identically with this change
reverted, so they are the LLM gateway rather than this.

## The e2e suite stopped needing a language model (2026-08-15)

Asked for: the end-to-end tests must not depend on an agent being available.

`agent.spec.ts` was written against the mock provider and says so — it asserts that the model always
searches once before answering, which is the mock's behaviour and nobody else's. What it never did was
_check_. `playwright.config.ts` reuses a stack that is already running, a development stack is normally
pointed at a real model, and the result was two tests failing because a GPU somewhere was busy.

**Two halves.** The API server the suite starts now gets `LLM_PROVIDER=mock` in its `env`, beside the
rate limits that are there for the same kind of reason. And because a reused server keeps whatever it
was started with, the spec asks `GET /api/agent/models` in `beforeAll` and skips itself when the answer
is not `mock` — including when the request fails, since a gateway that cannot answer _is_ the answer.
The skip names the provider it found and how to get the other one.

### And a real bug behind one of the failures

With the mock provider the suite was still one test down: a container dropped into the agent's
composer was filed **twice**. `chatDrop()`'s CodeMirror handler called `preventDefault` and returned
`true`, which tells CodeMirror the event is dealt with and says nothing to the DOM — so the
whole-page drop target underneath it (`useChatDropTarget`, which stops its own events for exactly this
reason) inserted a second reference. Two badges look almost like one, and then the next click lands on
the second one and opens the container instead of putting the caret after it, which is why the test
failed on a prompt that was never sent rather than on the badge count. The handler now stops the
event, and the test asserts `toHaveCount(1)`.

### How it was tested

A second stack on 8085/4243 with `LLM_PROVIDER=mock` (the shape in `note-second-stack-with-mock-llm`),
against which all six agent tests pass — the sixth only after the fix above. Against the development
stack on litellm the same six skip with their reason, and the rest of the suite is unaffected: 18
passed, 6 skipped across `agent`, `shell` and `containers`. 1025 unit tests, eslint, prettier and
`vue-tsc` clean.

Two flakes seen while running the whole suite against the second stack, both artefacts of that setup
rather than of the tests: the PDF export needs the render service, whose `PUBLIC_ORIGIN` points at the
_first_ stack's client, and the service-worker asset test wants the plugin origin the first stack owns.

## 2026-08-15 — the selected embed had to become state of its own

The reported walk — open "Weekly review", click the **Next week** heading, hold ↓ — skipped the Notes
card every time, on a build where every check in `verify-embeds.mjs` passed. Two separate causes, and
the second one invalidates how the feature was built this morning.

**The plugin registration was stale.** The document plugin was 404ing: the manifest in the database
pointed at `index-D-jU880U.js` while the dist held `index-D6Zwhepv.js`, because another session's build
re-hashed every plugin that bundles `@note/editor-document` (document, mail, rocketchat) without
re-registering them. A tab opened before that goes on running the _previous_ bundle with nothing in the
console to say so, which reads as "my change did not take". `npm run plugins:sync`, then reload.

**No editor selection can stay on a block widget's line.** With the correct bundle the card was still
skipped, and instrumenting the handler showed the selection being made and then destroyed ~40ms later:

```
[tr] {was: 1493-1493, now: 1494-1550, userEvent: undefined}   ← ours
[tr] {was: 1494-1550, now: 1551-1551, userEvent: select}      ← the browser's, via the DOM observer
```

The line is replaced by an atomic block widget, so **none of its positions exist in the DOM**.
CodeMirror syncs the DOM selection to the state; the nearest inline positions are in the lines either
side; Chromium collapses that to a caret after the card; `DOMObserver` reads it back and CodeMirror
adopts it. A caret on the line goes the same way. Re-asserting either is a livelock — write, collapse,
read back, write.

It only ever worked by accident. In `!embed[…]\n\ntext` the read-back landed _on_ the widget's line and
the transaction filter that turned a caret there into a range silently repaired it; in
`!embed[…]\ntext` — the shape of the sample document, and of anything the agent writes — it landed past
the card and the embed was skipped. Every scratch document used to verify this feature had the first
shape.

So the selection is now a `StateField` holding the card's line start, mapped through every change,
dropped when its line stops being an embed or when any selection arrives that this file did not make
itself. The caret is **parked on the line below the card** — a position the DOM can hold, so nothing
is written, normalised or read back — and hidden by the same class that hides the selection layer.
Typing over a selected card replaces it (an `inputHandler`), because the caret is parked somewhere the
keystroke should not land.

### How it was tested

`verify-embeds.mjs`, now 19 checks and a scratch document whose second card is followed **straight by
text**, which is the shape that broke: three cards, select-all marking all three as a range, a click
beside one selecting it with both layers gone, Enter into a table cell, ↑ off / ↓ on / ↓ past,
Backspace selecting then removing, the ⋯ menu removing another, and typing replacing the last. Plus
`probe-weekly.mjs`, which drives the reported walk on the real "Weekly review" and now shows the card
selected at ↓×7 and left behind at ↓×8. 15 unit tests over a real `EditorView` in jsdom (1026 total),
lint, format and typecheck clean.

## 2026-08-15 — records, drafts, and an export that had never worked

Four things the user asked for in one session, and one bug found underneath them.

### An event's notes and a source's comment are documents now (ADR 0024)

Both were a `<textarea>` over a string in `container.config`, which is what ADR 0021 decided and is
still right for a start time and a citation key. It is wrong for the one field of each type that is
prose: a textarea holds characters and nothing else, so an agenda could not be a list and — the point
— the meeting's notes could not **embed** the paper being discussed.

They are ordinary `document` containers filed under the record, with a pointer in `config`
(`notesId`, `commentId`). One shared `ProseField` (`@note/editor-document/prose`) mounts them with
`ui.embed(id, element, { mode: "full" })`, so what appears is the document plugin itself — slash
commands, drag-and-drop, collaborative cursors, all of it, with no code in either plugin that knows
what an embed is. The page is made by the first click and taken away again when the view closes if
nothing was typed and nothing was filed under it, which is what puts a row in the tree exactly when
there is something to read. `config.notes` written before this — or by the invitation reader, or by
the agent's `edit` schema — is carried into the page on the next open and cleared.

`document.creatableIn` became `["*"]`, the answer the `file` type already gives. It widens nothing on
its own: placement needs both ends to agree, so a type holds a document only by naming `document` in
its own `contains`.

The literature view's BibTeX came with it. It is a rendering of the fields above it and is copied far
more often than it is typed into, so it is the same fenced block the rest of the product draws — with
a **copy button that rendered markdown had been missing everywhere**, now in `render/CodeBlock.vue`
and therefore in embeds, agent answers and exports as well. Hand-editing is behind an Edit button.
The abstract's scrollbar is the product's 10px overlay rather than the platform's default.

### A draft is a container (ADR 0025)

Mail and chat both kept the half-written message in `ctx.view.ref` — memory, scoped to one pane. It
survived a pane being split and nothing else, and because a draft was not a container it could hold no
embed, appear in no tree, and be written by nobody but the person at the keyboard. The last of those
was §8's unimplemented half: the agent may _draft_ mail and chat messages, and had no way to.

Now `mail-draft` and `rocketchat-draft`, both `document@1`, both `offered` so the agent can create
one. Pressing Reply makes the draft — **promoting a lone mail into a thread first**, because that is
what a reply is, with the same `threadKey` the mirror uses so a reply from the far end finds the same
conversation. The chat composer is an inert box until it is clicked, so a room that was only read
gains nothing, and an empty draft does not outlive the room.

`embedCommands` and `containerDrop` moved out of the document plugin into `@note/editor-document`
(`editor/containers.ts`) the moment there were three callers, and the export-on-send half — render the
container, attach the picture, replace the embed with a link — is `editor/outbound.ts`, shared by both
integrations. Mail stores each picture as a `file` under the draft and sends ids, because its service
reads the bytes server-side; chat uploads against the room. RocketChat's own `toRocketChat` is gone;
what is left in `rocketchat/outbound.ts` is the part that is genuinely about RocketChat's dialect.

**§7.6 and §7.7 changed.** A container dropped into a message used to become a _reference_, never an
embed (ADR 0012), on the grounds that a sent message is a record and an embed would silently change
after it was sent. That reasoning is right and the export is the answer to it: the picture is the
record, the link is where the work continues. Shift still gives a reference.

### Exporting a table had never worked

Found while verifying the above, and it is the reason the first send attempt hung: the render service
waits for `data-export-ready` on the plugin's own root (`ExportView.whenProjectionReady`) and
**`TableExport.vue`, `EventExport.vue` and `LiteratureExport.vue` never set it**. Every export of a
table, an event or a source spent the readiness timeout and failed with "the container's exportable
view never reported itself ready". Nobody had noticed because the only caller was a chat message with
an embed in it, and until drafts became containers there was no way to put one there.

All three now raise it after their content has been read _and_ painted (`nextTick`, so the screenshot
cannot catch the frame before the rows). Measured afterwards: table, literature and event all export
in 2s where they previously failed at 23.

### How it was tested

`verify-records.mjs` (23 checks): the migration of an old inline note, the button that makes the page,
the tree row appearing with it, the caret landing in the new page, the BibTeX block and its copy
button — including reading the clipboard back — and the abstract's scrollbar measured at 10px with a
transparent track. `verify-drafts.mjs`: the mail promotion, the draft's headers and badge, an embedded
table rendering as a card _inside the composer_, typing reaching the draft's own CRDT, Send, and the
same for a chat room, against GreenMail and the dev RocketChat on 127.0.0.1. 1028 unit tests including
a new suite for `exportEmbeds`; lint, format and typecheck clean.

## The tab strip reads a vertical wheel sideways

A row of tabs has nothing above or below it, so the one gesture most mice can make was the one it
ignored: tabs that had run off the edge of a pane were reachable only by dragging the thin bar under
the strip, or by knowing that the browser turns the wheel sideways when shift is held. `lib/wheel.ts`
is the whole of it, and the two things it deliberately does _not_ do are the interesting half — a
gesture that already has a horizontal component is left alone, because a trackpad swipe is already
scrolling the viewport and acting on it here would move the strip twice; and a strip with nothing
left to give does not cancel the event, so a row that fits, or an end that has been reached, hands
the wheel to whatever is behind it rather than swallowing it.

The listener is on the whole strip rather than on the scroller, so the run past the last tab and the
`+` outside it scroll the tabs too, and it finds `ScrollArea`'s viewport by its `data-slot` rather
than holding a ref — that component is CLI-owned and not ours to add one to.

Tested in a browser before the assertions were written (`probe-tab-wheel.mjs`, ten tabs in a 900px
window): a notch of 200 moves the strip by exactly 200, an overshoot stops at `scrollWidth -
clientWidth` and no further, the `+` scrolls the tabs beside it, and a wheel over the pane body
leaves the strip alone. `shell.spec.ts` pins the user-visible half — the last tab is out of the
window, a wheel brings it in and takes the first one out, and a wheel back returns to the start —
and `client/test/wheel.test.ts` covers the arithmetic, including a delta reported in lines (Firefox)
or screens.

## The mail reader after the drafts landed (2026-08-15, later)

Six things the user reported the moment drafts became containers, all of them about where things sit
rather than about what they do.

**Reply, reply all and forward are the end of the conversation now, not the floor of the pane.** They
were pinned below the scroller, which put three buttons on the bottom edge of the window with a screen
of nothing above them, and left them there offering to start a reply that was already open below. They
are the last block of the scroller and they disappear while a draft is open (`MailThread.vue`,
`MailMessage.vue`). The **composer** takes the floor instead — `.mail-drafts`, `flex: none`, capped at
70% of the pane so two of them cannot fill it — because that is where the eye goes to write, and a
short thread used to leave the box floating halfway up an empty pane.

**The box is a mail's height.** `note-composer` grows to its content from one line, which is right for
chat and says "type a sentence" to somebody about to write five paragraphs; the mail composer starts at
about six lines and scrolls at half the pane.

**The "Draft — not sent yet" banner is gone.** A box with a To field and a Send button under it does not
need a label saying what it is. The folder row and the tree still mark it, which is where a draft and a
sent mail otherwise look alike.

**Answering a lone mail takes the tab with it.** Promotion moves the message into a new thread, so the
reader has to be moved too, and `ui.open(id)` opened a _second_ tab with the same subject beside the
first. `ui.open(id, { replace: true })` puts it in the place of the view that asked; the plumbing is
`OpenTabOptions.replace` (layout-tree) and a per-instance `ui` in `state/plugins.ts` that knows its own
`tab:<id>` view key. The caret lands in the new draft as well: `MailThread` passes `autofocus` for a
draft younger than twenty seconds, which is the one signal that survives a container move, a navigation
and a remount.

**`/table` works in a reply and in a chat message.** `tableCommand` moved into `@note/editor-document`
beside `containerCommands`, and all three take an optional `containerId` — the container the _text_
belongs to, which for a draft drawn inside a thread is the draft and not `ctx.containerId`. So the
table is a child of the unsent mail and goes out as a picture with it. `table.creatableIn` gained the
two draft types; both draft types now `contain` a table.

**The grips were being clipped, everywhere the editor was narrow.** The block handle stands 1.25rem to
the left of its line, which works only when the pane is wider than the 56rem measure and the centring
leaves a margin. In a split pane, and in a record's prose field (ADR 0024), the content filled the
scroller and the grip landed at a negative offset that the scroller clipped — so the drag was
implemented and the only thing that starts it was invisible. `max-width: min(var(--note-measure), 100%

- 3rem)`reserves the gutter where there is no room for it and changes nothing where there is.
Composers get the same margin explicitly and now carry the grips at all:`blockSource`moved into the
editor package with a`sections: false` option, because an unsent mail's headings are not containers
  anybody wants to drag into their sidebar, but a table you cannot move above the paragraph you wrote
  after it is a table you delete and make again.

### `vite build --watch` republishes a stale manifest for as long as it runs

The bug behind two "this was working an hour ago" moments. A plugin's `vite.config.ts` imports
`./manifest` and hands the object to `notePlugin()`, which writes it into `dist/plugin.json` on every
rebuild — and Vite reads its config **once, at startup**. So a watcher started before a manifest was
edited goes on emitting the old one, and does it on every rebuild, including rebuilds triggered by an
unrelated change to `editor-document`. A manifest edited, built by hand and synced correctly is
silently reverted minutes later; `plugins:sync` then publishes the stale pair, the bundle implements a
container type the manifest no longer declares, and the shell refuses to load the plugin with an error
naming a type whose declaration is right there in the file. That is how the calendar plugin, and then
RocketChat, stopped loading in the running instance today.

`scripts/plugin-dev.mjs` is the fix: it runs the watcher and restarts it when `manifest.ts` or
`vite.config.ts` changes. Every plugin's `dev` script points at it. **A running dev stack has to be
restarted for this to take effect** — the children were spawned with the old command.

### The dev mailbox was rebuilt

GreenMail is in-memory and its INBOX was empty (a previous run's purge), so the mirror reconciled the
local mail away on the next pass and the fixtures went with it. `node scripts/seed-mail.mjs` put them
back; the folder container is a new one, so any hard-coded id in a scratch script is stale. Restarting
GreenMail was worth doing anyway: one of its IMAP handler threads had been spinning at 100% of a core
for hours with no client connected — 36 minutes of CPU in an 8-hour session, and the only symptom is a
warm laptop.

### How it was tested

`verify-mailui.mjs` (11 checks) drives the reported walk in a real browser: where the buttons are
relative to the message and the pane, that they scroll with the conversation, that answering a lone
mail makes a thread _in the same tab_, that the caret is in the composer without a second click, that
the buttons are gone while a draft is open, the composer's height and its position on the floor, `/table`
in the slash menu, the table landing inside the draft, and a grip on the block it made.
`verify-prose-grip.mjs` does the same for a literature source's comment: a heading written there has a
grip, inside the box rather than clipped off its edge, drawn when the pointer is on the line. Every
container either script makes is deleted afterwards.

### "Cannot create inside a deleted container"

Reported straight after the above, on Reply. The cause was the rebuilt mailbox — the mirror had
deleted the old folder and its messages hours earlier — but the _reason it was still on screen_ is a
shell bug worth the four lines it took to fix, because a mirror deletes containers on its own schedule
and any reader can be holding one.

Three holes, all closed:

- **`cache()` kept soft-deleted rows.** Deletion is soft and such a row stays readable on purpose
  (restore, and exports that outlive what they exported), so every refetch — a change frame, a
  reconnect — put it straight back. It is dropped now, the same way the delete frame drops it.
- **A reconnect only reloaded open tree _levels_.** A container reached by its own link, or one whose
  parent is collapsed, has no listing standing behind it, so nothing ever asked about it again — which
  is exactly the tab that had a mail open. The reconnect now also refreshes those, bounded by what is
  actually open.
- **`/c/:id` went straight into the layout**, bypassing `openContainer` and therefore every question
  about whether the container can be opened at all. It goes through the one door now, which also means
  a deep link to a _link_ follows it and a deep link to a directory reveals it.

And `MailActions` says something about the mail — "This mail is no longer in the mailbox. Reload to
see what is there now." — instead of passing the platform's conflict through.

`verify-gone.mjs` covers all three in a browser, including the state that produced the report: the tab
is made **deaf** with `page.routeWebSocket` while the container is deleted, then its socket is cut, so
the client reconnects having missed the frame. Checked both ways — the ghost survives without the
reconnect refresh and does not with it.

### The folder's reading pane is a pane

Two more from the same report. Answering a mail in the split — the list on the left, the conversation
on the right — opened a **tab**, and the composer floated wherever the conversation happened to end
instead of standing on the pane's floor.

Both come from the reading pane mounting its conversation with `ui.embed(…, { mode: "embed" })`, which
means "a mail inside somebody's document": flat, as tall as it is, the host scrolls. That is right for
a document and wrong for a split, and the two halves of one plugin cannot talk across the boundary the
shell draws between them — the shell puts a mount point and a host of its own in between, each with a
shadow root, so `:host(.mail-reader-body)` reaches nothing and neither does `closest`.

The layout is parameterised instead. The embed defaults stay what they were, expressed as
`var(--mail-embed-height, auto)` and three like it; `.mail-reader-body` sets those four properties, and
a custom property is the one thing that crosses a shadow boundary. The conversation therefore fills the
reader, scrolls itself, and puts the composer on the floor with a line above it — the same shape as a
tab, because it is the same component.

For the navigation, `MailActions` walks up from `ctx.root.host`, stepping over each shadow boundary, to
see whether it is inside `.mail-reader-body`; if it is, it does not call `ui.open` at all, and
`MailList.follow()` moves the selection to the thread the mail has just been promoted into. So the
reply appears where the reader already is. A mail embedded in a _document_ has no reader to follow it,
so answering one there still opens the conversation in a tab.

`verify-reader.mjs`: reading a lone mail in the split, answering it, and then — with the tab count
measured before and after — that no tab was opened, that the draft is in the pane, that the composer
sits on the reader's floor, and that the conversation above it scrolls.

### Discarding the reply un-makes the conversation

The last of the reports: answering a lone mail turns it into a thread, so throwing that reply away
should turn it back. `demote` in `draft.ts` is the inverse of `promote` — the mail goes back into the
folder and the thread is deleted — and it is deliberately narrow, because the shape it looks for is
exactly the one `promote` leaves and nothing else has it: **one message, nothing else**. Two messages
is a conversation somebody really had; a second draft is a forward still being written; a thread the
mirror built always has at least two messages in it. Sending does _not_ collapse anything, because a
mail that was answered is a conversation and the reply comes back into it.

The view the draft was in is then looking at a container that has gone, so `discarded` carries the
mail's id: a tab becomes the mail (`ui.open(…, { replace: true })`), and the folder's split moves its
own selection instead — `MailList.follow()` finds the mail by the `threadKey` the deleted thread
carried. `inReadingPane` moved to `host.ts`, since three components now need to know which of the two
they are.

A draft deleted from the _tree_ rather than through Discard still leaves the one-message thread
behind. Collapsing those in the mirror was considered and rejected: the UI creates the thread and the
draft in two steps, and a pass landing between them would delete the thread the draft is about to go
into.

`verify-unthread.mjs` drives both halves — in a tab and in the split — and checks the mail is back in
its folder, the thread is deleted, no tab was gained or lost, and the reader is looking at the mail
again.

**A probe deleted the dev INBOX three times before that landed.** Its cleanup deleted "the container
the mail ended up in", which is the _folder_ when the promotion it was testing failed. The mirror
rebuilt the folder within the minute, with new ids for every message — which is also the answer to
"why did the ids change again": nothing in the product, a scratch script with a bad assumption.

## The sidebar wears a document's chevron on its icon

A row that a click **opens** and a chevron **expands** — a document with sections, a mail account with
folders — used to spend a whole 20px column on that chevron, which indented it past every leaf beside
it and put the loudest mark on the row at the one control the row is not mainly about. Closed, the
chevron is now a badge in the bottom-right corner of the row's own glyph, with a disc bitten out of
the glyph behind it so that two drawings never share one 16px square. Rows that are a _place_ — a
directory, anything `structural` — are unchanged: a click anywhere on one already toggles it, so its
chevron is that gesture written down and keeps the column.

**The whole glyph is the button.** The badge is drawn at two-thirds, and a 10px target in a 32px row
is a target that gets missed, so the button keeps its full square and lays it over the icon rather
than over the badge. That is also the clearer rule: the icon expands, the title opens, which is the
split the row was already making.

Opening it is one movement rather than a swap. The same element travels — the arrow slides out of the
corner, unrotates into the chevron an open row has always worn, grows back to full size, and the bite
closes behind it while glyph and title slide across to make room. Without that, the badge and the
column arrow read as two controls that happen to look alike.

The bite is a `radial-gradient` mask whose radius is a **registered** custom property (`@property
--note-bite` in `index.css`), and that registration is the whole reason it can animate: gradients do
not interpolate, registered `<length>`s do. At `0px` the gradient is degenerate and renders as its
last stop, an untouched icon, which is what an open row wants and what every row that never badges
gets for nothing. Its geometry lives beside the mask so it stays in step with the badge's own
placement in `ContainerRow.vue` — a 16px icon box, badge centred at 13,13, radius 6.

Measured in a browser before any assertion was written: closed, the badged row's glyph sits at exactly
the same x as the plain document below it, and the button's box is exactly the glyph's box; open, its
chevron sits at exactly the same x as a sibling directory's, 20px left of its own glyph. Sampled
mid-flight, the bite runs 6px → 0 and the arrow 0.68 → 1 over ~200ms rather than snapping. Both
alignments, the far-corner click, and "the title still opens it" are pinned by _expands a document
from its icon, and lines it up with its leaf siblings_ in `containers.spec.ts`.

## The shared component library, and the end of the hand-styled select (2026-08-15)

`@note/ui` exists (ADR 0026). The shell's `src/components/ui/**` and the `cn` helper moved into it,
and a plugin can now import a real component instead of re-deriving one from the tokens. The whole
package compiles to a single stylesheet that `ContainerHost` adopts into every plugin shadow root,
**by reference**, so eleven roots cost what one does — about 38 kB minified, 7 kB gzipped, once for
the page.

Three findings, all measured in a browser rather than argued:

**Tailwind 4 needs no help inside a shadow root.** It emits its theme layer to `:root, :host` and
preflight to `html, :host`, so a sheet compiled for the package applies inside the root as it stands.
mdeo-cloud scopes the equivalent output with `important: ".editor-model"`; that is only necessary
when the output shares a document, and here the boundary is already the scope. The token _values_
stay on the document's `:root` and cross by inheritance, which is what makes one compiled sheet
correct in both trees and in both themes.

**reka-ui portals to `body` by default**, which is outside the root and where the adopted sheet does
not reach — a select would have rendered as unstyled text in the corner of the page. `ContainerHost`
wraps every plugin view in a `ConfigProvider` whose `teleportTo` is the mount element, so a plugin
gets this without having to know it needs it.

**reka-ui joined `vue` and `loro-crdt` on `__noteRuntime`**, and for the Loro reason rather than the
size reason: it keeps open dismissable layers in a module-level `Set`, so two copies would each
believe theirs was on top and a select opened in a plugin would stop dismissing correctly above a
dialog opened by the shell.

The escape hatch is intact and deliberate. The shared sheet is adopted _before_ the plugin's own, so
a plugin always wins on order; plugins keep their own stylesheets and bundle whatever libraries they
like (Excalidraw's React tree is the proof); and a plugin that imports nothing from `@note/ui` is
unaffected by any of it.

### What is done and what is not

Literature's entry type is the first and so far **only** migration — it was a native `<select>` with a
border painted on. Everything else still has its hand-written CSS, which is correct for now: the
migration is worth doing for controls and menus (roughly 85 button rules and 55 input rules, and the
hand-rolled `.calendar-menu` and `.note-table-menu`, which are the ones wrong about focus and arrow
keys) and **not** worth doing for bespoke layout — calendar's grid, RocketChat's message list, mail's
thread layout are not utility-shaped and Tailwind would make them worse.

`Combobox` is the one component known to still read `document.activeElement` raw, so it is the first
candidate for the monkey-patch rung of the ADR's fallback ladder. Nothing uses it yet.

### Two traps worth writing down

`@note/ui` has **no `dist/`**. The shell imports `@note/ui/styles.css?inline` and its own Tailwind
compiles the package's entry. A `dist/` was built first and thrown away: it has to be built before
the client, so it is missing in a fresh clone and stale after an edit.

`page.screenshot()` does not wait for animations, and reka-ui's content fades and zooms in. A frame
caught mid-fade looks exactly like a popup with no background, which cost an hour of chasing a
`bg-popover` that was never broken — the computed background was opaque the whole time. Pass
`animations: "disabled"`, or settle first.

### How it was tested

A standalone harness reproduced `ContainerHost`'s mount path exactly — same base sheet, same
constructed sheets adopted by reference, same `.note-plugin-root` with the theme class mirrored — and
mounted the real `Select`, `DropdownMenu` and `Dialog` inside it: 17 assertions, including a select
nested in a dialog dismissing one layer at a time, and outside-clicks arriving from the light DOM
across the boundary. Then the real thing, in the real shell, screenshotted: the popup lands in the
shadow root, matches the product, and follows the theme.

`npm run check` minus nothing: typecheck, lint, format, 1034 unit tests, and the full e2e suite
(48 passed, 6 skipped) — the last of which is what covers the 106 rewritten imports in the shell.

## Every plugin's controls are `@note/ui` now (2026-08-16)

The follow-through on ADR 0026. Literature was the pilot; this is the rest — calendar, mail,
RocketChat, table, file, directory, MediaWiki and probe. **784 lines of CSS out, 334 in**, and most of
that difference is eight hand-written button skins that all said roughly the same thing slightly
differently.

`Checkbox` joined the package, added with the shadcn-vue CLI as §3 of CLAUDE.md requires. Two things
had to exist first, and both are worth knowing before adding the next component:

- **tsconfig `paths` mirroring the exports map.** The CLI resolves its configured aliases through
  TypeScript, not through Node, and fails with `resolvedPaths: Required` without them. Runtime does
  not need them — a package self-reference is resolved by both Node and Vite from `exports` alone.
- **A `./components/ui/*` export beside the short `./*` one.** The CLI writes into, and imports from,
  a directory; the repo uses the short subpath. Both now resolve to the same file, so CLI output never
  needs hand-editing.

### What was deliberately left alone

List rows and section toggles (RocketChat's rooms, directory's entries, literature's files), table
chrome (the grips, add-row and add-column), the PDF toolbar, and the table cell editor. These are
bespoke affordances rather than form controls and `Button` would be wrong for them — a row that fills
its container and a button that sits in a toolbar are not the same object wearing different paint.

The hand-rolled menus (`.calendar-menu`, `.note-table-menu`) keep their own positioning; only their
_items_ are `@note/ui`. Turning them into a real `DropdownMenu` changes focus handling, arrow keys and
dismissal, which is a behavioural change and wants its own pass. It is still worth doing: that is the
class of bug no screenshot shows.

### The trap this migration is built on, stated once

**shadcn's `Input` and `Textarea` set no text colour.** They inherit. So any plugin rule that paints a
_wrapper_ — `.literature-label`, `.event-label` — silently claims the value as well as the caption,
and the form goes grey. It was invisible for as long as the hand-written `.literature input` rule set
the colour back; the migration is what exposed it. The fix in both places is structural: the caption
gets a span of its own and carries the muted colour, the wrapper carries none.

`Button` is immune (it names a colour), `Checkbox` is immune (it draws with border and background),
which is why this only bites the two.

### Three regressions, all found by looking

Every one of them was a stylesheet rule that read as decoration and turned out to be load-bearing, and
none of them broke a test:

- the calendar's selected view stopped being marked at all — `.calendar-button.is-active` went with the
  skin. It is a `secondary` Button variant now, which is the state living in the component rather than
  in a class the stylesheet has to remember.
- mail's refresh arrow stopped turning: `[data-busy] svg` was inside the block that was removed.
- RocketChat's check-now button stopped sitting at the end of the head: `.chat-head .chat-icon-button`
  matched the regex that was removing `.chat-icon-button`.

The lesson is narrow and worth repeating: when a skin is deleted, read what else was in the rule. The
spinner, the alignment and the active state were all sitting in the same blocks as the padding.

A fourth was self-inflicted and caught in a screenshot: migrating `TimeField` but not `DateField` left
a date box shorter than the time box beside it. `.field` is shared by both, so it now carries layout
and tabular figures only — never a skin — and the date trigger is an outline `Button`.

### How it was tested

`npm run check` in full: typecheck, lint, format, 1034 unit tests, 48 e2e (6 skipped). Then each
migrated plugin opened in a browser and every `@note/ui` control on screen measured against the
`--muted-foreground` of its own shadow root, because the colour bug above is exactly the kind that
passes every assertion. A structural container (a mail account, a wiki) only _expands_ when its row is
clicked, so the first version of that check found no controls and passed without looking at anything;
it asserts a minimum count now.

## The controls, finished: cursors, composers, and `Field` (2026-08-16)

The tail of ADR 0026 — everything the first two passes left behind, all of it found by looking at the
product rather than by a failing test.

**Buttons had stopped answering the pointer.** Tailwind 4's preflight sets `cursor: default` on
`<button>` and shadcn deliberately ships no `cursor-pointer`, so every migrated control rendered with
an arrow. It was invisible before because each hand-written skin said `cursor: pointer` itself. The
answer is `@note/ui/base.css` — this project's own base layer on top of preflight, imported by the
shell's `index.css` **and** by the adopted sheet so both trees agree, selecting on `data-slot` because
that is the CLI's stable hook and survives `add --overwrite`. It is not in `components/ui/**`, which
is CLI output; a correction there would be undone by the next regeneration.

**The composers got the field's focus ring.** RocketChat's message box, mail's reply, the comment on a
source: each is a CodeMirror editor inside a box the plugin drew, so none of them can _be_ an `Input`.
`.note-focus-ring` is the part that matters on its own — border to `--ring`, shadcn's 3px ring at half
alpha — and deliberately not the fill, because those boxes own their background. `:focus-within`,
which crosses shadow boundaries; the prose field needs two crossed, because its editor is the document
plugin in a root of its own inside the host being ringed.

The agent's composer already had the ring but animated it with `transition-colors`, which does not
cover `box-shadow` — so its border faded and its ring snapped. `transition-[color,box-shadow]` now.

**`Field` replaced two hand-rolled form layouts.** `.literature-label`/`.literature-caption` and
`.event-label`/`.event-caption` were a `Field` and a `FieldLabel` written by hand, and carrying the
muted-wrapper bug with them. `FieldLabel` colours the caption and nothing else, so the shape that
caused it is gone rather than corrected in two places.

**And the plugins were still restyling the controls.** `.event input[type="text"]` was overriding the
Where field's padding and border; `.note-table-footer button` was giving the header-row Checkbox the
_grip's_ size and colour, because a shadcn Checkbox renders as a `<button>`; the file plugin's shared
button rule was doing the same to three migrated buttons. All unlayered, so all of them beat Tailwind's
utilities at any specificity. Removing the last one also unstyled the PDF toolbar, whose buttons are
still native on purpose — it names itself now instead of sharing.

`QuickCreate`'s "All day" was still a native checkbox. `EventView`'s had been migrated and this one had
not, and it is the one actually on screen when you make an event.

### Two traps, both paid for twice

**A `ref` on a component is the instance, not the element.** `DateField` and `TimeField` drive their
popup from the real node — `getBoundingClientRect`, `focus`, `select` — so migrating them to `@note/ui`
broke the picker with _"getBoundingClientRect is not a function"_. Nothing typechecked it: a template
ref's declared type is not checked against what the template puts in it, so `ref<HTMLButtonElement>()`
went on lying. `elementOf` reads `$el` when it has an instance.

**When a skin is deleted, read what else was in the rule.** Three regressions came from blocks that
looked decorative: the calendar's selected view stopped being marked, mail's refresh arrow stopped
turning, RocketChat's check-now button stopped sitting at the end of its header. The padding and the
load-bearing line live in the same block.

### The e2e failure that was not one

`plugins.spec.ts` _"serves plugin assets from the service worker on a second load"_ began failing
**deterministically** after many rebuild/sync cycles — and still failed with the working tree stashed,
at a commit that had been green an hour earlier. `scripts/serve-plugins.mjs` was serving the manifest
it read at startup. Restart it detached, `plugins:sync`, green again. Same root cause as the
manifest-staleness note above, wearing asset hashes instead of container types.

### How it was tested

`npm run check` in full: typecheck, lint, format, 1034 unit tests, 48 e2e (6 skipped). Plus, in a
browser: the ring measured going `none` → 3px in RocketChat and across the prose field's _two_ shadow
boundaries; `cursor: pointer` confirmed in the light DOM and inside a plugin root; the date picker
opened without throwing, from the new-event popup the report came from; and every control's colour
measured against the `--muted-foreground` of its own shadow root.

## The sidebar's top level cost 105 permission walks (2026-08-16)

`GET /api/containers/roots` took **123–132ms** to return **384 bytes** — one row, the caller's `Home`.
Every other endpoint measured 1–13ms. It was found by timing the API against the development database
(8,798 containers, 105 accounts), not by anybody noticing: at localhost latency it hides inside a page
load, and the reason to go looking was a report of slow pages that turned out to be the tunnel to the
development VM.

### What it was doing

`roots()` listed **every top-level container on the instance** and resolved permission on each one in
turn. Postgres's statement log for a single request: 104 executions of the recursive ACL walk, one per
candidate, sequential. The database was not the problem — mean statement duration 0.111ms, 45.6ms of
execution across the whole window against 132ms of wall clock. It was 104 await cycles, each paying a
parse and a plan for a walk that could not walk anywhere.

Two facts make the shape wrong rather than merely unbatched:

- **A top-level container is always somebody's private root.** `create` refuses a null parent and
  `move` refuses the top level, so the only writer is `ensureUserRoot` and the set is exactly one row
  per account. The listing was reading every account's row to answer a question about the caller.
- **A root has nothing above it.** `resolve`'s recursive `chain` for a container with a null parent is
  that container alone — the `union all` branch matches no rows. The comment above the loop already
  said "the walk is one step" and the loop still ran 104 of them.

So the cost tracked _how many accounts had ever existed_, and the output tracked how much was shared.
On this database that ratio was 104:0 — there were **no ACL grants at all**, and all 104 results were
discarded. Most of the candidates are e2e residue: `global-setup.ts` deletes the `Tests` directory,
not the accounts it invited, so every suite run had made this endpoint permanently slower.

### What replaced it

`AclService.resolveRoots` asks from the other end — what does this user hold? — as one query with two
index-driven arms: `container_owner_idx` for the root they own, `acl_grant_subject_idx` for the ones
granted to them. Neither reads a row belonging to anybody else. `roots()` then batches what is left:
one `inArray` for the shared rows and the existing `childCounts` for their chevrons, run together, and
skipped entirely in the common case of nothing shared.

```
                       before    after
statements per call     ~316        3
wall clock              123ms    5.3ms
response                384 B    384 B   (byte-identical)
```

Measured alternatives, for the record: the same 105 walks issued concurrently instead of sequentially
were 20.2ms, and prepared rather than unprepared were 40.3ms. Batching is worth more than either.

**`db.execute(sql\`…\`)`does not prepare.** Every one shows up in the log as`execute <unnamed>`, so
postgres re-parses and re-plans it — measured at 1.05ms per call against 0.38ms prepared, on a query
whose `EXPLAIN` reports 0.998ms of planning against 0.104ms of execution. It only mattered here because
it was multiplied by 105, but it is a floor under every raw-SQL path in the server.

### What sharing actually does, since nothing tested it

Verified against the running stack before the rewrite, and now pinned by three tests in
`containers.integration.test.ts` (there were none):

- sharing a container **nested** inside a root does not add a root — it is reachable directly and does
  not appear at the sidebar's top level;
- sharing a **private root itself** does, at the level granted, after the caller's own;
- a shared root gets its `hasChildren` flag like any other.

### Notes for next time

**The other findings from the same measurement pass are not done.** A cold boot pulls **5.64 MB of
plugin JavaScript, uncompressed**, of which **1.35 MB is byte-identical files fetched again under a
different plugin id** — `dist-CSvwjJbC.js` (264 kB) three times, for document, mail and rocketchat,
because only `vue`, `loro-crdt` and `reka-ui` are shared through `__noteRuntime` and
`@note/editor-document` is not. Mail and rocketchat have 120 of 120 chunk names in common. Nothing on
the server compresses: `@fastify/compress` is not installed and nothing in `infra/` fronts it, while
`gzip -6` takes all plugin JS from 20.5 MB to 6.7 MB. And three stores refetch on the _first_ socket
connect rather than only on a reconnect — `container-types.ts:174`, `notifications.ts:368`,
`plugins.ts:1152` — costing three round-trips and 42 kB on every boot, the last of them landing a full
second after everything else had settled.

**`search.integration.test.ts` is flaky, and it is not new.** It failed roughly one run in five at a
commit with no changes at all, always in the same file, on a different test each time. Do not attribute
it to whatever you have just written without running the baseline; that mistake was made here first.

### How it was tested

`npm run check` in full: typecheck, lint, format, **1037 unit tests**, 48 e2e (6 skipped). The three
new tests were mutation-checked — neutering the merge in `resolveRoots` fails exactly the two that
assert a shared root appears. Then against the live development stack: 123ms → 5.3ms, a byte-identical
response, and 3 statements in the postgres log where there had been ~316.

## 2026-08-16 — the quick-create popup belongs to the event, not to the pointer

Three things asked for by eye, all in the calendar plugin.

**The popup opens against what is being created.** It used to open at `anchorOf(event)` — wherever the
mouse came up — which for a drag downwards is directly on top of the block it is describing, and for a
drag upwards is somewhere with no relationship to it at all. The preview bar behind the popup is the
whole point of drawing one, so covering it is the one placement that cannot be allowed.
`interaction.ts` grew `drawnBox`, which measures the `.is-pending` marks the two grids draw (a run
across a week is several of them, so the answer is the rectangle around all of them), and
`placeBeside`, which puts the panel on the event's **short** axis: beside a two-hour block, underneath
an all-day run or the day view's single column, because "beside" a box wider than the panel itself
means out at the window's edge, over the shell's sidebar. Six tests in
`test/interaction.test.ts` pin the rule, including a sweep asserting the popup never covers the block
wherever in the window it was drawn. The pointer anchor is still there as the fallback for a draft
that is drawn nowhere.

**The popup reserves its own box** (`ctx.ui.reserve`, ADR 0016), so the agent's floating button climbs
over it instead of sitting on Save. Measured on the running stack: with the popup in the corner the
button's `bottom` goes 16px → 257px, and a Playwright trial click on Cancel succeeds.

Two details, both of which were wrong first: the popup is `visibility: hidden` until it has been
placed, because it cannot be measured before it is in the document and the first frame would otherwise
be a jump across the pane; and both the focus and the reservation wait a tick for that class to land,
since a hidden element takes neither focus nor a measurement the shell will look at.

**Polish.** The week and day headers are a quiet weekday over a real day number, with today's in the
same filled disc the month view uses; today's column and today's month cell carry a 6% wash of
`--primary` (not in the day view, where the only column there is says nothing by being tinted); and
the current-time line has a knob on its left end, without which it reads as one more hour rule.

### Notes for next time

**The week's all-day band still repeats a run's title once per day it covers.** The month view was
taught not to do this (`layOutWeek`, and the ADR-worthy paragraph at the top of `MonthGrid.vue`); the
band above the hours has no lanes and draws a chip per column, so a three-day conference appears three
times. It wants the same treatment and did not get it here.

### How it was tested

`npm run check` in full, and then against the running development stack with Playwright — measuring
boxes rather than trusting the screenshots: popup against drawn block in week, month and day view, the
agent button's computed `bottom` with and without the popup, and a trial click on Cancel. Nothing was
saved; every draft was abandoned with Escape, so the development tree is as it was.

## 2026-08-16 — the caret stops on a divider, and Tab takes a slash command

**↑/↓ used to step clean over a divider.** The line was reachable by mouse and by nothing else, which
made it look like a decision — clicking it reveals the `---` exactly as intended — when it was an
accident of pixels. Vertical motion in CodeMirror is geometry, not counting: it takes the caret's
coordinates, moves them a line's height and asks what is at the new point. A rule's block widget is
about a fifth of that height, so the point lands in the line beyond it.

That is also why the first attempt was wrong. The rule's replacement is in `EditorView.atomicRanges`,
and taking it out of that set — which is what "the caret cannot be there" sounds like it means — changed
nothing at all: atomic ranges decide where a caret may _stop within a line_, not which lines the motion
flies over. Measured both ways, including what Backspace does after a divider, and the two are
identical; the filter was reverted rather than kept as a decoration on a fix it was not part of.

`rule-nav.ts` is the fix, and it is the pattern `embed-nav.ts` already established for the same gesture:
a high-precedence ↑/↓ that asks whether the line the arrow is about to cross is a rule and, if it is,
puts the caret on it — at its start coming down, at its end coming up. `nextLine` is now exported from
`embed-nav.ts` rather than copied, because getting it right is fiddlier than it looks and one wrong copy
is a construct that can be walked onto from one side only.

**Whether a line is a divider is a question for the parser.** `---` directly under a paragraph is a
setext heading's underline, and stopping on it would be stopping on the second half of a heading. A
regular expression over the line cannot tell the two apart; the syntax tree already has. Five tests in
`test/rule-nav.test.ts` pin that, and that the rule really is drawn as a widget while the underline is
not — the geometry half needs a browser and was checked there.

**Tab takes the highlighted slash command**, as Enter does. Completion's own keymap binds Enter and
nothing else, so Tab fell through to `indentWithTab` and indented the line under an open menu.
`acceptCompletion` refuses when no menu is up, so ordinary Tab still indents; it is bound at
`Prec.highest`, the precedence completion gives its own keys, because it has to outrank the binding it
is standing in front of.

### How it was tested

`npm run check` in full, then against the running stack with Playwright, in a scratch document created
and deleted through the API: ↑ from the last line visits `4:"" 3:"---" 2:"" 1:"above"` and ↓ from the
first visits `2:"" 3:"---" 4:"" 5:"below"` — every line, the divider included — with the widget count
going to zero exactly while the caret is on it and back to one when it leaves. Then `/quote` + Tab
leaves `> ` with the caret at column 2 and the menu closed, and Tab on ordinary text still indents.

### One trap, for whoever meets it next

`npm run check` begins with `npm run build`, which rebuilds every plugin bundle and does **not** run
`plugins:sync`. Against a running development stack its own e2e leg then asks for asset hashes the
build has just deleted, and the failure lands on
`plugins.spec.ts › serves plugin assets from the service worker on a second load` — mail, rocketchat
and mediawiki fetched off the wire instead of out of the cache. It reads exactly like a regression in
whatever you just wrote, and it reproduces until you sync. The baseline is the tell: stash,
`npm run build:plugins`, `plugins:sync`, run the one spec, and watch it pass. Sync after `check`, too.

## 2026-08-16 — four things reported by eye in the editor

**The selection was drawn 1.5rem left of the text it was selecting.** CodeMirror builds a
multi-line selection's full-width band from `contentRect.left` plus **the `.cm-line`'s** padding
(`rectanglesForRange`), and this editor resets `.cm-line` padding to zero — so horizontal padding on
`.cm-content` is a place the selection layer cannot see. The document plugin had put 1.5rem there,
deliberately, to keep the scrollbar at the pane's edge while insetting the prose. That inset already
exists in `editor-document`'s own `max-width: min(--note-measure, 100% - 3rem)` with
`margin-inline: auto` — same 1.5rem in a pane too narrow for the measure, centred in one that is not —
so the padding is gone and nothing else changed. The text is now 56rem wide while editing rather than
53rem, which is also what the rendered view has always been.

**A wrapped bullet half-revealed.** `ListItem(ListMark, Paragraph)`: the marker is the paragraph's
_sibling_, so the walk up from a `-` met nothing in `BLOCK_UNITS` and fell back to the marker's own
line. With the caret on an item's second line the paragraph revealed — both lines of it, correctly —
while the bullet a centimetre away stayed a bullet. A task item is the same shape with no paragraph at
all (`ListItem(ListMark, Task(TaskMarker, …))`), so a wrapped task revealed only the line under the
caret. `activeUnit` now falls back to the **innermost** enclosing `ListItem`, cut at the first list
nested inside it so that editing the third level of an outline does not reveal the two markers above
it. Nine tests in `test/active.test.ts`, written as the question the constructs actually ask: does the
markup at _this_ offset show while the caret is at _that_ one.

**The embed's caption slid out from under the ⋯.** The button is drawn by the editor over the card's
top right corner, outside the shadow root the caption lives in, and it covered the tail of the title.
The strip now gives back 2.5rem while the button is up and takes it back when it goes, with a 140ms
transition. Both sides are keyed to the same two states — the pointer over the **card**, and the card
selected — because the only thing a stylesheet inside a shadow root can ask about the outside is
`:host()`. That is why the menu's hover rule moved from the wrapper to the card, and why
`embed-select.ts` now marks the card as well as the wrapper.

**A table's ⋯ was at the far corner of a frame three times its width.** The frame is the width of the
page and has to be: `contain: inline-size` on the card is what stops an embedded table making the whole
document as wide as itself. So the button, pinned to the frame, sat a hand's width right of a grid it
belonged to. A container that knows it is narrower than its frame now says so by marking what it drew
(`EMBED_EXTENT_ATTRIBUTE`, the table's `<table>` — which contains its row grips), and `widgets.ts`
measures that through the shadow roots in the same pass that already aligns the drag grip to the first
row, then places the button beside it. Measured: a grid ending at 1231 gets the button at 1237, one
ending at 1123 gets it at 1129; both used to be at 1300. Anything that marks nothing, or that is wider
than its frame and scrolling, keeps the corner.

### Notes for next time

**The ring around a selected table is still the width of the page**, for the same containment reason,
though the comment above it in `style.css` claims it traces the shape the reader sees. Fixing that
means either the extent marker deciding where the ring is drawn too, or giving up the containment.

**A Vite dev server can serve a stale module for minutes.** Adding an export to
`editor-document/src/editor/embed-nav.ts` left the client failing to boot with
`does not provide an export named 'findMarked'` against a `?t=` URL from before the edit. Touching the
file did not clear it; restarting `npm run dev:client` did. The tell is that the login page renders and
the shell does not.

### How it was tested

`npm run check`, then all four against the running stack with Playwright, measuring rather than
looking: the selection band's left edge against the text's (459 and 459, where it used to be 459
against 483), the bullet widget's presence with the caret on each line of a wrapped item, the caption's
`padding-inline-end` at rest and hovered (10px → 40px → 10px) with the button's opacity beside it, and
the ⋯'s box against the table's. Screenshots for each, because a measurement says a rule applied and a
picture says it looks right.

## 2026-08-16 — the ring round a table

Follows straight on from the section above, and closes the "notes for next time" item in it: the
selection ring on an embedded table was the width of the page, with a hand's width of blue nothing to
the right of the grid it was supposed to be around.

**The ring is now measured, like the ⋯ button beside it.** `traceExtent` (was `alignMenuToExtent`)
publishes the marked extent as four insets from the frame — `--cm-note-embed-drawn-{top,right,bottom,
left}`. The stylesheet draws the ring against those, defaulting to the frame's edges, so a container
that marks nothing is unchanged.

**The extent is marked twice, because the host asks two questions.** The first ring hugged the
`<table>`, which was still too big: it enclosed the strip of column grips above the cells and the
column of row grips beside them, both invisible until the pointer is on them, so the ring had an empty
margin down two sides. But the ⋯ button _does_ have to clear those grips — it stands where a row's
grip is. So `data-note-embed-extent` now means "the outermost thing I drew", which is what chrome
keeps clear of, and `data-note-embed-extent="content"` means "what a reader would draw a line around",
which is what the ring traces. Either alone means both. The content mark may be on **several**
elements and the union is the region, because what is meant is often not an element: the table marks
its two opposite corner cells — the same two the caret enters and leaves by, which is not a
coincidence — rather than restructuring its grid around the host's ring.

**It is a pseudo-element on the wrapper, not an outline on the card.** The card's box is the page's
width and has to stay that way, so nothing that traces the card can trace the table; a border inside it
would move the container's content, and shrinking the card is what `contain: inline-size` forbids. The
`::after` is at `z-index: -1` — behind the container's rendering, in the band `drawSelection` puts its
own rectangles in — so a table's opaque rows stay legible and the 10% wash only shows around them, and
`pointer-events: none` because it lies over the card that a click has to reach.

### How it was tested

A new e2e test — `rings a selected table at the cells' edge, not the page's` — inserts a table with
`/table`, presses ↑ onto the card (the slash command leaves the caret on the line under it) and reads
three positions off the drawn frame: the empty part of it to the right of the table (more than 40px),
the column of grips between the table's edge and its cells' (more than 4px, so the two are genuinely
different places), and where the ring landed — within 4px of the cells, on the top edge as well as the
right. All three matter, because a marker that stops being rendered leaves the inset at zero, which is
the old page-wide ring with nothing to show for it.

By eye as well, against the running stack: the ring on the header row and the last column's edge where
the frame ends 120px further right, and a card-chrome embed's ring still exactly on its card.

## 2026-08-16 — the row grips were never centred

Reported by eye: the column grips sit in the middle of their columns and the row grips did not sit in
the middle of their rows. Two causes, one on top of the other, and neither moves anything or errors.

**`vertical-align: middle` was losing on specificity.** `.note-table-rowgrip` is one class; the rule it
had to beat is `.note-table td { vertical-align: top }`, a class _and_ an element, which is right for a
cell full of text and wrong for a control standing beside it. Qualified to `.note-table
.note-table-rowgrip` it wins.

**And centring the cell's content is not centring the button.** The content is a line box with the
button on its baseline, so the strut's descender space rode along underneath and held the ⋮ a constant
4.4px low — the same 4.4px on a 34px row and on a 90px one, which is the tell that it is the line box
and not the alignment. `line-height: 0` on the gutter cell makes the line box the button and nothing
else; the button carries its own `line-height: 1`.

### How it was tested

Measured in the browser, grip centre minus row centre, before and after: `+2.0` with the alignment
lost, `+4.4` once it applied, `0.0` with the line box collapsed — including on a row stretched to 90px,
which is where the difference is visible rather than merely present.

A new e2e test, `centres a grip on the row or column it belongs to`, asserts both axes within a pixel.
It was checked to fail without the fix (`the ⋮ sits on its row's middle`, off by 4), because a test
that passes either way is worse than none here: nothing about this is visible to any other assertion.

## 2026-08-16 — Sent, Drafts, a mail client, and a shelf for the papers

Two requests, both about a place that did not exist.

### Mail: a conversation belongs to the account (ADR 0027)

**Nothing was ever put in `Sent`.** The composer handed the message to SMTP, deleted the draft, and
carried a comment saying the copy "comes back through the mirror as a message in the Sent folder". It
does not: SMTP delivers to the far end and tells this end nothing, IMAP has no outbox, and the copy in
`Sent` is put there by the client with `APPEND`. Every mail sent from this product left no record
anywhere — not here, not on the phone in your pocket. `send` now composes to MIME **once** and uses it
twice, so the record is the mail that was sent rather than something resembling it; the folder is found
by `SPECIAL-USE` (imapflow matches the localised names too), and created if the account has none. A
server that refuses the append is reported, not raised — the mail has gone, and saying otherwise is how
it gets sent twice.

**Filing the copy is only half of it.** The reply you send lands in `Sent` and the answer to it in
`INBOX`, so a mirror that threads within a folder splits every conversation you take part in down the
middle. The mirror now builds one thread-key index per **account** pass — from the same listings each
folder needed anyway — and a message joins its conversation wherever that conversation already is. The
folder it physically arrived in gets a `link`, the platform's own second name for a container: one
mail, one container, in as many folders as the server put it. The thread is built where the _first_
message is, which is where the conversation started.

Two consequences worth knowing about:

- **`config.path` is on every message now**, and `read` groups by it before flagging `\Seen`. A reply
  living inside the `INBOX` thread carries a `Sent` uid; flagging that uid against `INBOX` would mark
  whichever unrelated mail holds it as read. Messages mirrored before this fall back to their folder.
- **A reply's `References` named only the message it answered.** Every client — including this
  plugin's own mirror — threads on the _first_ entry, so the copy came back from `Sent` announcing
  itself as the start of a new conversation about the same subject. It now names the conversation root
  first, which is what `config.threadKey` already held. This was invisible for as long as sent mail
  went nowhere, and is the reason the first browser run filed the reply as a mail of its own.

**Drafts got a folder made of links**, kept by `container.changed` rather than by sweeping — drafts are
made and destroyed by people far more often than a mailbox is polled, and walking every conversation
once a minute to find the two that hold one is the bulk-loading pattern the risk register is about.
What events cannot cover (drafts written before the folder existed) is a one-time backfill, recorded on
the account. Nothing moves: the reply is still written inside the conversation it answers (ADR 0025).

**The account stops being `structural`** and opens as the client: the rail of folders, the list, the
mail. The rail is ordered by what a folder is _for_ (`config.role`, from `SPECIAL-USE`) rather than by
what it is called, because `Sent`, `Sent Items` and `Gesendete Objekte` are the same folder and only the
server can say so. `MailList` takes an optional `folderId` and is the middle column unchanged, so
opening a folder from the tree still works and there is one implementation of a mail list. The `Write`
button is the first way this product has had to write to somebody it was not already talking to.

**One platform change came with it.** `AclService.typesNameEachOther` refused a wildcard on either
side, and `link` declares `creatableIn: ["*"]`, so the mail service could not put one inside its own
folder. The wildcard is now honoured on the **child's** side only — the parent must still name the
child type outright, because that half is what bounds how far a service reaches past its own types.

### Literature: a library is a shelf that knows what is on it

`literature-library` holds nothing but sources. The manifest used to argue against exactly this, and
one third of the argument was wrong: `literature` is creatable in a directory _and_ in a library, so a
source still sits next to the paper that cites it. What a library adds is what a directory cannot have
— it can assume every child is a citation, so it draws them as one and can search by author, sort four
ways, count the entry types and hand the shelf back as one `.bib` file. `contains: ["literature"]` is
the promise the view is built on, and the platform enforces it rather than the plugin.

Every row is free: a source keeps its record in `container.config`, so one listing is the whole
dataset. That is the difference between this and a folder of mail, where a row costs a request, and it
is why the search box filters as you type. `ImportBox` gained a `createIn` and is the same component in
both hosts, so what a DOI is and when the PDF is fetched have one answer.

### Notes for next time

- **A manifest change still needs the dev stack restarted**, and it bit twice in one session: the first
  `plugins:sync` published a manifest missing the `link` entry, and the mail service spent ten minutes
  logging "A Link cannot be put inside a Mail folder" against a `manifest.ts` that plainly said
  otherwise. `scripts/plugin-dev.mjs` restarts the watcher, but a stack that was already running has
  the old children.
- **`npm run check` fails `plugins.spec.ts › serves plugin assets from the service worker`** on its
  own, deterministically, because its `build` re-hashes every bundle and does not sync. `plugins:sync`
  and re-run the spec; it passes.
- The account view's rail draws **no unread counts**. An honest one needs each thread's messages, which
  is a listing per conversation on every draw. The list bolds unread rows, which is where the
  information already is.

### How it was tested

Unit: the mirror against a fake mailbox with **more than one folder** (`fakeMailbox`), which is what
the cross-folder cases need before they can be written at all — a reply filed into the conversation
that started in `Sent`, no second link on a re-read window, `path` and `role` recorded. The drafts
index has its own file, including the case that would otherwise loop: the link it writes arrives back
through the same event stream. `platform.ts` is now shared by both, because a second fake platform
would be a second set of rules about what a container is.

In a browser, against the running GreenMail account, twice: once for the account view (three columns,
the Write button, a mail actually sent and mirrored back into `Sent`), and once for the links (Drafts
rows drawn as the drafts they point at, a reply sent from a conversation appearing in `Sent` as a link
into it, and opening that row landing in the conversation rather than on the mail alone). The library
the same way, including the platform refusing a document inside it and the search box filtering on two
words in different fields.

Both browser runs are in the scratchpad rather than in `e2e/`: they drive a real IMAP server and a real
mailbox, which the suite deliberately does not.

---

## 2026-08-16 — four things reported by eye: an Add button, a folder you can open, a picker that walks, and a white flash

Four small reports, three of them about surfaces that had grown a shape nobody chose.

### The library's import box is behind Add

A two-line paste box above every bibliography is two lines of nothing most of the time — a shelf is
read far more often than it is added to. `Add` is in the header, `ImportBox` exposes `focus()` so the
box arrives with the caret in it, and the empty shelf says the same thing as a sentence with a button
in it. It stays open once opened: bibliographies arrive in handfuls.

### A directory opens as a pane on a double click (ADR 0028)

`structural: true` was being read by three different pieces of code as "this type has no view", and it
never meant that: it means **a single click on the row expands it**. The sidebar's second click now
opens the folder, `openContainer` opens any structural container whose plugin actually draws one
(`hasView(type)` — a property check on the impl, never a call), and `ContainerHost` asks `render(mode)`
for every registered type instead of short-circuiting on the flag. A type that declines lands on the
same sentence as before, now because the plugin said so.

What is behind the door is the directory plugin's own listing, in both modes — the embed a document
quotes and the pane a tab holds are one component and a different padding. Clicking a folder inside a
folder pane therefore walks into it, which is what makes the pane worth opening.

### The container picker walks one level at a time

The picker was a nested tree inside a dialog that could not grow with it: two folders deep on a real
account and the row you wanted was off the bottom, in a box that changed height every time you touched
a chevron. It is now the shape of an Open Folder dialog — a text field, the path, and one level of
contents in a **fixed-height** list, which is what stops the dialog moving under the pointer.

The half a tree could not express is the important one: **the place you have walked to is itself an
answer**. The footer names it (`Use "Projects"`) and Enter presses it, so "this folder" and "a folder
in this folder" stop being the same click on the same row. Searching still reaches every container the
index knows, and a hit that is a place has a chevron that goes _to_ it rather than choosing it.

One component behind all three doors, as before: `ui.pickContainer`, the document's `/embed`, and the
agent's "where new chats go". `ContainerTreePicker.vue` is now `ContainerPicker.vue`, and the dialog
passes its Cancel into the picker's own footer row through a slot, so the box ends in one line of
controls rather than two.

### The drawing's white flash

Excalidraw does not fold `initialData` into its state until after its first render, so the canvas is
cleared with the library's default white for a few frames — measured at 58ms, and at its worst in the
dark theme. `DrawingView` now holds a plain cover (the pane's own colour, no words) from the moment the
editor mounts until `getAppState().viewBackgroundColor` is the one this drawing asked for, plus a
frame. Bounded at 60 frames: a canvas nobody can see would be a worse bug than a flash.

### How it was tested

`npm run check` (1076 unit, 52 e2e including two new ones in `containers.spec.ts` — the folder pane and
a picker walk that ends in `Use "…"`). In a browser, on the running instance: the Add button and its
focus, a folder opening as a pane and a subfolder opening inside it, the picker at three depths with
the dialog's box measured before and after (512×568 both times), its list scrolling, Backspace going
up, and Enter choosing the folder on screen. The flash was measured rather than judged — a per-frame
sample of the canvas's own middle pixel, white at 1692ms before the fix and covered until 1739ms
after.

### Notes for next time

- `npm run check`'s `plugins.spec.ts › serves plugin assets` failure is still the documented one: its
  `build` re-hashes without syncing. `plugins:sync`, re-run the spec, and sync again afterwards.

## A plugin can compile its own Tailwind (2026-08-16)

The last consequence of ADR 0026 — "plugin builds gain `@tailwindcss/vite`, importing
`tailwindcss/utilities` only" — was the one bullet never implemented. The controls migration went
through three passes without it, because `@note/ui` components carry their own classes in the shared
adopted sheet, so nothing forced the question. What it left behind is the original complaint in a
smaller hat: **5,273 lines of hand-written CSS across eleven plugins**, re-deriving flexbox and
spacing from the same tokens, eleven times.

**It works, and directory is the proof.** Its `style.css` went from 117 lines of rules to a four-line
Tailwind entry, and its chrome is utilities in `DirectoryView.vue` and `TypeIcon.vue`. Measured in a
browser against what the deleted rules used to set: 16 of 16 assertions, including the row at exactly
36px, the radius at `--radius - 2`, the muted colour resolved from the shell's `:root` through the
shadow boundary, and the hover accent, which is now a variant rather than a selector.

### The mechanism, and the trap in it

```css
@import "tailwindcss/theme.css" theme(reference);
@import "@note/ui/theme.css" theme(reference);
@import "tailwindcss/utilities.css" layer(utilities);
@source "./";
```

`theme(reference)` tells the compiler what the tokens _are_ without emitting them, because the shared
`@note/ui` sheet — adopted into the same root, before this one — already carries preflight, the
`@property` block and the theme. So a plugin's own sheet is utilities and nothing else: **5.5 kB, 1.4
kB gzipped**, of which 1.2 kB is the `@layer properties` polyfill every Tailwind output repeats.

The trap is the obvious-looking `@reference "@note/ui/styles.css"`. It compiles, it renders correctly,
and it silently inherits that file's `@source "./components/ui"` — so the plugin re-emits every utility
the whole component library uses. **41.3 kB instead of 5.5 kB**, for a plugin with forty classes in it.
Nothing looks wrong; only the byte count says so. `@source "./"` is explicit for the mirror-image
reason: automatic detection walks up to the monorepo root and scans every package.

Two things that turned out not to need handling. Preflight already resets `margin`, `padding` and
`list-style` on the elements this plugin uses, so those declarations disappeared rather than becoming
utilities — they arrive from the shared sheet. And mdeo-cloud's `important: ".editor-model"` scoping
stays unnecessary here, for the reason ADR 0026 gives: the shadow root is already the scope.

One deliberate difference from the CSS it replaces: the row title is `flex-1` (`1 1 0%`) where it was
`flex: 1 1 auto`. With `truncate` that is the more robust of the two — a long title shortens instead
of pushing the type label off the end.

### What the other ten would cost

Counting declarations by property, **2,015 of 2,184 (92%) are properties with a direct utility** —
calendar 94%, mail 92%, rocketchat 94%. That is a ceiling, not an estimate: it says the property maps,
not that the value lands on a scale step, and a `grid-template-columns` that becomes
`grid-cols-[...]` has been moved, not improved.

ADR 0026's judgement still stands and is the thing to hold onto: **bespoke layout should stay CSS.**
Calendar's grid, RocketChat's message list and Mail's thread layout are not utility-shaped, and a
40-class string is not more maintainable than the rule it replaces. The order worth doing, cheapest
first: excalidraw (39 decls, 100%), probe, document, mediawiki, table, file, literature — then the
three big ones **partially**, chrome and rows only, leaving their layout blocks alone.

### How it was tested

`npm run check` in full: typecheck, lint, format, 1076 unit tests, 51 e2e passed / 6 skipped, and the
one failure is the documented `plugins.spec.ts › serves plugin assets` build-without-sync trap — green
on its own after `plugins:sync`, which is the tell. Plus the browser probe above against the running
instance, with a screenshot compared to the pane before the change.

## Every plugin compiles its own Tailwind now (2026-08-16)

The rest of ADR 0026's last consequence. Ten plugins joined directory; `@note/ui/plugin.css` is the
shared entry they all import, so the preamble — and the `@reference` trap that costs 36 kB a plugin —
is written once instead of eleven times.

**5,273 lines of hand-written CSS became 2,573, and 2,247 declarations became 865.** The line count
understates it: what is left is mostly the comments explaining why it is left.

| plugin     | lines       | declarations |
| ---------- | ----------- | ------------ |
| rocketchat | 825 → 153   | 389 → 32     |
| literature | 667 → 117   | 303 → 26     |
| file       | 503 → 163   | 231 → 54     |
| mail       | 1013 → 594  | 397 → 190    |
| calendar   | 1254 → 1057 | 584 → 470    |
| table      | 405 → 223   | 118 → 37     |
| mediawiki  | 241 → 152   | 88 → 34      |
| excalidraw | 98 → 13     | 39 → 0       |
| document   | 56 → 12     | 13 → 0       |
| directory  | 134 → 8     | 63 → 0       |
| probe      | 77 → 81     | 22 → 22      |

### Where the line falls, and it is the same line everywhere

**A utility goes on an element in a template.** Everything that stayed is something with no template
element to put a class on:

- **Rendered content.** The markdown renderer's headings, links and tables (mediawiki), pdf.js's text
  layer (file), the `.note-markdown` measure a chat message overrides (rocketchat). Those nodes are
  created at render time by somebody else's code.
- **Relationships between elements.** The table grid's `:has()` focus fill and `:first-child` edges,
  mail's read/unread chain across four fields, the calendar's cells. Utilities can express a parent's
  state with `group-*`, and that is used where it fits — a chat room's unread weight, a table's
  reveal-on-hover — but not a rule whose subject is _which cell in the grid this is_.
- **Pseudo-elements.** Four splitters' hit strips and highlights, the day divider's two rules, the
  table menu's tick.
- **Contracts made of custom properties.** `--chat-head`, `--note-table-grip`, and mail's
  `--mail-embed-*`, which is the only way the reading pane can tell the conversation it mounted that
  it is a pane. A custom property is the one thing that crosses a shadow boundary.
- **The scrollbar**, restated per shadow root in five plugins, as it always was.

**Calendar and mail kept the most, on purpose** — they are the two ADR 0026 named. A month is seven
columns with a lane stack floating over each week; a mail row is a six-column grid reshaped by a
**container query** on the list's own width. Written as utilities that is a class list computed in
JavaScript, which is what the stylesheet exists to avoid. **The probe plugin was not converted at
all**: its subject _is_ hand-written CSS reaching for things it should not.

### Three traps, all found by measuring

**Tailwind's `text-*` utilities also set `line-height`.** The CSS set `font-size` alone and inherited
its line-height, so a bare `text-sm` silently retightened everything under it — 3px a row in the
bibliography, 4px in a wiki page's header. The arbitrary form (`text-[0.875rem]`) sets size only. 22
lines across the conversion had to be rewritten; a diff of added lines is how they were found.

**A class combined with another class is not replaced by a text substitution.** `class="chat-editor
note-focus-ring"` survived a `class="chat-editor"` → utilities pass untouched, so the composer lost
its border and its `flex: 1` — visible only because the after-screenshot was compared. The check that
finds these is mechanical: every class the old stylesheet defined, minus every class the new one
still defines, intersected with what the templates still say.

**The export route had no preflight.** `ExportView` mounted plugins with `[baseSheet, ...plugin]` and
no `@note/ui` sheet, which was survivable while plugins wrote every rule themselves and is not now.
Both hosts adopt the same constructed object from `lib/ui-stylesheet.ts`.

### How it was tested

A before/after screenshot of eleven plugin views in the running instance, diffed pixel by pixel over
the **pane region only** — the sidebar and tab strip differ between runs for reasons that are the
instance's, not the plugin's. **Ten of eleven are identical**; RocketChat's differs by 15 antialiased
pixels on the send icon. The table has no pair (its target changed mid-run), so it was measured
against the numbers its deleted CSS used to set instead: 10 of 10, down to `0.35rem` reading as
5.6px. The calendar's quick-create popup is not in a resting screenshot either, so it was opened and
measured: 6 of 6.

`npm run check`: 1076 unit tests, and 52 e2e (6 skipped) run separately because a flaky unit test
stopped the gate before that leg. Two known flakes, both documented and both green on a re-run:
`search.integration.test.ts` and `plugins.spec.ts › serves plugin assets`.

### Notes for next time

- `@note/ui/plugin.css` is the entry. Never `@reference "@note/ui/styles.css"` — it inherits that
  file's `@source` and re-emits the whole component library's utilities.
- After converting a plugin, run the two mechanical checks above (orphaned classes, bare `text-*`)
  before looking at anything.

## The reply box, and the check that was too weak to find it (2026-08-16)

Reported by eye immediately after the conversion above: **a mail's reply field had lost its box.**

`class="mail-compose-editor note-focus-ring"`. The conversion replaced `class="x"` with a utility
string by text substitution, and an attribute holding _two_ classes never matched — so the editor kept
the two `.cm-*` descendant rules it still has in CSS and lost the border, the radius, the fill and the
width that were on the element itself. It is the same shape as the RocketChat composer bug found
during the conversion; what let it through a second time is that **the check written for it was not
run against mail and calendar**, and would not have found this one anyway: it asked "is this class
still styled?", and `.mail-compose-editor` still is — by rules that select on its _descendants_.

The check now asks the right question — does a rule **select on** this class, not merely mention it —
and it is worth keeping:

```
for each plugin: classes the old stylesheet selected on
                 ∩ classes still written in a template
                 − classes the new stylesheet selects on
```

Run across all ten it found six more, all of them a second class sharing the attribute:

- `mail-note mail-note-bad` in **six** components — the error line under a folder, a thread, an
  account, the HTML view and the composer lost its padding and its muted colour, keeping only the red.
- `field-popup times` — the time picker's popup lost its skin **entirely**: not fixed, no card, no
  background. Anything below it on the page showed through.
- `picker field-popup` — the date picker kept `.picker`'s card and dropped only its layer, 50 → 40.
- `import-input resize-none` — the DOI box stopped being elastic and stopped being monospace.
- `literature-details literature-bibtex` — the BibTeX block lost its 52rem cap and its summary marker.

Three of the ten remaining hits are deliberate hooks with no rule of their own (`calendar-surface`,
`quick`, `chat-icon-button`, the last read by `[&_.chat-icon-button]:ml-auto`).

### How it was tested

The reply box measured in a browser against the numbers its deleted rule set: full width of its row,
1px `--border` hairline, 10px radius, painted, clipping, and about six lines tall — 8 of 9, and the
ninth is the assertion's own fault (the composer autofocuses on Reply, so the resting border was read
from an already-focused box). `npm run typecheck`, 1076 unit tests and 52 e2e (6 skipped) all pass.

### Notes for next time

**A text substitution over `class="x"` is not a refactor.** If a conversion like this happens again,
enumerate the sites first — `class="[^"]*\bx\b[^"]*"` — rather than replacing the exact attribute.

## The canvas flash was never fixed, and the probe was why (2026-08-16)

Reported again: opening a drawing still flashes white. It does, and it always has — the cover added
for it on 2026-08-16 has been in the DOM, `aria-hidden`, the right size and the right colour, and
painting **underneath** the thing it exists to hide.

`--zIndex-canvas: 1`. That is Excalidraw's own layer for its static canvas, and the cover was `z-1`.
On a tie the later element in the document wins, and the canvas is always later: it is mounted into
the host that follows the cover. So the white frame went on showing for exactly as long as it ever
had. The cover is `z-10` now — above the canvas layers (1–3) and the editor's UI (4), below its
modals (1000) — and the number is written down in `DrawingView.vue` as load-bearing.

**The reason this survived a session that measured it is the more useful half.** The probe sampled,
per frame, the canvas's own middle pixel and _whether a cover element existed_:

```
window.__samples.push({ at, colour, covered: Boolean(cover) });
```

`Boolean(cover)` is a query about the DOM. The question was about the **screen**. Every white frame
was dutifully reported as `covered`, the timeline read exactly like a fix, and it was written up as
one. What the probe asks now is what is actually on top at the middle of the pane —
`elementFromPoint`, walked down through each shadow root by hand, because it stops at a host:

```
164ms  covered  canvas rgb(255,255,255)  top slot:drawing-cover      ← behind the cover
217ms           canvas transparent       top canvas.excalidraw__canvas
```

Before the fix that middle line read `top canvas.excalidraw__canvas`, which is the defect stated in
one word. Measured in both themes, on a cold open and on a warm one.

The two states also gained `data-slot="drawing-cover"` and `data-slot="drawing-curtain"`. The old
probe had found them by class name, and the Tailwind conversion had deleted those class names — so
the first run after it reported `covered: false` everywhere and looked, briefly, like a regression in
the conversion. A hook a probe depends on should be an attribute, not a class that exists for styling.

### Notes for next time

**"The element is there" is not "the element is visible".** Anything that covers, overlays or hides
has to be verified by asking what is topmost at a point, never by asking whether it is in the tree —
and inside a plugin that means walking `shadowRoot.elementFromPoint` down by hand.

## The flash was never the canvas (2026-08-16)

Reported a third time, with the same words: the flash of unstyled background is still there. It is,
and neither of the two previous entries touched it. **The document has no background until its
stylesheet arrives, and in dev the stylesheet arrives with the module graph.** So every load and
every reload paints one white viewport-sized rectangle first — measured at 165ms here, and at 1.3s
with the CPU throttled 8× — and the largest part of that rectangle is whichever container is open,
which is why it reads as the pane flashing rather than as the page.

`public/theme.js` already ran before the first paint to set the `dark` class. A class only decides
which custom properties win _once there is a sheet to declare them_, so it now also paints the ground
colour, from a literal, because `var(--background)` is exactly the thing it is racing. `main.ts`
removes both properties after the app mounts — an inline style outranks the sheet, and leaving it
would freeze the background at load time and quietly break the theme toggle.

```
before   0ms rgb(255,255,255) … 104ms rgb(3,7,18)     ← reload, dark theme
after    0ms rgb(3,7,18)                              ← every frame
```

`packages/client/test/theme-boot.test.ts` guards the duplicated token: it reads `--background` out of
`:root` and `.dark` in `index.css` and requires both literals to appear in the script.

### The canvas cover was solving a problem that does not reach the screen

Worth writing down, because two sessions were spent on it. Excalidraw renders dark mode as a filter
over its own canvas — `theme--dark canvas { filter: invert(93%) hue-rotate(180deg) }` — so the white
its backing store holds before `initialData` is folded in composites as `#121212`. Every probe that
reported "the canvas is white at 164ms" was reading `getImageData` from that backing store: true
about the bitmap, false about the pixels. With the cover _deliberately_ put back on the canvas's own
layer (an injected sheet forcing `z-index: 1` in every shadow root), the middle of the pane still
never went light — at 6× throttle, sampled every ~50ms, it goes straight from the pane's colour to
`rgb(18,18,18)`.

The cover is kept, as `opacity-0` on the element the editor mounts into rather than a rectangle over
it: it costs nothing, it still guards the light theme and the frames before `theme--dark` lands, and
opacity applies to a whole subtree with nothing inside able to opt out — which is not true of a cover
(it has to win a stacking contest against what it hides) and not true of `visibility` either
(Excalidraw's stylesheet sets `visibility: visible` in several places).

### How it was tested

In pixels, not in the DOM: clipped screenshots in a loop, decoded through a canvas in a second page,
with `Emulation.setCPUThrottlingRate` stretching every transition 6–8× so a three-frame event cannot
hide between samples. Paths swept, all clean: cold open, warm re-open, a second drawing as a new tab,
tab switch both ways, a brand-new empty drawing, and reload. CDP's screencast was tried first and
discarded — it emits nothing while a page is still, which is easy to misread as "no frames".

### Notes for next time

**Before believing an instrument, put the bug back and check that it screams.** Two sessions of
probes agreed with each other about a canvas that was never white on screen; one run with the fix
deliberately undone would have said so on the first day.

## The container picker is a quick pick now (2026-08-16)

Two surfaces asked for a container — `ui.pickContainer`'s dialog and the search page's _Inside_ pill —
and both were a form: a title, a description, a bordered list box, a breadcrumb strip and a footer of
buttons, for a question with one answer. They also had a seam down the middle. While the box was empty
it was a browser; the moment it was not it became a result list; and nobody could say "the spec, **in
this project**", which is how people actually name things.

`ContainerQuickPick.vue` replaces `ContainerPicker.vue` with one field and a list under it:

- **The place lives in the field**, as breadcrumb chips before the caret. Walking in pushes a chip and
  empties the text; Backspace on an empty field pops one.
- **Typing a `/` walks.** `proj/spec` is "into the best match for proj, then search for spec" — the
  same gesture as a path in a terminal, and no mouse at all.
- **What is here comes first.** `lib/quick-pick.ts` scores a title match (exact 200, prefix 100, word
  85, substring 70, subsequence 45 less its gaps) and adds 60 for being in the folder you are standing
  in, 25 for being under it. So a substring match here outranks a prefix match elsewhere, and only an
  exact title match is out of the bonus's reach. Body-only hits from the index survive at 10, under
  every title match — browsing cannot find those at all.
- **A folder is walked into, never chosen by clicking it.** That is what a click on a folder means
  everywhere else in the product, and a picker where it silently means "this one, done" answers a
  question the user is still in the middle of asking. "Folder" is `structural` from the type catalogue,
  not "has children": a document with sections is a thing, and its chevron is what looks inside.
- **The folder you are in is the first row** — `Use “Projects”` — so choosing one works the same way
  at every level, the top included, and Enter finds it before anything is highlighted.

The modal host keeps the dialog _primitives_ (focus trap, Escape, click-outside, `role="dialog"`) and
drops everything that made it read as a form: it is a 38rem panel at 12vh over a `black/25` scrim, and
the caller's `title` is now the field's placeholder — "Where new chats go" is a prompt, and a prompt
belongs where the typing happens.

### The trap in it, for next time

`<ScrollArea class="max-h-72">` does not bound anything. Its viewport is `size-full`, so with no
definite height to resolve against, 100% becomes auto: the viewport grows to its content and spills
out through a root whose `overflow` is `visible` — rows drawn over the hint strip, the last of them
unreachable, and no scrollbar. The cap belongs on the scrolling element itself:
`[&>[data-slot=scroll-area-viewport]]:max-h-72`. `min-h-0 flex-1` only works where an ancestor has a
_definite_ height; under a `max-height` it does not.

### How it was tested

Ten unit tests over the scorer, two e2e (walking by click and by typed path, and that a second
`Report …` in another folder loses to the one in this one), and both hosts looked at in a browser in
both themes.

## A picture at the size of the window, from anywhere (2026-08-16)

Every place the product showed an image showed it at whatever size the pane it was in happened to be,
and clicking it did nothing — or, in a chat, opened the _file container_ in a tab, which is a detour
away from the thing somebody wanted to look at. There is one viewer now, drawn once in the shell
(`components/ImagePreview.vue`, `state/lightbox.ts`), and everything opens it.

It has to be the shell's: a plugin is mounted inside a pane, so the biggest thing it can draw is that
pane — with the sidebar still beside it and its own scroll containers clipping the picture.

### Two ways in, because two of the callers have no `ctx`

- **`UiApi.previewImage(images, { index })`** for pictures a plugin draws itself: a chat attachment, a
  file's thumbnail, a mail's inline parts.
- **A composed `note:preview-image` event** for the two that are shared _packages_ rather than plugins
  — the markdown renderer and the editor's image widget. The shell listens once at the document, the
  same way it watches for `data-tip` (ADR 0018). `composed: true` is load-bearing: without it the event
  dies at the shadow boundary of whichever plugin is rendering, which is all of them.

Wired: rendered markdown everywhere it appears (documents, wiki pages, plain-text mail, chat messages,
the agent's answers, a document's sections), the editor's own image widgets, chat attachments, HTML
mail (a listener on the frame's document — the same `allow-same-origin` the height measurement needs),
and a file container's thumbnail in embed, sidebar and reference modes. **Not** a file container's own
`full` view: that is already the picture at the size of the pane.

The viewer: fit ↔ actual size on a click, Ctrl-wheel to zoom _around the pointer_, a plain wheel to
step through the pictures (or to pan, once one is bigger than the window), drag to pan, arrows on both
edges and a counter, and the file it came from one press away.

### Two things that bit

**`click` never fires on an editor widget.** Pressing on one moves the caret to the line it stands for,
live preview reveals that line's source, and the `<img>` the listener is on is gone before the mouse
comes up. It is `mousedown`, prevented — which is also the better gesture: a picture that turned into
`![alt](url)` the moment it was clicked could not be opened twice.

**A gallery is per render, not per image.** `renderBlocks` collects the pictures it emits and hands the
whole list to each one, so clicking the third screenshot in a mail opens at the third and the arrow
keys reach the other seven. The array is made once per top-level call and carried through the
recursion; a fresh one per nested call would make every list item its own gallery of one.

### How it was tested

Three unit tests over the renderer's event (jsdom — `vitest.config.ts` gained `@vitejs/plugin-vue` so a
test can reach a module that imports an SFC), one e2e that clicks a picture inside a plugin's shadow
root and finds the viewer outside it, and a browser sweep of all five surfaces: chat, wiki, HTML mail,
a file thumbnail, and a file's own view staying alone. Wheel gestures measured in a real mail with
three pictures: `1 / 3` → `2 / 3` on a scroll, `Fit` → `182%` on a Ctrl-scroll.

## Previous and next, in a chat room (2026-08-16)

The viewer's arrows never appeared in RocketChat, and the reason was the gallery: `MessageBody` built
it from **its own message's** attachments. A room where every message carries one screenshot — which is
what a room looks like — therefore handed the viewer a gallery of one.

What "the next picture" means in a chat is the next one in the _conversation_, so the list is now
gathered from the DOM: every message's pictures render into the same shadow root, so the clicked
element's root, read in document order, is the conversation. `img[data-slot=chat-image]` with a
`data-container-id` is what the query reads, and the component's own list is the fallback for a render
it cannot see into.

Known limit, for whoever meets it next: attachments on _mail_ messages are file containers mounted as
embeds, and each embed is its own shadow root — so those are still a gallery of one. Fixing that means
the shell collecting across roots, which is a different mechanism from this one.

## People, in the chat plugin (2026-08-16)

A chat is made of rooms **and of the people in them**, and until now only the rooms were things: a
person was a username on a message and nowhere else, so there was nothing to open, nothing to search,
and nothing for a calendar invitation to aim at.

`rocketchat-people` (a folder) and `rocketchat-user` (a person) are containers now, mirrored under the
server from everybody this account has _seen_ — the speakers in every mirrored message, not
`users.list`, which is an admin listing of the whole server and a directory nobody asked to hold. Each
person carries their handle, display name, status, status line, address and roles; the face is the blob
`syncAvatars` already fetched, pointed at by `avatarBlobId` + `avatarIn` so the browser can reach it
through the container that owns it.

- **The dot.** `StatusDot.vue`, RocketChat's own four — online, away, busy, offline — riding the
  corner of every face in a transcript and on a profile. Offline is a _ring_ rather than a disc, so
  the state that means "not here" survives being read without colour.
- **A click on a name or a face** opens a **card beside it** (`PersonCard.vue`): face, handle, status,
  address, and two buttons — _Message_, which opens the direct conversation, and _Open_, which puts
  the person in a tab. Reading a conversation and wondering who somebody is are the same moment, and
  taking the conversation away to answer the second is answering the wrong question. It is `fixed` and
  drawn by the conversation, so the transcript's scroller cannot clip it and there is only ever one.
- **The profile** (`UserView.vue`) is that tab: the face at 96px, clickable into the shell's viewer at
  the size of the window, and _Start a chat_.
- **Starting a chat** is `rocketchat.startDirectMessage`, a capability on a person: `im.create`
  upstream (idempotent, so pressing twice reaches the same room), a sync, and the mirrored room's
  container id back, so the browser opens the conversation rather than hunting for it in the tree.

### The test that was blind, and what fixed it

The "does not rewrite an unchanged person" test passed with the guard _deliberately removed_ — it
asserted on `updatedAt`, which the fake platform never changes. The fake now records every container
it is asked to write, and the test asserts that list is empty; with the guard removed it fails, which
is the only evidence that it tests anything. That write guard is not cosmetic: the service listens to
the containers it writes, and status changes by the minute.

### Still to come, for the concept this is half of

The platform-level **contacts** (§7.9) these people are the first provider of: a `contacts.search`
capability that mail and chat both answer, a picker in the shell, and calendar invitations delivered
per channel — an iMIP mail through the mail service, a message through this one.

## The event form, and the popups a refactor flattened (2026-08-16)

Four things in the calendar, three of them one bug.

**"More options" is gone from quick create.** It was the only control in that popup that wrote a
container — the full editor edits a container, so handing it what had been typed meant saving it
first — which made a _Cancel_ sitting beside it a lie. Location and notes live in the event's own
view, reached once there is an event. While in there: the popup's title field now wears the
`.quick-title` class the mount code has been trying to focus since it was written, so the first thing
typed lands in the box rather than in the grid behind it.

**The date picker was drawing itself inside the form.** `8d3b8c7` (compile every plugin's CSS with
Tailwind) moved `.quick` and `.calendar-menu` into class lists on their own elements and dropped the
rule the three of them shared — `.picker` was left behind, so the card that places itself with
`left`/`top` from a `getBoundingClientRect` had `position: static`, no ground and no border. In the
event tab that meant the month grid shoving _Ends_ down the page; in the toolbar's go-to it meant the
same thing over the month. It is a rule again, in one place, because two templates wear it.

**The time box beside a date field was 0px wide.** `flex-1 min-w-0` next to a labelled field that
takes everything it is given is a sliver, not a control; it has a `min-w-28` floor now.

**The list of times scrolled natively**, which is the operating system's scrollbar down the side of a
popup in a product that draws its own. It is a `ScrollArea` (CLAUDE.md §3), capped on the viewport
rather than the root — the trick `ContainerQuickPick` documents.

Measured in a browser before and after, on all four surfaces: the picker `static → fixed` and the
event row `273px → 59px` tall with it open, the time field `0 → 112px`, the go-to leaving the month
grid at 877px where it used to displace it, and the picker inside quick create leaving that popup at
233px. Quick create: 8/8, including that opening and cancelling still writes nothing and that Save
still creates exactly one event with the title that was typed.

## Inviting people to an appointment (2026-08-16)

§7.9's missing half, and the contacts concept the chat people were the first provider of. ADR 0029 has
the reasoning; this is what is there.

- **`contacts.search`**, answered by _every_ plugin that knows people. `CapabilityRegistry.all(name)`
  is new and is what makes that possible — `get` still means "the one plugin that does this", and the
  registry now keeps a list per name instead of dropping duplicates with a warning. Chat answers from
  its mirrored people; mail answers from the `From`/`To`/`Cc` of everything mirrored under an account,
  walked per account (never `listByType`, which is every mailbox in the instance), cached five minutes,
  capped at 30,000 messages.
- **A provider only offers channels it can deliver.** Chat knows everybody's mail address and does not
  return it, because the caller sends through whoever offered the contact.
- **The guest list is `channel` + `address`**, on the event's config. A contact from chat, one from a
  mailbox and one typed into the box are the same kind of row, so inviting somebody this product has
  never met is the ordinary case. `calendar.createEvent` takes `invitees` too, so the agent can write
  a guest list — and cannot send to it.
- **`contacts.sendInvitation`**, answered by the channel's own plugin: mail sends **iMIP**
  (`METHOD:REQUEST`, RFC 6047 — nodemailer's `icalEvent`, so it is a real alternative part and not an
  attachment nobody's client understands), chat posts the appointment in words through the direct
  message it already knew how to open. `writeIcs` in the calendar is the only thing that writes
  iCalendar, `UID` is the event's container id, and `DTEND` goes out exclusive as the RFC wants.
- **The UI says how before it says whether**: every row wears its channel, and the button counts what
  is about to leave — "Send 3 invitations — 1 mail, 2 messages". Results are written per row as they
  happen, so pressing it again retries exactly what failed.
- **`humanOnly`** on both delivery capabilities (new, optional, in the manifest schema). The agent's
  tool set is fixed and does not reach the registry today; when that bridge is built it filters on
  this. §8 stays true by construction rather than by nobody having got round to it.

Verified in a browser, end to end, against the running dev stack: the picker offered chat people and a
mail correspondent together, a typed address was added as a contact of its own, and pressing send put
two direct messages into RocketChat and one iMIP mail through GreenMail — the mirrored copy in `Sent`
carries `invite.ics`. 14/14, plus 14 unit tests over the writer and the guest list.

Known limits, all deliberate: no replies (an acceptance is `readInvitation`'s side of the world, and
`PARTSTAT` is not written by anybody yet), no updates or cancellations when an invited event moves,
and one mail account is chosen by where the contact came from rather than asked about.

### The picker, fixed where it was wrong (2026-08-17)

Three complaints, one of them the same bug as the date picker two commits earlier.

- **The suggestions were clipped.** They were an `absolute` box inside the event form, and the form
  scrolls — so the list was cut off two rows down, at the bottom of the pane. Everybody past the cut
  was in the DOM and invisible, which is exactly what "I miss the RocketChat people" looks like from
  the outside: they were there, below the fold. It is a `fixed` card placed from the field's rectangle
  now, like every other popup in this plugin. **If you position a popup against a scroller, it will be
  cut in half sooner or later** — that is twice in one day.
- **Providers are drawn as they answer, and interleaved.** `searchContacts` used to `Promise.all` and
  append, so the slowest plugin decided when anything appeared and the first-registered one filled the
  top of the list. Now each answer lands as it arrives and the two are alternated, so a mailbox with
  forty correspondents cannot push every colleague out of sight. A provider that fails is named under
  the list instead of quietly contributing nobody.
- **People can be chosen while the event is being made.** The quick-create popup has the same field —
  a meeting is made _because of_ the people in it. No send button there: the event does not exist yet,
  so there is no `UID` for an iCalendar and nothing for a reply to come back to. The list is saved with
  the event and sending stays one button in one place. Enter in that box picks a person and stops
  there, rather than also filing the appointment, and choosing somebody closes the card so it cannot
  sit on top of Save.

## An invitation that is one, and reads as the event (2026-08-17)

Two things the first cut of §7.9 left half-done, and a platform race found on the way.

- **The chat message carries the invitation**, not a description of it: `invite.ics` is uploaded with
  the message through the same service action a composed message uses. RocketChat has no invitation
  object of its own — a `text/calendar` file on the message is what one _is_ there, and it is what
  their clients offer to a calendar. This is ADR 0025's rule with the format the channel supports: an
  event used as an embed exports to iCalendar the way a table exports to a picture.
- **Inside Note, both channels draw the event itself.** A mirrored message — chat or mail — whose
  invitation names an event that exists here mounts that container through `ctx.ui.embed`: the
  calendar's own embed, live, so a meeting that moves is not a stale sentence in a transcript. Mail no
  longer offers "Add to calendar" for an appointment it already has, which is what the copy in `Sent`
  used to do.
- **Whether an invitation is one of ours is the calendar's answer**, not a rule each plugin repeats:
  `calendar.readInvitation` now returns `containerId` when the `UID` — which `writeIcs` sets to the
  event's container id — names a `calendar-event` **this reader may open**. `containers.get` is the
  permission check, so an invitation to somebody else's event resolves to nothing and gets the
  ordinary offer.

### The race underneath, which was the actual bug

The chat card asked for `calendar.readInvitation` at first paint and was told there was no such
capability: plugins are imported and activated one after another, and the calendar was three imports
away from existing. So a cold load drew `invite.ics` where the event belonged, and a reload fixed it —
the worst shape a bug can have.

`capabilities.get`/`all` now wait for the load pass to finish before answering "nobody provides that"
(`whenPluginsSettled`). The wait is bounded at four seconds, because a plugin asking during its own
`activate` would otherwise be waiting for a pass that is waiting for it; nothing does that today and
the deadlock is not worth leaving lying around. `all` always waits — answering early there does not
fail loudly, it silently shows half the people.

Also fixed while verifying: `canSend` on the invitee field was an optional boolean prop, and **Vue
casts an absent boolean prop to `false`** — so the send button vanished from the event view, which
does not pass it. `withDefaults`.

### Why an embedded event drew a puzzle piece (2026-08-17)

Reported as "I only see these in the chat", with a screenshot of _No installed plugin provides the
container type ``_ — an empty type, inside the invitation card. Three bugs stacked, none of them the
chat plugin's.

1. **`ContainerHost` never fetched what it was told to draw.** It read `containersById`, which holds
   what the tree has listed and what somebody has opened. An embed can name anything — a chat message
   embedding an event in a calendar this tab has never been near — so the store said nothing, the
   registry lookup got `undefined` for the type, and the fallback blamed the plugin registry. It calls
   `ensureContainer` now, and a container that cannot be had says so instead: _That container is not
   here. It has been deleted, or it is not shared with you._
2. **A soft-deleted container was still handed out.** Deleting is soft and the row stays readable on
   purpose (restore, exports that outlive their source), and `cache()` has always refused to _store_
   one — so `ensureContainer` returned a container the rest of the shell denies all knowledge of. It
   throws now, as does the plugin API's `containers.get`, which is what made the calendar answer "yes,
   that invitation is this event of yours" about an event somebody had deleted.
3. A stale tab made it visible: the probe that sent the invitation deleted its event afterwards, so a
   message that had drawn the event kept the mounted host after the container went away.

Verified in a browser with a **cold tab** — a fresh sign-in that never opened the calendar — which is
the case that used to fail: the message draws the event. With the event deleted, the same message
falls back to the `invite.ics` it carries, which is still exactly what it is.

### The invitation _is_ the event, and the ics is what it exports to (2026-08-17)

The first cut recognised the appointment by sniffing the `.ics` attachment. That works and reads
backwards: the message carried a file, and the event was inferred from it. What a message should carry
is the **event**, with the iCalendar as what that embed exports to for everybody outside (ADR 0025).

- **A link to a container in this instance is that container** (`render/nodes.ts`). An embed cannot
  leave the building as `!embed[id]{mode}`, so what goes to RocketChat or to an Outlook is a link
  beside the exported file — and the copy that comes back through the mirror has to be read as what
  was sent. A link **alone in a paragraph** renders as the embed; a link **in a sentence** renders as
  a reference badge, which is the same distinction `isBlockLevelEmbed` draws for the real syntax.
  Only this origin, only a container id.
- **Both message renderers now mount embeds** — chat and mail pass `ctx.ui.embed` into `MarkdownView`,
  which they never did. Any container linked from a message is drawn, not only events.
- **The invitation carries `[title](…/c/<id>)` on its own line.** A bare URL would not do: this dialect
  does not autolink, so it came back through the mirror as a run of text and rendered as one.
- **Nothing is said twice.** When the link resolves, the invitation card stands down and the exported
  `.ics` is not listed beside the event it exported. When it does _not_ resolve — the event was
  deleted — both come back, because the file is then the last honest copy of the invitation.
- The link check is watched rather than read once: the single-message view hands the body down _after_
  mounting, so a check that ran on mount asked its question of an empty string.

Verified in a browser with a cold tab (fresh sign-in, calendar never opened): the message draws the
event once, from its own text, with no `.ics` row beside it — and after deleting the event, the same
message shows the `invite.ics` again. 9/9, plus five unit tests over the link rule.

### Nothing about this product travels with a message (2026-08-17, ADR 0030)

The section above is superseded in its central choice. A link into this instance is useless to the
person the message was for — they have no account here — and the user said so about invitations and
about embeds in the same breath. So **nothing that leaves carries a URL of ours**, and the copy inside
Note is still the container, by a better route.

- **`GET /api/blobs/:id/source`** answers "what is this a picture of". Blobs are deduplicated by
  digest, so the attachment mirrored back _is_ the blob the render service made, still carrying the
  `export` reference it wrote. Two permission checks (the blob through the container you hold it by,
  then the source), and `null` covers both "not an export" and "not yours" on purpose.
- **`exportEmbeds` writes nothing where an embed was** — the picture is directly below the words — and
  turns a reference into the container's title as plain text so the sentence still reads.
- **Both message readers ask `exportSources`** for their attachments and draw the container instead of
  the file pill. The sender sees the live diagram; the recipient got the picture.
- **An invitation is the appointment and the `.ics`.** The `UID` already names the event (ADR 0029),
  so the round trip needs nothing else, and `wordsFor` no longer appends a link.
- **A guest row opens what was sent.** Both channels now name the container they created — chat by
  looking up the posted message id after the sync it already did, mail by awaiting the mirror pass and
  finding the copy in `Sent` by `Message-ID` — and `SendInvitationResult.containerId` carries it to
  the row.

### Dropping on a room, and the box you write in (2026-08-17)

- **Anywhere over a conversation takes a container.** Only the composer did, and only after it had been
  clicked into an editor. `containerFromDrag` + `appendEmbed` (editor-document) are the editor's rules
  with no editor under them; chat makes the draft if there is none, mail accepts while a reply is open.
- **The divider above a composer is a grip.** Drag to resize, double-click to go back to growing with
  the text, kept in view state. `.note-composer-grip` restates the shell's `.note-resizer`, as the chat
  and mail splitters already do — the same gesture has to look the same.
- **An offered embed with nothing behind it now stands down.** `UiApi.embed` marks the host element
  `data-note-embed-state="unavailable"`, and the three callers that _offer_ (the invitation card, the
  mail event, a `/c/<id>` link in rendered markdown) fall back to the file or to the link. Before this,
  a room full of invitations to deleted events was a column of grey boxes saying "You do not have
  access to this container".

**Fixed on the way, all reported from screen:** the caption strip over an embed slid aside on hover to
make room for the editor's ⋯ button in rendered markdown, where there is no editor and no button (the
widget that draws one now says so on the card); clicking an embedded event did nothing and the click
carried on into the message underneath (the card is a button and opens the event).

### How wide an embed is (2026-08-17, ADR 0031)

Everything embedded was the width of the page. Now there are three answers, in order of who knows best.

- **A type that knows its own size says so.** `ContainerTypeImpl.embedSize: "natural"` — the card is
  `fit-content` around what the container drew. `calendar-event` and `table` declare it. It costs the
  card its `contain: inline-size` (containment means there is no intrinsic size to fit to), so
  declaring it is a promise that the type's minimum width is modest.
- **Everything else is capped** at `--note-embed-measure`, 32rem (`embedSize: "measure"`, the
  default): the same idea as prose's 56rem measure, applied to the things in a document that are not
  prose. A cap, not a size.
- **A type that is part of the page takes the page's width**, `embedSize: "page"` — a wiki page, a
  citation. It goes with `embedChrome: "none"` wherever that was chosen _because the thing is prose_:
  capping those would be a narrower column of text inside a wider one, with no border to say why.
- **A width dragged onto one embed beats both**, and is written into the document —
  `{mode=embed,width=45}`, and `![alt](src){width=45}` for a picture. Percent-only and deliberately
  so; see the ADR. The handle is `.cm-note-size-grip`, the shell's `.note-resizer` restated for the
  third time in this package. Double-click resets, and the card's ⋯ menu says "Reset width" in words,
  because a default is not a number anybody can see.

Two things fell out of it. `traceExtent` now measures from the **card** rather than the frame, so a
type that marks no extent gets its ⋯ button in its own corner and its ring around its own edges for
free — the extent-marking machinery is now a refinement rather than the only thing standing between an
embed and chrome drawn a hand's width away from it. And the two hosts that mount an event themselves
(the chat invitation card, the mail reader) read `data-note-embed-size` off their own mount point, or
their border would be the last thing left that is the width of the page.

Verified in a browser, 15/15: embedded tables at 772 and 664 of an 896px column; dragging a handle
took one to 511px and wrote `width=57` into the document, and a double-click took it out again leaving
the source byte-identical to what it was; a typed picture went 600 → 294px and grew `{width=49}`; the
chat DM draws its appointments at 415 and 396 of a 1197px message body. At an 820px window the
document's scroller reports no horizontal overflow at all, which is the regression `contain` was added
for.

### The outline is the handle, and columns divide the width (2026-08-17, ADR 0031)

Two corrections to the section above, both asked for from screen.

- **The handle is the table's own outline.** It drew a hairline of its own at the _card's_ edge, which
  for a table is a centimetre outside the grid — two lines where the reader sees one boundary, and the
  wrong one being dragged. It now carries no line at all: it stands on `--cm-note-embed-drawn-right`,
  the extent the container marked, and what lights up under the pointer is the border already there.
  The same for the card-chromed embeds, whose border it was doubling.
- **A table's columns share the grid by proportion.** `ColumnMeta.width` is a percentage, the boundary
  between two columns is a handle drawn exactly like the outer one, and the two compose: the outer edge
  says how wide the grid is, an inner one how it is divided, and both survive the other being changed.
  Double-click, or "Fit columns to content" on the column menu, puts it back.

Two things this cost, both recorded in the ADR because they are the kind of thing that gets "fixed"
back: `table-layout` stays **automatic** (fixed layout takes the table's width from its columns, and a
fixed-layout table inside a card that hugs it collapses to 429px for a grid whose text needs 753), and
a share must be a **plain percentage** — `calc((100% - var(--note-table-grip)) * 0.6)` is valid CSS
that Chromium's table layout silently drops, which cost an hour of "the drag does nothing". The
`<table>` also went from `width: max-content` to `width: 100%`: against a box with no width of its own
that resolves to `auto`, which is the same shrink-to-fit as before, and against one that _has_ a width
it means "fill it" — so the grid follows the outline being dragged instead of the card growing away
from it.

Verified in a browser, 13/13, from a reset baseline and reset again afterwards: the handle within 2px
of the grid's own right edge and with a transparent background, 12 boundary handles for 3 columns over
6 rows, the grid narrowing 1261 → 865 with the handle, one boundary moving 114/216/224 → 203/129/222
with the third column and the total both unmoved, the arrangement still there after a reload, and both
sample tables back to 114/312/327 and 114/113/417 at the end. A separate probe confirms dragging one
table's boundary leaves the other table on the page untouched.

**Reported from screen, same day:** dragging a table's outline past the point where its columns can
shrink left the handle floating in the middle of the page, a hand's width from a table that visibly
ended somewhere else. The table was right — a grid whose narrowest column is an unbreakable id cannot
go below it, so at a 215px card it is still 819 wide and scrolls inside its own scroller — and the
chrome was measuring the cells' real rectangles, all of them behind the clip. `traceExtent` now clips
what a container marked to the card before placing anything against it. Probe: table 819 in a card of
674, handle at 674.

**And the cells stopped wrapping.** Reported the same day: narrowing a table left its text cut off
rather than reflowed. The wrapping was happening; the _height_ was not following it. A cell's
`<textarea>` is measured and given an explicit height, and that ran on mount and on input and at no
other moment — so a column dragged narrower kept the height it needed when it was wide and
`overflow: hidden` ate the lines that appeared underneath. A `ResizeObserver` on the field's **width**
(never its height, which is the change it makes itself) re-measures. `field-sizing: content` is on the
element and would do this alone, in Chromium; the measurement stays for everywhere else.

A note for the next session, because it cost twenty minutes twice: **the sample tables carry column
shares once a probe has dragged one**, and every measurement of "the natural column widths" is wrong
until they are cleared. `scratchpad/clearcols.mjs <documentId>` does it. 114/312/327 and 114/113/417
are the two tables in "The container model" at rest.

**And the ⋯ button and the caption stopped agreeing.** Reported the same day: hovering the ⋯ made the
caption slide back to its full width, "pretending the three dots menu is no longer there" — and the
title then ran under the button. The button is a **sibling of the card**, not a child of it, so
pointing at the ⋯ takes the pointer off the card; the button stayed up through its own `:hover`, and
the caption's room did not, because the caption is inside a shadow root and `:host(:hover)` is the
only question a stylesheet in there can ask about the world outside it. The one place in the gesture
where the room is definitely needed was the one place it was given back.

The state is now a custom property rather than a selector each side reproduces.
`--cm-note-embed-menu-shown` is declared on `.cm-note-embed-block`, set to 1 by one rule listing every
way the chrome is up — the card hovered, the ⋯ hovered or focused, the resize handle hovered, the card
selected — and read by the button as its opacity and by the shadow root as how much of the strip to
yield. Custom properties inherit through a shadow boundary, which is what carries it across; the
declared default on the wrapper is what stops a hovered card making the cards _inside_ it leave room
for a button belonging to something else. Probe `scratchpad/dots.mjs`, 9/9, and it fails 3 of those
with the old rule put back — measured, the title's right edge at 1344 against a button starting at 1324.

**Pre-existing at `861e810`, not from this work:** `e2e/plugins.spec.ts › serves plugin assets from
the service worker on a second load` fails, and it fails identically with the change stashed. It is
not the stale-manifest trap this time — it still fails against a freshly built and freshly synced
instance. The reloaded page asks for the plugin entries with Vite's `?import` suffix
(`…/assets/index-CbVocTIR.js?import`), which is a different cache key from the one the first load
stored, so `cache.match(request)` misses and the bundle comes off the wire. Everything else in the
gate is green: build, `lint:check`, `format:check` and the unit suite, and the other 59 e2e specs.

### Four things asked for from screen (2026-08-17)

**A citation embed stays prose, and stops being unreachable.** A `literature` source embedded in a
page keeps `embedChrome: "none"` — it is a line of a bibliography and a border round it would say
"a different container" where the point is that it belongs to the sentence quoting it. What it did not
keep is being the one embed in the product you could not click: every card has a caption strip that
opens what it names, and a citation has no caption. It opens through the shell's one door now, on the
citation itself; the DOI link beside it still goes to the publisher, which is why they are two targets.

**And its chrome came to meet it.** `CitationEmbed` marked no extent, so the host had only the card to
aim at — and for a chrome-less `page`-width embed the card is the whole column. The ⋯ button therefore
sat 900px from the two lines it belonged to (measured: citation ending at 807, button at 1324), and the
drag handle was the 1.9rem a _caption strip_ wants beside a 21px line, hanging into the paragraph
below. `data-note-embed-extent` on a `w-fit` box fixes the first (button now at 813, six pixels off the
text). The second is fixed in the host, generally: `alignGripToFirstRow` falls back to the **drawn**
box's top and height, capped at the old 1.9rem, so every card's grip stays exactly where it was — a
card is always taller than the cap — and only something shorter than a caption strip can change the
answer.

**The sidebar's expander is everything left of the title.** It was the 16px chevron, in a 32px row,
with the row's padding and the gap either side of it belonging to "open this container" — so a click
two pixels above the chevron opened a tab instead of expanding, which is the wrong half of the split
and the expensive one. The button carries a transparent `::before` reaching to the row's own edge, the
full height of the row, and right to where the text begins; it moves with the button, so it covers the
glyph in both the badge and the column state. The title is still the row.

**A chat composer resizes while it is still empty.** Reported: dragging the box larger did nothing
until you clicked into it, and then it jumped to the size asked for a minute earlier. A room nobody has
typed in has no editor — the box is a placeholder button, and `--note-composer-min` is read by the
editor's _scroller_, which is not there. Standing in for the editor means standing in for its height.
Measured with the old markup: 41px, dragged, still 41px, then 208px the moment it was clicked. With the
fix: 41 → 208 under the drag, and unchanged by the click.

Probe `scratchpad/three.mjs`, 14/14, each of the four checked against a measurement of the old
behaviour. Two notes for whoever runs it next: `page.goto` is a **full** navigation and runs nobody's
`onBeforeUnmount`, so leaving a room that way does not drop the empty draft the probe made — it clears
them through the API instead, and a `DELETE` with a `content-type` and no body is a 400. And the
viewport is 1400 tall on purpose: the citation is a thousand pixels down that document, and scrolling
to it can take the widget out of the DOM between measuring it and clicking it.

### A section opened on its own, and a room that opens at the end (2026-08-17)

**A `rocketchat-group` opened as a tab is its rooms, without the fold-away heading.** That heading
separates one group of rooms from the _next_ one and folds this one away to bring the next one nearer.
Opened alone there is no next one: it labelled the only thing on screen — with the tab above already
carrying that name — and its one control folded the view into an empty rail with a title on it.

**And a room opens at its newest message, and stays there while it fills in.** Reported, and the worst
of the two: a chat client that opens in the middle of last week. The transcript scrolled to the bottom
once, on the tick after the messages rendered, and a message is not finished when it is in the DOM —
an attachment loads, a picture decodes, an embedded container is mounted through the platform two async
hops away. Measured on a DM with eleven embeds: it settled **1283px short** and stayed there.

The intent is kept now rather than the position, and a `ResizeObserver` on a **reel** — one element
wrapping everything in the scroller, because an observer on the scroller reports the pane, which does
not change when a picture inside it doubles — re-applies it on every change of height. Two things this
had to get right:

- **`onScroll` must not ask "am I at the bottom now".** Every move of the scroller fires the same
  event, and ours is delivered a frame later, by which time the next embed has grown the transcript
  underneath it — so the handler answered _no_ about a scroll whose whole purpose was to go there, and
  dropped the pin on the first thing that loaded. It was 292px short at 400ms and 1095px short by the
  end, without a reader gesture in it. Only scrolling **up** gives up the pin now (`seenTop`), because
  pinning only ever moves the scroller down and content growing does not move it at all.
- **The reader still wins.** Scrolled up 600px, the transcript stays there while the rest arrives —
  which is the rule this always had and the reason it is a pin and not a `scrollIntoView`.

Probe `scratchpad/chat.mjs`, 9/9, both halves checked against the old build: a lone "▸ Direct messages"
heading over its own three rooms, and 1283px below the end. One note for the next session: **a tab that
is not in front keeps its view mounted and laid out** — same box, same `getClientRects()`, hidden by
the visibility property — so a deep query for "the rail" or "the transcript" finds whichever tab was
opened first. `checkVisibility({ visibilityProperty: true })` is what tells them apart, and without it
this probe cheerfully measured the wrong pane and reported a fix as broken.

**And it comes back down again.** Reported straight after: the empty box grows, but the smallest it can
be dragged to is taller than it was before anybody touched it. The floor in `composer-resize.ts` was a
flat **56px** under a comment claiming it was "one line and its padding" — it was fifteen more than
that. An empty chat box is `--chat-line`, 41.5px, so dragging down stopped at 58 and there was no way
back. It only became visible when the empty box became draggable at all, because with an editor in it
the box is usually taller than 56 anyway.

The floor is that measurement now, derived from the one place that decides it: a composer's text is
`min-block-size: 1.5rem` inside `0.45rem` of padding, so one line is **2.4rem**, read against the root
font size rather than written as a pixel count. The same drag also used to _start_ from the floor when
there was no editor to measure — so the first pixel of movement jumped an empty box from 41.5 to 56, and
`41.5 → 258` on a 200px drag. It measures the placeholder now
(`[data-slot=composer-placeholder]`), and the same drag is `41.5 → 241.5 → 41.5`.

Probe `scratchpad/composer.mjs`, 5/5, checked against the old build (`41.5 → 258 → 58`).

**Then a scrollbar appeared at the floor.** Reported immediately after, and it was the floor being a
_pixel_ wrong rather than fifteen: 2.4rem is `.cm-content`'s **declared** `min-block-size` plus its
padding, and what is actually drawn is the line-height, which is a shade taller — 39.48px against a
38.4px clamp. An empty box at the floor was therefore a scroller overflowing by one pixel, which draws
a scrollbar beside a single empty line. Only with an editor in it: the placeholder has no `max` on it
and its content simply wins.

The last pixel is no longer predicted in script. `--note-composer-line` holds the rendered height where
it is written (`calc(0.95rem * 1.65 + 0.9rem)`) and `.cm-scroller`'s `max-block-size` is
`max(var(--note-composer-max, 12rem), var(--note-composer-line))` — it refuses to clamp below one line
whatever was dragged. `composer.mjs` now checks for anything scrolling inside the composer, empty and
with an editor in it, and is 8/8.

### ↑ in an empty chat box corrects the last thing you said (2026-08-17)

Asked for, and the convention every chat client shares. It is the **only** way to reach an edit here:
there is no pencil on the message, because the box you type in is where you type, and a second editor
opening inside the transcript is a second place for the same sentence to live.

- **The server decides whether it is on offer, and it is asked in advance.** `Message_AllowEditing` and
  `Message_AllowEditing_BlockEditInMinutes` are read from `settings.public` and mirrored onto the
  server container, because the browser cannot ask a host it is not allowed to talk to (D4). `editable()`
  is a pure function of the message, the policy, this account's handle and `now` — and `now` is read at
  the keystroke, which is why the offer is handed to the composer as a _function_ rather than a value.
  A value would have been computed while the window was open and gone on saying yes after it closed.
- **The service is the writer.** `edit` is called on the _message_, so the platform's permission check
  is about that container, exactly as `react` is. RocketChat checks again — its clock is the one that
  counts — and a refusal is shown with the correction still in the box, because the usual reason for
  one is the window closing while it was being typed.
- **The draft is reused**, so `/table`, embeds, drops, undo and the resize all keep working. What
  changes is where Enter sends it.

Four things this turned up, all of which cost a probe run before they were understood:

1. **`settings.public?query={…}` is accepted and ignored** by a 7.x server — it answered with the first
   fifty settings alphabetically, none of them the two asked for, which reads as "editing is
   unrestricted". `_id=a,b` is the filter it honours.
2. **`completionStatus` has three answers and only one of them is "a menu is open".** `sendOnEnter`
   treated `"pending"` — a source still computing, nothing drawn — the same as `"active"`, and every
   completion source runs on every keystroke. So **a message typed at speed and sent with no pause
   simply did not go**: measured, nothing sent when Return followed the last letter immediately, sent
   when it came 100ms later. Pre-existing, unreported, and it looks exactly like a flaky server.
3. **The composer's text now travels with the keystroke.** It read the CRDT, which the editor writes to
   a beat later — a second way for the same race to bite. `view.state` is the authority at the moment
   Enter is pressed.
4. **A splice into the draft does not reach the editor.** The binding treats a change made by this peer
   as one it made itself and does not apply it back, so the document held the recalled message and the
   box on screen stayed empty — and Enter then rewrote the message to whatever had been typed after the
   blank. Measured: draft document `"recall me please"`, box `""`. The editor is rebuilt from the
   document (`:key`) on the three deliberate whole-text replacements, and the caret is restored _after_
   that render — focusing the outgoing editor left focus on nothing, and the Escape that leaves a
   correction then went to the document instead of the box.

Probe `scratchpad/correct.mjs`, 13/13, against the real dev RocketChat: it posts, recalls, cancels,
corrects, and checks upstream that the same message id now carries the new text with `editedAt` set and
that no second message was posted. It also flips `Message_AllowEditing` off to prove the policy is
honoured, and puts both settings back in a `finally`. The **clock** is `test/editing.test.ts` — a
window takes minutes to close, which is not a thing to wait for in a browser.

## The correction, dressed (`043f55f`)

The line above the box is now **"Correcting · Esc to cancel"**, right-aligned, and the message it is
aimed at is highlighted in the transcript (`data-correcting` on `MessageRow`, a `--primary` tint with an
inset bar). Those two go together: the highlight is what says _which_ message, so the words do not have
to, and in a busy room the last thing you said is several lines up — a rewrite aimed at the wrong line
is the failure this feature has. The composer emits `correcting` from one `watch` on its own state, so
every way in and out of a correction — ↑, Escape, the save, leaving the room — puts the light out.

**The line is inside the reservation** (ADR 0016/0017), which is why `ref="box"` moved up a level to a
wrapper around both rows. The shell's agent button clears what a pane reserves and sits just above it,
so a line drawn _outside_ the reservation is a line the button lands on top of — and this one is
right-aligned, in the corner the button wants. Measured with the reservation left on the row alone:
button 883–927 against a line at 924–942, straight through it. With the wrapper it climbs the 23px the
box grew, and the `ResizeObserver` already watching the reservation catches the line appearing and
going away for free.

Probe `scratchpad/banner.mjs`, 12/12, and it counter-tests: with `ref="box"` put back on the row the
three button assertions fail and the other nine still pass, which is the only way to know the probe is
measuring the reservation rather than the weather.

## A picture loading gave up the end of the room (`cfd3897`)

Reported twice, and the second report is what got it. Opening a chat with a screenshot in it landed
hundreds of pixels above the newest message and stayed there.

`MessageBody` emits `shown` when an image's `load` fires; the conversation answered it with
`stickToBottom()`, whose first line was `pinned.value = force || atBottom()`. A picture that has just
loaded is a picture that has just made the transcript taller — so `atBottom()` at that instant is
**false**, and the event that fired _because_ the transcript grew was the event that decided we were no
longer at the end. Nothing could put it back afterwards: the reel's `ResizeObserver` only re-pins
something still pinned.

`stickToBottom` may now raise the pin and never lower it. Giving it up belongs to the reader alone, in
`onScroll`, which is what the comment above it always claimed.

Why five earlier probes missed it: every room in the fixture that has embeds has **container** embeds,
which mount through `ctx.ui.embed` and never emit `shown`. `scratchpad/picture.mjs` uploads a 1400×900
PNG to the DM through RocketChat's own API, waits for the mirror, opens the room and samples for 24
seconds — 733px short and unmoving before the change, 0px from the first sample after it — then deletes
the message it posted. `scratchpad/scrollwatch.mjs` and `scratchpad/railpin.mjs` are the diagnostics
that ruled out the paths it is _not_ (a cold open, and clicking through all eleven rooms in the rail).

## A right-click menu on a message (`cc47cb8`)

Edit, Reply in a thread, Copy the text. It is **the editor's own menu** (`openMenu`, now exported from
`editor-document`), not a new one: the box at the bottom of the room is that editor, its stylesheet is
already in this shadow root, and it is the only menu that has already solved the `composedPath`
dismissal problem every menu inside a shadow root has.

- `Composer.startCorrection(containerId)` is the mechanism now, and ↑ is one of its two callers. It
  makes the draft if there is none and **stashes** whatever was in the box, handing it back on Escape
  or after the correction saves. ↑ never needed that — it is only offered on an empty box — but the
  menu can interrupt a half-written message.
- Edit appears only on your own messages and is greyed once the server's window has closed, with the
  clock read at the click.
- The conversation now reloads when the **server** container changes as well as the room. It holds the
  editing policy, and an open conversation went on offering Edit indefinitely after an administrator
  turned editing off. Found by the probe, not by reading.

`scratchpad/menu.mjs`, 14/14: posts two messages and corrects the **first**, then checks upstream that
the older one carries the edit and the newer one is untouched; that somebody else's message is offered
no Edit at all (asked in `#general`, where somebody else has actually spoken); that turning
`Message_AllowEditing` off greys the item without a reload; and that a correction started mid-sentence
gives the sentence back on Escape.

## Quoting, the hover bar, and picking a reaction

Three things, one commit each, all verified against the running dev RocketChat by
`scratchpad/actions.mjs` (14/14).

**A quote is an embed** — ADR 0032. Inbound, the mirror rewrites a quote link into
`!embed[<message container>]{mode=embed}`; outbound, the composer turns an embedded `rocketchat-message`
back into the link, _before_ the embed renderer would have made a picture of it. Facts about RocketChat
that were measured rather than read, all three load-bearing: a quote is a link with a blank label; the
server only expands it when the link is built on its own `Site_Url` (the same link against `127.0.0.1`
where the setting said `localhost` posted as a plain link); the path is ignored entirely. `Site_Url` is
therefore mirrored onto the server container beside the editing policy, in the same settings read.

**The hover bar** rides the top right corner of a message, the way RocketChat's own client does: react,
quote, reply in a thread, edit (only when the server would still take it), and ⋯ for the same menu the
right-click opens. There is one list of what may be done to a message, not two.

**A reaction can now be _added_**, not only joined. The palette offers the shortcodes `ReactionMark` has
a drawing for, because everything else arrives as a word — a picker whose choices mostly render as
"sob" would be a picker that lies about what it does. Reactions from other clients still show whatever
they are.

Two bugs found on the way, both older than this work:

1. **A container put into the composer never reached the box.** `accept()` splices into the draft and
   the editor's binding takes a change made by this peer for its own, so the document held
   `!embed[…]{mode=embed}` while the composer showed "Write a message…" — measured exactly like that.
   Every way in has this shape: a drop from the sidebar, a drop on the transcript, and now quoting.
   Fixed the same way the recall path was, by rebuilding the editor from the document.
2. The pencil on the hover bar needs `editable()` to expire **on the screen**, not only in the answer
   given at the keystroke, so the conversation now holds a fifteen-second clock. The menu and the click
   still read the real one.

## A drawing no longer flashes into place (`excalidraw`)

Reported as "a really weird flash of unstyled whatever, which is not even static" when opening a chat
with drawings in it. Filmed, frame by frame (`scratchpad/chatflash.mjs`, `scratchpad/drawflash.mjs`):
what happens is that a `DrawingPreview` has **no content at all** for about a second — the Excalidraw
bundle is a dynamic import, the pictures on the canvas are blobs, and the SVG export comes after both —
so the card collapses to a bar of chrome with nothing under it, and then jumps to its full height. A
room with several of them opens as a stack of empty boxes popping one after another, shoving the
conversation each time.

The scene knows how big it is: every element carries its own position and size, so the union of them is
the box the picture will have. `sceneBounds()` (pure, in `scene.ts`, six unit tests) is read _before_
the expensive part and put on the frame as an `aspect-ratio`, with a quiet fill while it waits. The
card is therefore the right size from the first paint and the drawing arrives into it.

Measured on a page with two drawings, sampled every 100ms from the first paint: first-seen height 277
and 330 against final heights of 281 and 330 — 1.4% and 0%. With the reservation removed again, the
same probe reports 0 → 281 and 0 → 330, and catches the collapsed card. `scratchpad/drawing.mjs`, 3/3.

The 1.4% is the difference between the scene's own bounds and what `exportToSvg` measures, which
includes stroke geometry. Not worth chasing: four pixels on a card that is about to be replaced by the
picture itself.

**Still open, same shape, other plugins.** A PDF embedded in a message shows "Loading…" in a collapsed
card, and a quoted message shows an empty bar, for the same reason: neither reserves the space it is
about to need. Each is its own plugin's fix.

## An embed reserves a card's worth of space while it is mounting

The other half of the flash, one level up from any plugin. Mounting an embed is asynchronous — the
container's type is looked up, the plugin's bundle fetched, its component mounted — and until that
lands the element is empty and therefore nothing tall, so the card around it is a title bar with a
hairline under it that then jumps to whatever arrives.

`ui.embed` marks the element `data-note-embed-loading` while it is on its way and clears it on every
path out (mounted, refused, unplaceable); `editor-document/style.css` gives it `2.5rem` and a quiet
fill while it is there.

**Only cards.** A reference is a badge in a sentence, and a chrome-less embed is whatever its type drew
— a citation is a line of text. Reserving for either would be a hole that _shrinks_ when the content
lands, and content moving up under a reader is worse than content growing down. It also does not guess
the final height: only the container knows that, and it is not there yet. What it buys is a card that
looks like a card from the first paint, and one small step instead of the whole height of the thing.

Measured on a page with a paper, a chat message and a drawing embedded (`scratchpad/skeleton.mjs`,
2/2): every card is 40px in the first sample instead of 0, and no sample catches one below 30px.

**Not done, deliberately** — the exact-size cases from the same conversation: image dimensions stored
on the blob at upload (which would fix chat pictures at the source, and with them a whole class of
scroll-pin problem) and any plugin that could reserve from what it already knows. A PDF's first page
and a quoted message's height are _not_ knowable in advance, and guessing them would trade a flash for
a wrong box.

## Reactions are emoji now, and the picker is a picker

Three reports, one commit.

**Any emoji, searchable, in sections.** The first picker offered thirteen line drawings — the ones
`ReactionMark` had a picture for — which is thirteen things to say in a product where the other end can
say thousands. `src/emoji.ts` is a table of 162 across eight sections with keywords beside each, and
**every name in it has been posted to a real RocketChat and accepted**: `scratchpad/emojicheck.mjs`
reacts with each in turn and reports refusals. Four were wrong on the first run — `:melting_face:`,
`:crossed_fingers:`, `:moon:`, `:car:` — which is exactly the sort of thing that would otherwise have
shipped as "reactions sometimes silently do nothing".

**Whether to draw a character is asked per emoji, not per machine.** A system with no emoji font shows
empty boxes, which is what the original line drawings were avoiding, and the first attempt at detecting
that asked once with one probe glyph — and got it wrong on this very box, which draws `😀` and has
nothing for `👍`. Each glyph is now painted on a canvas and compared against a permanently unassigned
codepoint; identical means it is the box. Where a glyph is missing the picker spells the name instead,
and the transcript falls back to the drawing and then the name, as it always did. **This machine has
twenty-two fonts and no emoji font**, so probe screenshots show a mix; a normal desktop shows emoji.

**The palette is anchored by its own edge.** It used to place itself at `pointer − height − gap`, which
means measuring itself on mount — and a flex-wrapped grid measures one height before its final layout
and another after, so it settled 66px adrift, reading as a panel floating in the middle of nothing. It
now anchors `bottom` (or `top`, flipping when there is no room) and `right`: no measurement, nothing to
be stale. Measured 8px from the button that opened it.

**The quote icon** was lucide's `quote` — two open hooks, which at 15px read as "55", exactly as
reported. Rendered side by side at 64/24/15px (`scratchpad/icon.mjs`) and replaced with a filled pair
of speech marks; `icons.ts` grew a `FILLED` set, since one filled icon among line drawings is worth
naming rather than hiding in the path data.

### …and its scrollbar is the platform's again

Reported as "the popup does not seem to use the custom scrollbar", and it was one belt-and-braces rule
doing exactly the harm this repo's own stylesheets warn about. The picker's scroller carried

```css
.chat-emoji-scroll {
  scrollbar-width: thin;
  scrollbar-color: var(--border) transparent;
}
```

added "to be sure" — and **Chromium ignores `::-webkit-scrollbar` styling on any element that declares
a standard scrollbar property**, so that rule switched off the restatement at the top of `style.css`
that was already dressing the element. The fix is to delete it: the picker sits inside
`.chat-conversation`, which those rules already reach. A sweep of every stylesheet in the repo found no
other unguarded declaration — the rest are all inside the `@supports not selector(::-webkit-scrollbar)`
block, which is where they belong.

**Verified at the CSS level, not by looking, because looking is impossible here.** Headless Chromium on
this box draws no scrollbar at all: a standalone page with an explicit `::-webkit-scrollbar { width:
10px }` reserves a zero-pixel gutter and leaves those pixels untouched, with or without
`--disable-features=OverlayScrollbar`. Any probe built on a drawn bar would pass either way. So
`scratchpad/emojibar.mjs` (6/6) walks the shadow root's adopted stylesheets instead and asks the two
questions that decide it: the picker's scroller is selected by the same **9** scrollbar rules as the
transcript beside it, and it declares no standard scrollbar width of its own. Counter-tested by putting
the deleted declaration back at runtime — the computed `scrollbar-width` flips to `thin` while the same
9 rules still select the element, which is the disabling condition exactly.

## A quote of this room is a box you can press

Three reports about the quoting UI, and one of them was a miss from the session before.

**The caption strip is gone from a quote of the same room.** The shell draws a strip above a referenced
embed — icon, title, type, path — and for a message quoted in its own room that strip said the quote's
own first line (a message container's title _is_ its text), then the word "message", then the name of
the room the reader is sitting in. Thirty-one pixels of saying nothing three times. `UiApi.embed` grew
a `caption` option for it, deliberately _not_ a third value of `chrome`: the card is a frame and a
quote wants one as much as any embed, while the caption is a label and only earns its line when the
reader could not otherwise tell what they are looking at.

**Which left the card with nothing to press, because the strip was the only thing on it that opened
anything.** So the box itself is the way back now, as it is in RocketChat's own client: click it and
the transcript scrolls to the message, centred, lit for 1.6s so the eye can find which row it landed
on. The listener is attached by `MessageBody` to the element the renderer handed it — the only part of
an embed a host owns, everything below being a shadow root of its own — and a click on a control
_inside_ the quote is told apart by reading `composedPath()`, because a click three roots down arrives
retargeted onto the host and is otherwise indistinguishable from a click on the card. Without that,
opening a screenshot somebody quoted would scroll the transcript away from it. A quoted message that is
no longer among the loaded rows falls back to the shell's one door and opens as a tab.

The rule is "a message from **this** room", not "a message": every other embed keeps its caption, which
is the counter-test `scratchpad/quoteui.mjs` (14/14) runs in the same room — a message carrying an
exported drawing embeds a container too, and those three cards still have their strip.

**The avatar alignment was real.** Reported as "maybe I'm crazy, but I have the feeling the profile
picture alignment is a bit different in the embed", and it was, by 5.4px: the speaker's name sat 0.8px
_above_ the top of the face in an ordinary row and 4.6px _below_ it in the embedded copy. The cause was
the `in <room>` button in `MessageView`'s header, which carried a top margin copied from the thread
button that sits on its own line — on an `items-baseline` row a taller item drags the shared baseline
down and takes the name with it. Margin removed; measured at −0.8px and −0.2px afterwards.

**And the quote icon in the hover bar was still the old one.** The previous session replaced lucide's
`quote` — two open hooks, which at 15px read as "55" — in `icons.ts`, which is what the right-click
menu draws from. The hover action bar has its own inline copy of the shape and kept the hooks, so the
icon actually on screen while somebody is quoting never changed. It draws the filled marks now.

**Not done:** the `in Nik` link inside a quote of the room called Nik is still there, and is still
redundant. Suppressing it would mean telling the embedded plugin _why_ it is being embedded, and there
is no channel for that on purpose — a plugin is isolated from its host. It is a word, not a bar, and it
is no longer moving anything.

## Four things about embeds in a document

Reported together, and they turned out to touch three different layers.

**Enter on a selected card now opens the line under it.** The keystroke had no handler at all, so it
reached the default keymap, which knows nothing about `selectedEmbedField` and acted on the caret
`park` leaves beside the card. In the middle of a document that split the line _below_ the card and
left the blank line above the caret; when the card was the last line the caret is parked at the _end
of the line before it_, so Enter opened a line **above** the card. One gesture, two wrong answers.
`embed-select.ts` takes the key at `Prec.high` now, inserts one newline at `line.to`, and lands the
caret on it. Three unit tests, counter-tested by putting the keymap entry back the way it was — the
two that matter fail.

**The margins of the page accept a drop.** `containerDrop` was a bare `EditorView.domEventHandlers`,
and CodeMirror registers those on `contentDOM` — which this editor caps at the measure
(`max-width: min(--note-measure, 100% - 3rem)`) so prose stays readable. In a wide pane that leaves
~145px of scroller down each side which is visibly the page and was not a target: `dragover` was never
preventDefaulted, the pointer said no, and letting go did nothing, because `EditorPane` had already
decided the middle of a pane showing a document belongs to the document. A `ViewPlugin` now listens on
`scrollDOM` for events that did not come from inside the content. Bubble phase deliberately:
`block-drag.ts` listens on the same element with `capture` and stops propagation while an in-page block
drag is in the air, so a section dragged across the margin still reorders instead of embedding itself.
Measured with `scratchpad/dragprobe.mjs` at three x positions — content, left margin, right margin —
before (1 / 0 / 0 embeds inserted) and after (1 / 1 / 1). Note that the outer ~95px of each margin is
still the pane's split band, by design.

**An embedded picture stops rounding its own corners.** The card the shell draws around an embed is
already `border-radius: var(--radius)` with `overflow: hidden`, and it carries the caption strip above
the picture — so `FileView`'s own `rounded-lg` on the `<img>` cut two notches out of the top corners
with the card's background showing through them, right under the strip, and rounded the bottom two a
second time at a slightly different radius. The rounding is kept in `full` mode, where the picture lies
on a pane and the edge is its own. Measured: image radius `0px` against the card's `10px`, flush with
the card's inner edge and filling its width; `full` mode still reports `10px`.

**Marking a file safe now reaches every copy of it on screen.** The safety flag lives on the blob row,
not on a container, so nothing on the sync channel carries it and a view that had fetched the row held
that answer for ever: vouching for a picture in its own pane left the card in the document that embeds
it still showing "This file has not been marked safe". `ShellEventMap` grew `blob.safetyChanged`, the
shell's `blobApi.setSafety` emits it after the platform agrees, and `FileView` matches on the **blob**
— two containers sharing one upload are one judgement. Verified in a split with both panes live, and
counter-tested by deleting the emit: the card stays gated. Worth knowing that the tab-switch version of
the same test passes either way, because a pane rebuilds an instance it has pushed out of its live
window — the split is the honest probe.

**Answering "does this exist elsewhere?": no, and for a dull reason.** `blob.safety` is read in exactly
one component in the whole client, `FileView` — a mail attachment, a chat attachment, a wiki media file
and a folder listing are all that view in `embed` or `sidebar` mode — so the one subscription covers
every place an unsafe file appears.

**Noticed on the way, not fixed:** `ContainerTypeImpl.actions` (the frontend kind, with `run(ctx)`) is
declared in `plugin-api` and implemented by the file plugin as `file.markSafe`, and **nothing in the
shell renders it**. The sidebar's context menu draws the _manifest_ actions (ADR 0023), which are RPCs
to a plugin service, and the file manifest declares none. So that action is unreachable; the reachable
way to vouch for a file is the button in its own pane.

**Pre-existing failure, unrelated:** `e2e/plugins.spec.ts › serves plugin assets from the service
worker on a second load` fails against this dev stack, reporting two `dev.note.literature` chunks whose
URLs double the `assets/` segment. It fails identically with the working tree stashed at `0021d9f`,
before and after `plugins:sync`. See the note in the memory about long-running `serve-plugins.mjs`.

## The blank line beside a card

A key that plainly meant something did nothing. Backspace and Delete select a neighbouring card
instead of removing it on the first press — the two-step exists so that a table with a page of content
in it cannot vanish under a held key — but the caret is very often on a **blank** line beside the card,
because that is what Enter after a card leaves and what dropping a container into a paragraph leaves.
There the first press had something obvious to do, and refused: the empty row stayed, the press looked
like nothing had happened, and the second press looked like nothing again because by then the card was
already selected. The row was still there afterwards, too.

`selectNeighbour` now hands a blank line to `closeBlankLine`, which takes the newline on the side the
key points at and selects the card in the **same transaction** — so it is one undo, and the offer the
next press makes is the same one as everywhere else here: now the card. The promise that a destructive
key never removes a container on its first press is intact, because what the first press removed was an
empty line. Six tests, and the browser measured both directions: `Above / [CARD] / "" / Below` with the
caret on the blank line becomes `Above / [CARD selected] / Below` for Backspace, and the mirror of it
for Delete. Counter-tested by taking the branch out and rebuilding — the blank line survives both keys,
which is the reported bug.

## Signing in to a wiki is a setting now

`wiki.example.org` is behind PluggableAuth and denies anonymous API reads, so the
MediaWiki plugin could not read it at all: it had one idea of a credential (a username and a password
through `action=login`) and that wiki has no password a program can send. Measured against it —
`action=clientlogin` with a username and password answers `status: REDIRECT` to the university's own
provider, and its `meta=authmanagerinfo` lists no `PasswordAuthenticationRequest` at all.

A site now declares `auth`: `none`, `botPassword`, `password` or `oauth2`, and the account dialog
shows the credentials that choice needs and no others (ADR 0033, two new `x-note-` annotations in
`lib/json-schema-form.ts`). RocketChat gained the same shape — `password` or `token`, the latter sent
as `/api/v1/login`'s `resume`, which is what its manifest had been promising since it was written and
never doing. Mail is deliberately unchanged; XOAUTH2 without the refresh half expires over lunch.

**For the SQA wiki specifically, a bot password is the only thing that will work.** Make one at
`Special:BotPasswords` while signed in through SSO, grant it Basic, and paste the whole `Name@appid`
into Username. The plugin's own error messages now say this, in the failure paths where somebody would
otherwise conclude they had mistyped their password.

Two things came out of it that were not the ask. `assert=user` now rides on every signed-in request:
without it a lapsed session reads as a wiki whose pages have all been deleted. And the wiki's settings
fingerprint now includes a digest of the stored secrets, because correcting a password left `config`
byte-for-byte identical and nothing happened for five minutes — indistinguishable from the correction
not working. RocketChat also stopped logging in twice for every first pass (`listRooms` opens with a
`Promise.all`, and both halves used to authenticate).

**Verified against real MediaWikis, not only fakes.** All four methods against the `mediawiki:1.43`
test container at `localhost:8082` (a bot password made with `maintenance/run.php createBotPassword`),
and every failure path against the SQA wiki itself. In the browser: the dialog swapping its credential
boxes per method, complaining only about the ones it is showing, and a bot password saved through it
— the wiki's own access log shows the token request, the `action=login` POST, and then the listing
carrying `assert=user`, seconds after the save rather than on the next five-minute pass.

## A chat server signed in with a token mirrored nothing

The `auth` setting above was the shape; this is the half of RocketChat that had never been asked to
live without a username. Three places read `config.username` as "who this account is", and a personal
access token leaves that box empty by design:

- **The mirror skipped the account entirely.** `readServer` gated on `!settings.url || !settings.username`
  and logged "not configured yet". What a person saw was a chat server sitting in the tree with nothing
  under it, no rooms, no error, and a credential that was in fact perfectly good. The gate is now
  `missingCredential(settings)` in `service/source.ts`, shared with the client's own pre-flight check
  so the two cannot drift, and it names which half is missing in the log line.
- **Nobody was "you".** `syncPeople` marked the self user by comparing usernames against that same
  config field, so a token account's People folder had no `self: true` on anybody — and did not contain
  the account holder at all.
- **↑ never offered a correction.** `editable()` refuses when `self` is empty, and `Conversation.vue`
  read `self` from the config box. Correct behaviour for a password account, dead for a token one.

The fix is that identity comes from the session: `ChatSource.whoami()`, which costs no request —
RocketChat returns the account's profile in the login response by both methods, so it is captured
alongside the auth token. The mirror writes it to the server container as `selfUsername` (in
`syncSettings`, guarded by the same "only when changed" rule the rest of that write has, because the
service listens to what it writes), and the browser reads `selfUsername` falling back to `username`
for a server whose mirror has not run since.

**Tested by putting both bugs back.** The two new cases in `test/mirror.test.ts` — a token server that
mirrors its rooms and messages, and one that resolves who it is — fail against the old gate and the
old `self` lookup, and pass against the new. `test/auth.test.ts` covers the handle coming out of the
login itself, with no second request behind it. Full suite: 1206 green.

**Not yet verified in a browser against a real server.** There is no RocketChat instance with a
personal access token in the development stack, so the dialog → mirror → ↑-correction path for a token
account is covered by tests and by reading, not by use.

## A security review of the access-control surface

A line-by-line read of every route, guard and hub, against the three things the deployment actually
has to hold: authentication enforced on the server, everything routed through it, and accounts
approved by an existing account. The instance is going onto a university network, where "an account"
means anyone on campus.

The architecture held. `AclService` really is the only place permission is decided, the 404-over-403
rule is applied consistently so container ids cannot be probed, no presigned URL exists anywhere,
and the token model, secret encryption and upload verification are all sound. Sixteen findings came
out of it; the eleven below are fixed, each with a regression test that fails against the old code.

**Bytes reachable without the guard** (`7d2a98a`). `receiveUpload` attached any blob id to any
container the caller could edit — so an id, which travels to anyone who could read the file at the
time, was a permanent copy that survived revocation. Deduplication trusted a digest rather than the
bytes. And an upload declaring `text/html` came back as a page on this origin, inline, same-site with
the refresh cookie and one fetch from an access token.

**Revocation that only looked like revocation** (`5c5fb0b`). Subscriptions were revalidated against
the container the ACL change landed on, so revoking a grant on a folder left every subscription to
the documents inside it streaming. Writes were re-checked on every frame, which is what made it easy
to miss.

**Names disclosed by a breadcrumb** (`4d1f0fb`). Search hits were filtered and their paths were not,
so sharing one container out of the middle of a tree handed over the name of every folder above it.

**Re-parenting as a sharing decision** (`7ab74c8`). `move` needed `edit`, and moving a container
changes who inherits it — a collaborator could carry a document into their own tree, where their own
grantees could read it. Also: the children cursor was an existence oracle for any container id on the
instance, and group grants were stored and enforced nowhere.

**An action costing what the caller says it costs** (`06e91d3`). The RPC route read `permission` from
the request body instead of from the manifest, so a member with `view` could invoke an action
declared `edit` and have it forwarded over the plugin's service token.

**Approval that ran one way** (`4722c41`). `disabled_at` was honoured everywhere and written nowhere:
no account listing, no role change, no session revocation, no way to withdraw an unredeemed
invitation. Now three admin routes and a settings pane.

**The second review pass** (this commit). Seven findings, two of them high.

- **The render token was scoped to one container in the path only.** The rule was "every uuid in the
  path must be the scoped one", which says nothing about a route carrying ids in the _query string_
  or none at all — so `/api/containers/contents?ids=…` returned the markdown of anything the user
  could read and `/api/search` searched all of it, from inside the one process that executes
  untrusted plugin code, with the token in that page's own query string. Now an allowlist: GET only,
  its own container, and three named metadata routes.
- **Three of the four plugin services fetched arbitrary URLs.** See ADR 0034. The mail service took
  them from the RPC payload; MediaWiki followed a URL the remote wiki named, carrying the wiki's
  credentials.
- **A socket outlived every revocation.** Authenticated once in its first frame and never again, so
  disabling an account left sync, presence, notifications and the agent running on whatever
  connections it already held, indefinitely. Now the heartbeat enforces the token's `exp` and
  `logoutAll` closes the sockets outright.
- **Service tokens were permanent and unaudited** — the widest credential in the system.
  `PLUGIN_SERVICE_TOKEN_TTL_DAYS` (0 = never, the default) and an audit line per service access.
- **`NODE_ENV` defaults to `development`**, which is what took `Secure` off both session cookies. The
  origin decides now, and an https origin refuses to boot in development.
- **Rate limiting was opt-in and covered six routes.** Global now (`API_RATE_LIMIT`), with the
  per-route overrides kept.
- **`/api/internal/render/*`** takes an operator's address allowlist as well as the shared secret.

Also fixed because it decided whether the rate-limit change was real: `trustProxy` is a hop count
from configuration (`TRUST_PROXY_HOPS`, default 0) rather than `true`, and the limiter keys on the
address _and_ a hash of the bearer credential, since `request.principal` is not set at `onRequest`.

### Still open, deliberately

- **TOTP can be verified but never enrolled.** No route writes `totp_secret`, so a password is the
  only credential on an endpoint the whole campus can reach.
- **No production deployment configuration exists.** `infra/` is the dev compose and nothing else: no
  TLS, no reverse proxy, `/api/internal/render/*` unsegmented, and `frame-ancestors` unset (a `<meta>`
  CSP cannot carry it).
- **Deduplication still discloses that a file exists** to anyone who can compute its digest — now
  only after they have proved they hold the bytes, which is the trade content-addressed storage makes.
- **Plugin code runs in the page's own realm** and is refetched from the plugin's origin every boot
  with no integrity pinning. Shadow DOM is not a security boundary; the CSP is the real control.
- **Render tokens travel in a URL query string**, so they reach history and any access log in the path.
- **DNS rebinding is not closed** by the outbound guard (ADR 0034): the name is resolved by the check
  and resolved again by `fetch`. Closing it needs a custom agent that dials the address already
  checked, at every call site.
- **The ten low-severity findings** from the review are unfixed and listed in the review artifact:
  the render token in a query string (above), an unvalidated agent `model` that bypasses `LLM_MODELS`,
  the RPC route leaking container existence before its ACL check, instance plugin settings readable by
  every member, no `frame-ancestors` in production, `redeemInvite` 500ing on a duplicate email, no
  storage quota by default, `probe` in the bootstrap list, and localStorage surviving sign-out.

---

## The agent's authority — audited and redesigned (2026-08-19)

An audit went through every plugin and every container type against `agent/tools.ts`.
The short version, and the reason the next session has a large block of work:

- **Six tools, all platform-generic, no plugin verb reachable from any of them.** The capability
  registry is browser code and the agent is server code, so all ten declared capabilities and eight
  container actions are unreachable. `capability.humanOnly` and per-type `agentSchema` are declared in
  the manifests and **read by no code at all**.
- **No approval path exists anywhere.** `ChatStep.state` is `running | done | error`; there is no
  state for _awaiting a person_ and no event that would carry the question.
- **Two claims in this file are wrong against the current code and are corrected here.** The mail
  section above says a mirrored mail body is "searchable, agent-readable and embeddable the moment it
  lands". It is embeddable. It is neither searchable nor agent-readable: `SearchService.body` handles
  `document`, `file` and `chat` and nothing else, and `read_container` routes every non-`document`
  type to that index row. Mail messages, wiki pages and RocketChat messages are **title-only**, in
  both the index and the agent, and no test covers it (`search.integration.test.ts` never indexes a
  mirrored type). M7's "a message body is findable through search" did not ship.

**All of the above is fixed; this section is kept as the record of what was wrong.** The design that
replaced it: **ADR 0035** (four risk classes; `auto`/`ask` modes on the chat; approval
fanned to every socket; pull-from-what-you-connected, never push), **ADR 0036** (`GET /api/containers/:id/text`
as the one door, with `container.toText` over `/rpc` for anything the platform does not own) and
**ADR 0037** (workflows as a typed graph over the same operation registry — proposed, so that what is
built now for the agent is the shape a runner can reuse).

`docs/agent/operations.md` is the per-container-type reference: every operation in the product, what
it actually does, and its class. It is the acceptance criterion for `PLAN.md` M10 items 1–5 and the
file to update when a plugin gains an action.

### `search.integration.test.ts` was flaky, and it was a real bug — **found and fixed**

Measured across three sessions on 2026-08-19, full `vitest run` against the shared development
database: **two failures in ten full-suite runs** (earlier samples: 1 in 3, 5 in 8 — the same
neighbourhood, and small samples). A different test fails each time — "finds every document containing
the word", "filters by subtree", "filters by container type", "stops at a container that breaks
inheritance", "returns the ancestor chain of each hit" — and the shape is always the same: **a hit
that should be there is missing, never an extra one.** It fails at an unchanged commit, so baseline
before blaming your own change.

**The previous entry here blamed `SearchService.sweep` reaching across suites. That is now doubtful.**
Running the whole `packages/server` package on its own — every integration suite that touches the
database, in parallel, including the one that installs and disables plugins — failed **0 times in
10**. Running search and plugins together failed 0 in 12. Only the full 90-file suite reproduces it,
which means the trigger is the _load_ of a saturated worker pool rather than interference between the
server suites, and the sweep's global scope is not the mechanism it looked like.

Two real bugs were found and fixed while chasing it, neither of which was the cause (the rate did not
move outside noise):

- **A repair job read a stale cache.** A loaded CRDT is kept in step by the sync bus; the sweep exists
  because a bus message may have been missed, so reading the cache to repair a row could rewrite it
  from a copy behind the database. `CrdtService.catchUp` now re-reads the update log above the
  watermark before every index.
- **A blank body was written for a type the instance could not resolve.** A container whose plugin is
  not installed here, or is disabled, fell through every branch of the projection door to its title —
  indistinguishable from "this type has no text" — and the row was stamped with the container's
  current timestamp, so it looked fresh, was wrong, and was never revisited. The projection now
  answers `source: "unknown"` and the indexer leaves the row alone. ADR 0036 promised this and it had
  not been implemented.

**Found on 2026-08-19 by doing what that paragraph said to do**: every `search_document` write and
every sweep pick was traced to a file, and the full suite was run until it failed. The trace names the
mechanism outright — four worker processes, one container, and this:

```
derived id=…5e92 len=0             ← a *second* instance, from a memo it took before the edit
derived id=…5e92 len=31 "…okapi…"  ← the suite's own instance, correct
wrote   id=…5e92 len=0             ← the blank lands first
wrote   id=…5e92 len=31            ← then the truth
derived id=…5e92 len=0             ← and the second instance answers 0 again, and again, and again
wrote   id=…5e92 len=0             ← last write wins. The document is now unfindable, permanently.
```

**`TextProjectionService` cached a leaf projection with no expiry, keyed on the container's own
`updatedAt`.** The reasoning in the comment was that a change bumps the key and the settle hook drops
the entry. A CRDT edit does neither: it writes to `crdt_update`, not to `container`, and the settle
hook belongs to whichever process received the edit. So an instance that had projected a document once
went on answering with the text it saw then for as long as it ran — and because `SearchService.index`
reads through that door and stamps the row with the container's timestamp, the blank it wrote **looked
current**, so no sweep ever came back to it.

Under one instance this is invisible. The suite runs one `buildApp` per test file, all sweeping the
same database, which is why it needed the full 90-file load and why every earlier diagnosis pointed at
the wrong thing. It is not a test artefact: two servers behind a load balancer is the ordinary
deployment, and the bus that would have told the second one is best-effort by design.

Three things changed, each with a test that fails without it (`projection.integration.test.ts` →
"a second instance, which heard nothing"):

- **The cache key names the state the answer came from.** `document@1` is keyed on the CRDT log
  position it was read at, and only that branch may live without an expiry. Everything else — a chat's
  messages, a listing, a file's extracted text, a composed answer — is keyed on a timestamp that does
  not move when the answer does, and now says so by expiring after a minute (`derivedTtlMs`, which was
  `composedTtlMs` and covered the plugin branch alone).
- **`projectForIndex` derives and never reads a memo.** Its row outlives the process that wrote it and
  is what every search answers from, so it is the one caller that pays for the truth.
- **`CrdtService.documentThrough`.** Keying the cache correctly was not enough: the _replica_ was
  stale too. `document()` answers with this process's copy, which is right for a peer relaying edits
  and wrong for anything deriving something durable. The projection now reads through to the log
  position it keyed on, which costs a comparison when there is nothing to fetch.

Measured the way the paragraph above demanded: **0 failures in 8 full-suite runs** after, against 2 in
10 before. The new projection test is the more sensitive detector — it failed 4 runs in 6 under load
with only the first two fixes in place, which is how the third was found.

### Two e2e flakes, and a container you had just made was not findable (2026-08-19)

Chasing the search flake above turned up two more, both real:

- **"serves plugin assets from the service worker on a second load"** failed about one run in three,
  naming a different plugin each time — usually a stylesheet reporting `transferSize: 0`, so it _was_
  served from the worker and simply was not in the list the assertion checked it against. The test
  read the cache first and the request log second. `sw.js` writes an asset into the cache before it
  hands the response over, so anything that has finished loading is already there; a plugin that
  loaded between the two reads appeared in one list and not the other. The reads are now in the order
  that makes the comparison sound. Nothing was loosened.

- **"walks by typing a path"** failed about one full run in nine and never on its own. Typing a path
  in the container picker is **a search at every segment**, and `SearchService.start` listened for
  `updated`, `moved` and `restored` — **not `created`**. Nothing else announces a new container: no
  CRDT settles when a folder is made, and its title is the whole of what would be indexed for it. So
  a folder somebody had just made became findable only when the bounded sweep reached it, and the
  sweep rides on the back of somebody else's edit — immediate on a busy instance, indefinite on a
  quiet one. It is a product bug, not a test bug: make a folder on an idle instance, search for it,
  and it is not there. `created` now schedules an index like every other change, with a server test
  (`search.integration.test.ts` → "makes a container findable as soon as it is created").

  Found by raising `indexDelay` to 20s, which turns that one-in-nine into every run — a much better
  way to interrogate a race than waiting for it. The spec also waits for its fixtures to be findable
  now (`waitUntilFindable` in `e2e/fixtures.ts`), because a 500ms debounce is still a debounce and the
  picker issues its query once per keystroke: retrying the expectation re-reads a list the server was
  never asked to recompute.

- **"forks a conversation into a chat of its own"** failed about one full run in eight, on a strict
  mode violation. A fork inherits its parent's title — both chats are called "echo the shared
  beginning", which is the whole reason the "forked from" notice exists — and the agent's own
  conversation moves into the group as the tab behind it. The locator filtered the tabs by that text
  and matched both. It had been passing by racing: the second tab's title arrives over the socket a
  moment later and the assertion usually got there first. Printing the tab labels after a wait shows
  two identical ones every time. The assertion now names the tab in front, and says there are two.

**After all of it:** `npm run check` green end to end, and 6 clean full `vitest` runs (1293 tests) and
8 clean full `playwright` runs (61 tests) besides. No known flake remains in either suite.

## M10 items 1–5, built (2026-08-19)

What changed, beyond what `PLAN.md` records:

- **`packages/server/src/agent/operations/`** replaces `agent/tools.ts`. Sixteen operations, each with
  a declared class, a JSON Schema for its arguments _and_ one for its result (nothing reads the result
  schema yet — ADR 0037's runner is what will, and it cannot be retrofitted once plugins depend on the
  wire). The registry is assembled per turn because three descriptions enumerate installed types,
  capabilities and actions.
- **`ApprovalService`** is keyed by **user**, not by chat, and the dialog is mounted in the shell. That
  is ADR 0037 item 6 and the one decision here that would have been expensive to undo.
- **`TextProjectionService`** is ADR 0036's door. A plugin service composing an answer spends depth and
  characters from a **ticket** whose contents it cannot see; a bound the callee reports is not a bound.
- **Three new plugin services** — calendar, table, excalidraw — each of which does nothing but answer
  `container.toText`. They need a token in `.env` (`CALENDAR_SERVICE_TOKEN`, `TABLE_SERVICE_TOKEN`,
  `DRAWING_SERVICE_TOKEN`) and `npm run dev` starts them optionally, like the four mirrors. Without a
  token those three types answer with their titles, exactly as before, and nothing else breaks.
- **`CALENDAR_TIMEZONE`** exists because a projection has no reader to ask: an event at 09:00 UTC was
  being reported as 11:00 because the container runs in Berlin.

**Verified in a browser, not only in tests.** The 1290 unit tests and 61 end-to-end tests were all
green while the timeline said "Created “Screenshot folder”" beside a dialog asking whether to create
it — and said it again after the answer was _no_. Screenshots of the approval dialog and the mode
menu, light and dark, are what caught both.

## Bundle packages stop declaring runtime dependencies (2026-08-19)

ADR 0038. `dependencies` in this repo now means one thing — what a Node process must resolve after
the build — so `@note/client`, `@note/ui`, `@note/editor-document` and every plugin's frontend half
declare theirs as devDependencies, and `@note/ui` declares vue and reka-ui as peers.

The reason it needed four packages rather than one: **npm computes `dev` once over the whole
workspace root, and every workspace is a production dependency of that root.** So vue sitting in
`@note/client`'s `dependencies` — which looks unremarkable for an application — made it unprunable
from the mail service's install. Splitting the plugin packages alone moved 3 MB; the whole change
took `npm ci --omit=dev --workspace=@note/plugin-mail` from 270 MB to 62 MB and the excalidraw
service from 237 MB to 39 MB.

If a service image ever looks fat again, that is the thing to check, and `npm ls <pkg> --omit=dev`
prints the offending edge directly.

`eslint.config.mjs` also gained `infra/docker/bootstrap/**/*.mjs`, which the previous commit left
failing `lint:check`.

Still open, and now measured: the browser bundles duplicate 4.9 MB of the 20.2 MB they ship —
CodeMirror in three plugins, `@codemirror/language-data`'s legacy modes in six, `@note/ui`'s wrappers
in all eleven. `@note/ui`'s barrel exists to be published on `__noteRuntime` (ADR 0004) and is not,
because `scripts/vite-note-plugin.mjs` builds its shims by importing a module in Node to read its
exports, and an SFC defeats that. That is the next decision, not this one.

## A plugin can ask for a container's icon (2026-08-20)

`ui.containerIcon(container)` on the plugin API returns the glyph the shell would draw, resolved
through the sidebar's chain — the container's own icon, this user's override for the type, then the
type's manifest default (`containerIconName` in `components/sidebar/icons.ts` is now the one copy of
that chain). It exists because the directory plugin's listing had been drawing two shapes of its own,
which made every calendar, mail account and wiki inside a folder look like a file.

It hands a **component** across the plugin boundary, which is new. That is safe for the same reason
`vue` is shared at all — one runtime in the page, ADR 0004 — and it is the only way to resolve a name
learned at runtime without a plugin bundling all ~1600 lucide icons.

Any other plugin that lists containers it does not own should use it. `EmbeddedContainer` still
resolves its caption icon with its own two-layer chain, so a user's per-type override does not reach
an embed's caption; that is a small inconsistency left alone deliberately, not a decision.

## A chat's messages are documents (2026-08-20)

ADR 0051. Every settled message — question and answer — is written into an ordinary `document`
container under its chat by `ChatMessageProjection`, and the document's id is recorded on the
`chat_message` row (`container_id`, migration 0022). The row is still the transcript; the document is
a one-way copy, written once and never reconciled, so editing the page does not rewrite history.

The first attempt was a derived `chat.message` type in the manner of `document.section`, and it was
the wrong shape: it needed a core view, a search rule, a text-projection branch and a drag that
behaved unlike every other row, all to be a worse document than `document`. If a future change wants
messages to be something other than pages, that is the trap to avoid re-entering.

**Tables are imported, not rendered.** A model answers with pipe syntax, which is an import format
here (ADR 0001) — so the window that asked the question converts it into a real `table` container
inside the message when the turn settles (`state/message-tables.ts`), through `table.fromCells` like
the document plugin's own importer. Two things to know if it ever looks like it does nothing: the
shell is not a rendered container instance, so a capability invoked through `shellCapabilities` **must
carry `containerId` in its arguments** or `invoke` throws; and the conversion takes a few seconds
(create a container, open its CRDT, fill it), so a probe that waits six seconds sees pipes and
concludes it is broken.

The transcript renders the _page_ rather than the message row (`state/message-documents.ts`, one
`getContents` for the conversation), which is what makes the imported table appear in the chat.

`npm run chat:backfill` writes the documents for conversations that predate this. It is idempotent.

**It costs a document per message**, so every chat turn now writes two containers, two CRDT documents
and the settle work behind them. The vitest suites are parallel over one Postgres and this shows: a
run occasionally fails a timing-sensitive test elsewhere (the approval sweep, the compaction test)
that passes standalone and on the next run. Nothing has been found wrong beyond load; it is worth
remembering before chasing one of those as a regression.

## Undo in a document is the repository's own binding now (2026-08-20)

`packages/editor-document/src/editor/crdt.ts` replaces `loro-codemirror`'s sync and undo plugins.
Only its **presence** plugin (`LoroEphemeralPlugin`) is still used, and that half is fine.

The reported symptom was that the caret lands in the wrong place after undo or redo. Two causes, and
the second is why the package could not simply be patched around:

- **Redo restored the undo's caret.** The position saved for a redo step was read out of the view
  _after_ the undo had already moved it, so redoing an insertion left the caret where the insertion
  had started rather than after what came back. That is what the e2e test catches in a browser:
  `one two! and a half three` instead of `one two and a half! three`.
- **Undo ran inside a `StateField.update`.** `loro-codemirror` handles undo as a `StateEffect`, so
  Loro applies the inverse operations while CodeMirror is computing its next state; Loro's subscriber
  fires synchronously and calls `view.dispatch` from inside that. A transaction opened inside another
  transaction is not a thing CodeMirror defines. In jsdom it drops the undo's text changes and then
  corrupts the view (`Cannot destructure property 'tile'`); in Chromium it happens to survive.

The binding therefore runs the operation from a **command**, collects the diff Loro produces rather
than dispatching it, and puts the changes and the restored selection into the editor as **one**
transaction — which is also the only arrangement where the caret can be right, because a selection
dispatched after the changes has already been mapped through them.

Caret positions are Loro `Cursor`s, not offsets, so an undo still lands correctly after a colleague
has typed above you. When the CRDT cannot resolve one, the caret is derived from the change itself
(end of what was written, start of what was taken away).

**It applies everywhere a document is edited**, because every CRDT-backed editor in the product is
the same `NoteEditor` with a `:doc` — the document plugin, the mail draft, the RocketChat composer.
The agent's composer has no container behind it and keeps CodeMirror's own history.

`packages/editor-document/test/crdt.test.ts` is the unit half (6 tests, jsdom); putting
`loro-codemirror`'s plugins back fails 4 of them. `e2e/documents.spec.ts` is the browser half, and it
asserts the caret by typing the next character rather than by measuring anything.

## Ctrl-Z on the workflow canvas (2026-08-20)

`useWorkflowGraph` owns a Loro `UndoManager` per open document and exposes `undo()`/`redo()`;
`WorkflowView` binds Ctrl-Z, Ctrl-Y and Ctrl-Shift-Z on its own root, which is focusable and takes
focus when the canvas is clicked. Per-view rather than a shell binding, because two workflows can be
open in two panes and the one that gives a change back has to be the one being looked at. A field is
left alone: while somebody is typing a prompt, Ctrl-Z is the browser's.

**How much one press takes back is decided per write.** Loro compares the times of two commits
against the merge interval as it stands when the second is pushed, so `write()` sets it each time: 0
for a gesture (a box dropped, a wire drawn, a step added), 1000 for typing (a prompt, a label). Two
steps added in the same second are two things a person did; a prompt typed letter by letter is one.

A drag now writes through `arrange` — a multi-box drag was several writes, so it was several presses
of Ctrl-Z to take back one gesture. `move` is gone; there was no other caller.

There are **no buttons**. A canvas is direct manipulation and Ctrl-Z is the gesture people have.

## Timestamps are short, and the classes on them now land (2026-08-20)

`RelativeTime.vue` had `inheritAttrs` on with a root that renders no element — reka's `Tooltip` — so
**every class every caller passed was dropped**. Four call sites believed they had styled these:
`ml-auto`, `shrink-0`, `text-xs`, `text-muted-foreground`. The result was a body-sized timestamp that
was neither aligned nor small, and that wrapped: "last week" over two lines made every deduplicated
notification row twice the height of its neighbours. It is `inheritAttrs: false` with `v-bind="$attrs"`
on the `<time>` now, plus `whitespace-nowrap`, which is not the caller's business.

The wording is `lib/relative-time.ts` — `now`, `5 min`, `3 h`, `2 d`, `1 wk`, `4 mo`, `2 yr`, and
`in …` for anything ahead. "ago" is dropped because the tense is carried by the other direction and
the exact instant is one hover away. `packages/client/test/relative-time.test.ts` pins the wording
against a fixed clock.

Both were one complaint — "the time info should be short and right-aligned in runs and
notifications" — and the alignment half was never a layout problem at all.

## The workflow canvas is a plugin (2026-08-20)

ADR 0052. `packages/plugins/workflow` — nine components and a stylesheet moved out of the shell — and
`core-views.ts` is down to `document.section`. The `workflow` **type** is still the platform's: the
server creates the runs, a job executes the graph, `workflow_trigger` rows are the subscriptions, and
`GET /containers/:id/text` reads `workflow@1` without a browser. The manifest says `renders:
["workflow"]`, which is a claim about the _view_ and nothing else.

Three additions made it possible, and each had been an unstated reason for the canvas to be in the
shell: `platform.api` in the manifest with `ctx.core.request` behind it (the shell makes the request,
as the user, over declared path prefixes), `ctx.ui.icon(name)` for a glyph named by the server's
catalogue, and `ctx.ui.corner(button)` for the bottom right corner — which is what the chat needs and
is why it is here already.

**Three traps, all found by looking rather than by type-checking**, and all of them will catch the
next view that moves:

- a plugin bundles **its own reka-ui**, so a component using a provider-based primitive throws inside
  a shadow root (`TooltipProviderContext not found`). `RelativeTime` uses `data-tip` now (ADR 0018).
- a plugin's stylesheet must `@import "@note/ui/plugin.css"` and `@source "./"`, or it emits no
  utilities of its own and borrows whatever `@note/ui` happened to compile. The canvas rendered and
  the toolbar sat below it: `left-2` existed, `top-2` did not.
- `SchemaFields`/`ContainerField`/`RelativeTime` had to move to `@note/ui` first, and
  `ContainerField` had to stop importing the picker (it takes a `ContainerPicking` now).

Wiring for a new plugin, so the next one is a checklist: `scripts/dev.mjs`, `build:plugins` and
`typecheck:plugins` in the root `package.json`, the `firstParty` list in
`server/src/cli/sync-plugins.ts`, the same list in `e2e/global-setup.ts`, and
`server/test/manifests.test.ts`.

`npm run plugins:sync` after building, as always.

**Still to do: the chat.** It is the other half of ADR 0052 and it is the harder half — `state/agent.ts`
decides where the panel opens, `ApprovalDialog` is mounted in `App.vue`, the turn arrives on the
`agent` WS channel, and the Shift-Shift binding is the shell's. The corner button it needs is already
built.

## The agent's chat is a plugin (2026-08-20)

The other half of ADR 0052. `packages/plugins/chat` — the transcript, the composer, the toolbar, the
message rendering, the session and turn machinery — and `core-views.ts` is down to `document.section`
alone. The `chat` **type** is still the platform's: the server creates the container, a job runs the
turn, every settled message becomes a document (ADR 0051), and `:id/text` answers from the transcript
rows with no browser.

**What the shell kept**, and it is worth knowing which half is which:

- **Approvals** (`state/approvals.ts`, `components/ApprovalDialog.vue`). ADR 0035 makes one a question
  addressed to the person, blocking a job wherever they are looking — and a _workflow_ raises one with
  no conversation near it. The `agent` channel therefore has two listeners: the plugin reads the turns,
  the shell reads the approvals.
- **Where a column goes.** A plugin asks for one; the shell decides whether the window can afford it.

**Four more plugin capabilities**, all in ADR 0052: `platform.channels` + `ctx.core.channel` (a turn
arrives a word at a time; there is no polling that fixes that), `NotePlugin.views` + `ctx.ui.views` (a
tab holding a surface with no container behind it — the draft), `platform.preferences` +
`ctx.core.preferences` (two settings the _server_ reads: which folder chats go in, and whether the
assistant asks first), and `ctx.ui.openContainers` / `ctx.ui.drag`.

`layoutTabSchema.kind` is a string now, `"<pluginId>:<viewId>"`. **The bare `chat` is still accepted**
and means the agent's tab; rewriting stored layouts for a string is not worth a migration.

### Things that will catch the next view that moves

- **A plugin bundles its own reka-ui.** Anything using a provider-based primitive throws inside a
  shadow root — `TooltipProviderContext not found`, and the whole view goes with it. Every tooltip in
  the chat is `data-tip` now (ADR 0018), which is what that ADR is _for_.
- **The pane asks what its middle is for.** It used to read `tab.kind === "chat"` and
  `type === "chat"`; it reads `acceptsEmbeds` on the container type and on the plugin view now. Miss
  it and a container dropped into the conversation opens a tab instead — with no error anywhere.
- **`dataTransfer.getData` is not guaranteed even on `drop`.** A synthetic drag sets the type without
  the payload, so the drop needs `ctx.ui.drag.active` as a fallback, exactly as the shell's own
  `dragPayload` did.
- **A plugin view needs the tab's view state**, handed to it as a `view` prop by `PluginViewHost`. A
  `ctx.view` does not exist for something with no container.

### What it costs

The agent's button and its Shift-Shift shortcut **arrive with a bundle** now — a second or so behind
the shell, like every other plugin's UI. `e2e/shell.spec.ts` waits for `corner-agent` before pressing
the shortcut, and that wait is the honest one.

### Testing

`e2e/agent.spec.ts` is 9/9 against a mock-provider stack (see the memory note: `PORT=8085
LLM_PROVIDER=mock QUEUE_PREFIX=note-mock`, client on 4243). The rest of the e2e suite is 62 passed / 9
skipped against the dev stack, and the unit suite is 1539 passed.

**Running the mock stack while `vitest` runs exhausts Postgres connections** — 37 unrelated failures
with `53300`, all green again once it is stopped. Worth remembering before chasing one as a
regression.

---

**2026-08-20, later still: notifications are opt-in** (ADR 0053). Three changes to §9, one of which is
a rule rather than code:

- **Nothing emits by default.** The `mediawiki.fetch`, `rocketchat.fetch` and `workflow.approval`
  emissions are gone. The only caller of `NotificationService.emit` in `packages/**` is the workflow
  runner's `notify` node — a fresh instance notifies about nothing until somebody draws a graph that
  says otherwise. `POST /api/notifications` and `client.notify` stay: the mechanism was never the
  problem, the initiative was. **A second caller appearing is a bug, not a feature.**
- **The centre pages by scrolling.** The "Load more" button is an `IntersectionObserver` sentinel now,
  the same shape as the start page's search results. The `root` is the `ScrollArea`'s viewport
  (`[data-slot=scroll-area-viewport]`) rather than the window — the list is inside a dialog, and an
  observer left on the window never fires.
- **"Clear all"**, behind a confirmation. `DELETE /api/notifications` deletes by _user_, not by a list
  of ids: the list is paged, so a client can only name the rows it has scrolled to, and a clear that
  left the rest behind would be a lie the first time somebody had read past page one. A second tab
  hears `notificationsCleared` on the `notify` channel, which carries no ids for the same reason —
  the only honest instruction is "drop what you hold". The store closes its cursor along with the
  list; a `hasMore` left pointing at a page that no longer exists is how an emptied centre asks the
  sentinel for the next one for ever.

What the fetch notifications did for the user is now a log line on the plugin service, and the tree
filling in — which is what people actually watched. Somebody who wants to be told can wire it.

Covered by `e2e/shell.spec.ts` → "pages the centre by scrolling, and clears it in one gesture" (it
deletes this account's notifications first, for the same reason `globalSetup` deletes fixtures at the
start of a run), plus the store's `clearing` block in `packages/client/test/notifications.test.ts` and
one integration test in `shell.integration.test.ts`.

---

**2026-08-27: a block of a page belongs to the page** (ADR 0084). The user's proposal was to move a
table's bytes into the page's `LoroDoc` — "there were lots of issues with tables by now all from them
being a completely separate embedded thing" — and to give sections, tables and code blocks the same
treatment without making embedding worse.

The bytes did not move, and the ADR shows the arithmetic: of the seven table reports since ADR 0072,
one is caused by the separate document and six by the separate _bundle_. The uniform thing is the
treatment, not the storage.

What is here now:

- **`ContainerTypeImpl.partOfPage`**, and `table` sets it. It is half the answer — the type says what
  this kind of thing can be, where the instance is filed says whether this one is — and the shell puts
  the halves together in `isAPage`, marking every view that is a page in its own right with
  `data-note-page`. `embedChrome` defaults to `partOfPage ? "none" : "card"`, so the flag the two
  comments were smuggling this through is now derived rather than duplicated.
- **One `UndoManager` per document**, not per editor. A table's cells were a dozen managers over one
  document, each recording the others' operations.
- **One order of undo steps per page**, in `editor/undo-scope.ts`, bounded by `data-note-page`. Both
  registries are keyed on `globalThis` rather than replicated by a DOM event the way ADRs 0077/0079/
  0082 do it: those carry a claim about the present, and a stack is a history no late joiner can catch
  up on.
- **`SETUP_ORIGIN`**, excluded from undo. Making a cell's text and filling an empty grid is what
  mounting costs; mounting a 3×3 table used to put 29 steps on the page's stack before anyone typed.
  Only visible in a browser — no test that builds a document by hand performs those writes.

Not done, and named in the ADR as the next thing worth doing: **moving the table into the document
editor's bundle**. That is what deletes the shadow boundary ADR 0078 is about and turns 0077, 0079 and
0082 back into module state. Also not built: identity for code blocks, which the ADR specifies as
_lazy_ — a heading is an outline node and wants a row eagerly, twenty snippets do not.

`Ctrl-Shift-Z` is **not** broken. It was recorded as a defect in ADR 0083 and it was the probe:
Playwright's `Control+Shift+z` sends a lowercase `key`, which CodeMirror's character-key lookup
resolves to plain `Ctrl-z`. Write `Control+Shift+Z`.

---

**2026-08-27, later: a fenced code block is a container** (ADR 0084, amended). The ADR had specified
_lazy_ identity for code blocks; the user asked for the sidebar, which forces eager — you embed
something by dragging it out of the sidebar, so a block that is not there until it is embedded cannot
be embedded by the gesture people use.

`document.code` sits beside `document.section`: core, derived by `DocumentProjection`, drawn by a core
view, referencable, not copyable, out of the search index. The new part is **identity**, because a
fence usually has no name and position alone is not one — a fence inserted at the top of a page would
hand every id below it to the wrong block. Three passes: name, then a digest of the block's own text,
then position. Everything after the language on the fence is the block's name.

Also: **the code block's copy button no longer reserves a strip.** The opening fence used to keep
`2.1rem` — 33.6px of empty grey above every block — so the button could stand in it whole. It floats
over the first line now, which is what the rendered code block always did.

Still not done from ADR 0084, and still the thing worth doing next: **moving the table into the
document editor's bundle**.

---

**2026-08-27, backfill.** A projection runs on settle, so a rule change reaches only the documents
somebody happens to edit afterwards. `npm run -w @note/server reproject` re-derives the lot through
`DocumentProjection.project` itself — there is no job to enqueue, unlike `reindex` — forgetting each
document as it goes, because nothing evicts what `CrdtService` loads in a process that never starts
its timer.

Run against the dev instance after ADR 0084: **6247 documents, no failures, 807 sections unchanged**
(the reconcile is idempotent), **5 code blocks derived**. Verified by parsing every document that
contains a fence and comparing the count to its rows — 5 documents, 0 disagreements. The instance
simply has very little fenced code in it; the "twenty rows per page" worry the ADR weighs is real in
principle and did not materialise here.

Two of the five are inside `rocketchat-message` containers, which is consistent rather than
surprising: a message is a `document@1`, and a heading in one has always produced a
`document.section`. Run `reproject` after any future change to what a document derives.

---

**2026-08-27, later still: HyLiMo diagrams are installed** (ADR 0085). The plugin was built in a
worktree while another session held this one; it is merged, built, synced, and its projection service
holds 4318 with `HYLIMO_SERVICE_TOKEN` in `.env`. `GET /api/containers/:id/text` answers with the
SyncScript, `source: "plugin"`.

Four things only a browser could find, all fixed and all now covered by `e2e/diagrams.spec.ts` (six
tests, and the last three would each have passed before the fix if asserted less carefully):

- **Nothing drew in an embed.** Sprotty resolves `ViewerOptions.shadowRoot` with
  `document.getElementById`, and a plugin inside a plugin is two shadow boundaries down. Answered in
  `lib/canvas.ts`, which now patches four `document` lookups rather than three.
- **A diagnostic threw instead of underlining.** HyLiMo reports "no diagram returned" over a range
  ending at line 2147483647; `@codemirror/lsp-client` converts it without clamping and the
  `RangeError` takes the whole notification with it. `clipDiagnostics` clips it.
- **An embedded diagram had no height.** A card takes the height of what is in it, so `h-full`
  resolved against nothing. `Root.rootBounds` is handed up as an aspect ratio.
- **The source editor stopped at its last line**, on a `min-block-size: 100%` that never resolved
  inside reka's viewport wrapper — the empty space below belonged to nothing and a click there put the
  caret nowhere. It is a flex chain now, the arrangement `.scroll-area-fill` was written for.

The toolbox is hidden in an embed (300px of chrome over a small card) and shown in a tab. Nothing
about the language server, the grammar or the two-worker relay changed: those were right the first
time.

---

**2026-08-27, the e2e gate.** `documents.spec.ts` had four failures — ADRs 0081–0084 shipped without
an e2e run behind them. Two were real bugs, both about a **block that went missing when it was
dropped**, and both now fixed in `containers.ts`:

- At the **end of a page** an embed left no line after it, so clicking below the card put the caret on
  the card's own line and typing went inside `!embed[…]`. ADR 0081's "neither wants a trailing
  newline" is true before a line and false at the end, where there is nothing to push.
- A **reference dropped on a card** resolved to a position inside the card's markup and appended to
  it, so the line stopped being a lone embed and the card became an inline badge — which reads as the
  first embed vanishing.
- A **card dragged into a cell** was deleted from the page and never arrived: `announceBlockTaken`
  fires synchronously while the insert is still awaiting `canEmbed`, so the source's deletion
  re-rendered the table and the dispatch landed on a destroyed view. Nothing announces until the block
  is somewhere.

The other two were tests holding behaviour that was deliberately changed — the empty line under a card
in a cell (ADR 0084) and `.note-markdown` for an embedded document (ADR 0083). Both kept their subject
and changed their technique.

**Run the e2e suite after editor work.** All three of these were invisible to 1300 unit tests and to
the browser probes, because each is about what the _next_ gesture finds.

---

**2026-08-27, the diagram's appearance.** The first real use of the HyLiMo plugin turned up nine
things, and only one of them was in the parts a unit test can reach. Worth reading as a list of what
a shadow root does to a library that was written for a page:

- **`@font-face` in a shadow tree is ignored** — the CSS Fonts spec collects faces from the
  _document's_ font source. HyLiMo renders its subsetted fonts as a `<style>` inside the SVG, so every
  diagram drew in the browser's default sans while `getComputedStyle` reported the right family.
  `lib/fonts.ts` puts them in the document, one constructed sheet per canvas, two slots (the diagram
  and the toolbox's element preview, which is a separate layout with a subset of its own).
- **A class name shared with the library** — this plugin put `hylimo` on the canvas wrapper and
  declared the `sprotty` container query on it; the toolbox puts `hylimo` on _itself_, so it became a
  size container and answered `60cqw` against its own 300px. Every tool button was half size.
- **CodeMirror's base theme beats a plugin stylesheet** in a shadow root, because adopted sheets are
  ordered before the root's own `<style>` elements. The selection, the completion menu, the lint
  tooltip and the fold placeholder are all `EditorView.theme` for that reason. A rule in `style.css`
  looks right in review and does nothing.

Also new, and platform-wide: **a container type may ship its own glyph** (`iconPaths` in the manifest,
ADR 0085). Path data on lucide's grid, rendered by the shell; no markup crosses. Note that a container
is _stamped_ with its type's icon name at creation, so `container.icon` is not evidence that anybody
chose one — `containerIcon` compares it with the type's default, and every place that used to resolve
a glyph by hand now goes through that one function.

**2026-08-28, the diagram's icon and its source pane.** Three follow-ups, all of them measurements
rather than opinions.

- **The traced HyLiMo glyph was drawn too small.** Lucide's canvas is 24×24 but the area its icons
  fill is the 20×20 square from 2 to 22 — measured across the set with `getBBox`: 833 of 1760 stop at
  exactly x = 2 and 849 at exactly x = 22. The trace was 18.6 × 17.4 inside that, which is invisible
  on its own and a notch small beside `folder` in a row. One factor scales the whole trace until the
  hexagon's widest point — the middle of a rounded corner, not the vertex it replaces — lands on 2 and 22. Width binds before height (a flat-topped hexagon is `cos 30°` as tall as it is wide), so the
  drawing is 20 × 18.7 and cannot be bigger without bending the hexagon out of true.
- **The source pane scrolls sideways instead of wrapping.** A wrapped line of SyncScript loses the
  indentation that said which `{ }` it is inside, and the guides down each level then point at a line
  starting halfway across the pane. Both directions are on the product's own `ScrollArea`. Two things
  followed: the sticky line numbers needed an **opaque** background the moment anything could pass
  under them, and they keep their grip to the end of the longest line only because the editor's box
  grows with the text — reka's viewport wrapper is a shrink-to-fit `display: table` — rather than
  stopping at the pane's width. That second one is not defended by CSS of this plugin's own; a
  `max-content` here would have hidden the day it stops being true, so `e2e/diagrams.spec.ts` scrolls
  to the far end and checks instead.
- **The current line is marked by weight, the way Monaco does it.** Its number had a tinted cell —
  a second highlight for what the line's own already said, reading as a box around one number half a
  shade off the column it is in — and is now brighter instead, on the gutter's own background (which
  it has to keep: the gutter is sticky and code scrolls under it). Brighter means _the column's own
  grey at full strength_, every other number being that grey at 70%; taken all the way to
  `--foreground` it was louder than the code beside it, which is a third highlight for the same fact
  rather than a quieter version of the one being removed. The indentation guide through that
  line was also visibly paler than the ones above and below, because the markers package paints them
  in a `::before` at `z-index: -1`, which lands _below_ every line background in the scroller's
  stacking context; at `z-index: 0` a guide is the same guide on every line. Measured off a
  screenshot rather than argued from CSS: the darkest pixel across the indentation was 166.7 on the
  current line against 113.5 on its neighbour, and is now equal.
- **The fold arrows are boxes now.** CodeMirror's markers are the characters `⌄` and `›`, and a
  character sits on the text baseline: in a gutter cell as tall as the line, the open one lands along
  the bottom of it, which no amount of alignment fixes. They are lucide's chevrons — the same two the
  sidebar's disclosure arrow is — centred in a 1.15rem target, in the manner of VS Code.

**2026-08-28, a card is a hole in the editor.** Two reports about dragging around a table, and four
faults under them. All four were invisible to the suite, and all four are about what an _embed_ is to
the editor that draws it.

- **A move became a copy in every direction** — page into a cell, cell out to the page, cell to cell.
  The receiving editor announces the block it took _after_ the platform has agreed to the embed, since
  announcing first deleted the block before it had arrived anywhere (2026-08-27). By then the gesture
  is over: the order is `drop`, `dragend`, and only then the announcement, so the editor that started
  the drag had disarmed itself one event earlier and never let go. The arming now outlives the drag,
  and a `dragId` in the payload is what makes a record that outlives its gesture safe — a table's
  cells all report the _table's_ id, so a document id and a range name every cell at once.
- **A `<td>`'s own drop read an empty payload.** `dataTransfer` is legible only during the drop's own
  dispatch, and the cell reached for it after the same await. `draggedContainer(event)` reads it at
  the top of the handler; the announcement takes what it read.
- **Two cells of one table are on the same page and did not know it.** "The same page" was asked as
  "is one of these editors inside the other", and two cells are siblings in a single shadow root. It
  is now the **outermost shadow root** the two share, which is the surface a tab put on screen: the
  page for a table embedded in one, the table itself for a table opened as a tab.
- **The space around a card was dead.** `EmbedWidget.ignoreEvent()` is true — what happens inside an
  embedded container is that container's business — and CodeMirror takes that at the door:
  `eventBelongsToEditor` drops any event that came out of such a widget, so the page's own `dragover`
  never ran near one. Nothing offered anything, nothing prevented the default, and the drop fell
  through to the shell, which opened what was dropped in a new tab. `marginDrop` in `containers.ts`
  now answers for those events too, in the bubble phase, standing back from anything a container or a
  block drag has already taken.

And the promise could not be drawn even where it was made: the landing rule is a **line** decoration,
a block embed's line is _replaced_ by a widget, and there is no `.cm-line` for the class to land on —
so between two cards, which is exactly where a table and the embed above it live, every rule a drag
can draw is on a line like that. `block-rule.ts` marks the card itself, the way `embed-select.ts`
marks it for the selection ring, and both halves of the product install it.

**2026-08-28, a card with nothing around it.** A page holding one embed and no line after it drew a
two-pixel text caret at the corner of the card and no ring — jumping from its left edge to its right
on an arrow key. That page is what a container dropped into an _empty_ editor leaves (ADR 0084: it
fills the line it finds and leaves no blank one behind), and `embed-select.ts` parks the caret below
the selected card, or above it when the card is last. Here there is neither, so the trick it depends
on had nothing to work with.

A caret on a card's line is now read as **that card being selected**, which is the honest answer
everywhere: there is no text on that line to put a cursor in, so a click beside or below a card means
the card. `park` prefers a neighbour that is _text_ — a neighbouring card's line is inside a block
widget too, and no better — and falls back to the card's own line, where the read-back now comes back
to the same card instead of to nothing.

Two guards keep that from being a different bug. An **edit** never adopts, even when it leaves the
caret on a line that has just become a valid embed: typing `!embed[` auto-closes the bracket, so the
line is complete while the source is still being written, and reading it as a selected card made the
next keystroke replace the whole line (`typeOverEmbed`). And a **read-back** keeps the card already
held rather than taking the one under the caret, which only shows up between two cards with no text
between them, where the parked caret is on the neighbour's line; a _pointer_ selection still says
which card, because that is what a click is.

**2026-08-28, three insertion rules for one drop.** Reported with a picture: dragging a card around a
page that has a table on it left blue landing rules behind in the editors the pointer had already
crossed — one in the cell it came from, one in the cell under it, one on the page around them — and
two of them were still there after the drop.

A page is many editors since a table cell became a document (ADR 0072), and each one drew its own
promise and was left to take it down again. Both notices that would tell it to are missing at exactly
the boundaries a drag crosses. **`dragleave` never arrives when the pointer leaves over a card**: the
card is a widget whose `ignoreEvent()` is true, and CodeMirror drops every event that walked out of
one, so an editor whose last word was said over an embed keeps that word. And **`dragend` fires on the
element the drag started from and nowhere else**, so every _other_ editor that drew a rule during the
gesture still has it when the gesture is over.

There is now one invariant, in `block-drop.ts`, that does not depend on either notice: **at most one
rule exists, and only while somebody is claiming it for the pointer where it is now.** Drawing one
takes down whichever was up; a `dragover` that reaches `document` unclaimed takes down the last one,
which is what a pointer resting on the sidebar or on a plugin's own drop target means; and the end of
the gesture clears whatever is left. All three are read from `document`, the one place every drag
event goes.

The registration is keyed by the **promise** rather than by the editor, which is the half that took a
second measurement to find. One editor has two of them — a container arriving from elsewhere and a
block of this page on its way to a new position — and they draw through the same marks. Keyed by the
view, the second to speak overwrote the first's registration and then cancelled it on the way out,
which left the source cell holding a rule it had already been told to drop.

**2026-08-28, later: the completion menu.** Three complaints, one root cause and one own goal.

- **One letter was not enough to open the menu, and Ctrl-Space did nothing.** Both are the same bug,
  and it is not in the server: HyLiMo answers a single letter with 154 items (checked against
  `CompletionEngine` in Node). Its `filterText` is dotted — `.toString`, because the same list serves
  `person.toS` — the LSP client uses `filterText` as the option's `label`, and CodeMirror's fuzzy
  matcher matches a **single-character query only at the start of a label**. So `c` against `.class`
  matched nothing and the whole answer was discarded; two letters take the general path and match
  anywhere, which is why it looked like a two-letter minimum. The dot comes off in `lib/completion.ts`
  unless the replaced range starts with one, which is exactly the member-access case it was there for.
- **The documentation panel was mine to lose.** It is a child of the completion tooltip positioned at
  `left: 100%`, and the `overflow: hidden` that keeps the list inside the menu's rounded corners
  clipped it away completely. It had been in the DOM at full size the whole time. A tooltip that hosts
  another tooltip cannot clip itself.
- **Nothing was needed to get it out of the pane.** The first fix attempted was
  `tooltips({ position: "fixed" })`, on the theory that the `ScrollArea` was clipping it; the computed
  position is `fixed` with or without that line, because that is CodeMirror's default off iOS. The
  extension was removed rather than left in as a no-op with an explanation attached.

Also: the panel is capped at `20rem` and scrolls (a standard-library function's docs measured 1467px
and covered the window), and its lists get their markers back — the shell's preflight takes them off
every `ul` in the product.

**2026-08-28, still later: the tooltips.** The diagnostic that pops up over a squiggle was white text
on a white card in dark mode, and the completion menu was the only tooltip in the editor that had
been dressed at all.

- **CodeMirror's tooltip colours come from `&light` / `&dark`, which is _its_ theme flag and not the
  page's.** This editor sets neither — it takes its colours from the shell's custom properties, which
  are already right for whichever theme is on — so the light branch always won: `#f5f5f5` with a
  `#bbb` border under every diagram, dark or not. `lib/tooltips.ts` now paints the card once, for
  every tooltip the editor has, and `lib/completion.ts` keeps only what a completion menu has that a
  diagnostic does not.
- **Two selector traps, both worth remembering.** `.cm-tooltip-lint` is the `<ul>` _inside_ the card,
  not the card, so a rule written as `.cm-tooltip.cm-tooltip-lint` has never had a subject and styled
  nothing. And `&light .cm-tooltip` is two classes on the editor plus one on the tooltip, so a plain
  `.cm-tooltip` in a theme loses the cascade to the base theme it is meant to override — the rules
  are written `&.cm-editor .cm-tooltip` to put the count back.
- Measured, and re-run against the bug: the message and its card were **4.9** apart in luminance and
  are now 190. `e2e/diagrams.spec.ts` has a `colorScheme: "dark"` block for it, which is the only way
  this class of bug is ever going to be caught by a test.

The completion panels' scrollbars were asked about in the same breath and turned out to be fine:
`getComputedStyle(panel, "::-webkit-scrollbar")` reports 10px with a rounded `--border` thumb inside
the plugin's shadow root, which is `@note/ui/base.css` reaching them exactly as it should — the same
bar every non-`ScrollArea` scroller in the product wears, and the same 10px/`--border` the component
draws. Headless Chromium renders no scrollbars at all (zero-width overlay), so this one cannot be
photographed, only queried.

**2026-08-28, last of the day: how the diagram's editor draws a selection.** Three things, one of
them structural.

- **CodeMirror's selection rectangles are the height of the _text_, not of the line.** They are built
  from `coordsAtPos`, which returns caret coordinates — font ascent and descent — so at this editor's
  1.6 line height a selected word sat in a 16px stripe on a 21.8px line, visibly shorter than the
  current-line band beside it. It is not reachable from CSS: the rectangles carry their height in a
  `style` attribute, and raising the line height to 3 leaves them at 16px (measured, because the
  alternative was believing it). `lib/selection.ts` draws them in a `layer()` of its own, horizontal
  extent from the same `coordsAtPos` and vertical extent from the line block, with CodeMirror's
  hidden. Its own layer stays because that is where the cursor comes from — `drawSelection` cannot be
  asked for one half of itself.
- **A layer's class is installed with `classList.add`**, so it takes exactly one name. Passing
  `"cm-selectionLayer hylimo-selection"` throws `InvalidCharacterError` on mount and the editor loses
  every layer it has. The layer is `hylimo-selection` alone, and the selection colour is restated
  against `--accent` — the token, not the decision.
- **The current line is no longer highlighted while a selection exists.** CodeMirror's
  `highlightActiveLine` marks the line of every range head whether the range is empty or not, so
  selecting a word left two highlights arguing about where you are. Ours skips it when any range has
  a length; the same applies to the marks on the other occurrences of the selected word, which are an
  inline box and get their height from a `0.21em` block padding — half the leading.

Also: the diagnostic card's severity bar was square against a rounded corner, which reads as the
corner being broken. The list inside the card takes `border-radius: inherit`.

Still not the product's `ScrollArea`, and probably cannot be: the completion menu and its
documentation panel are DOM CodeMirror creates and destroys itself. They wear the fallback bar from
`@note/ui/base.css`, which is the same 10px `--border` thumb the component draws —
`getComputedStyle(panel, "::-webkit-scrollbar")` says 10px with a 9999px radius inside the plugin's
shadow root. Headless Chromium renders zero-width overlay scrollbars, so this one can be queried but
never photographed.

**2026-08-28, still the diagram's editor: two highlights that did not line up with the line.** Both
reported by eye, both measured before and after.

- **A bracket pair was 16px tall on a 21.8px line, in a teal from no theme this product has.** An
  inline mark takes its height from the text, which is the same mismatch the selection had and takes
  the same fix as the selection-match marks did: `padding-block` of half the leading, which paints
  outside an inline box without taking part in layout. The colour was `bracketMatching`'s base theme,
  hard-coded `#328c8252`; beating a base theme needs a selector of _equal_ specificity, so
  `lib/brackets.ts` writes `&.cm-focused .cm-matchingBracket` exactly as upstream does, and a
  non-matching bracket now says what everything else in this product says about text that is wrong.
- **The current-line band started six pixels left of the line's text.** CodeMirror insets the text
  with a padding on the `.cm-line` block itself, so a background painted there begins before column
  0 — where the outermost indentation guide is drawn, running down the lines above and below. Six
  pixels with a vertical rule to compare them against read as the highlight being adrift. It is a
  hard stop in a gradient at the same inset now (`--hylimo-line-inset`, stated once and used by both
  rules), so the caret, the layout and the guides do not move. Moving the padding onto `.cm-content`
  instead would have shifted the guides with it: `@replit/codemirror-indentation-markers` positions
  them from the line's own padding box, and the guide sits on column 0 only because the 6px is there.

`e2e/diagrams.spec.ts` covers both in one test, the band by sampling two points of a screenshot
either side of the inset — one on the current line and one on its neighbour — because what is being
asserted is what was painted. Both halves were re-run with the bug put back.

**2026-08-29, mail: a conversation is what a mail is (ADR 0090).** Reversal of ADR 0023's rule that a
thread is built only when somebody replies. That rule made the identity of a conversation
_retroactive_ — a reference filed against a mail before the reply arrived went on pointing at one
message and never saw the answer — and it was reported from exactly that use: file the mail you have
just sent somewhere you will look for it, and watch the reply land somewhere else.

`MailMirror.promote` is gone, and so are the client's `promote`/`demote` and the ADR 0025 rule that
discarding a reply un-made the conversation it had created. `mail-message` is now
`creatableIn: ["mail-thread"]`, which is what lets the folder list resolve a conversation from
`parentId` with no request — and what makes **a drag out of a folder produce the conversation**, which
is the half of the fix the ask actually needed. A link the mirror files also records the conversation
it points into, so a `Sent` row references the exchange without a second read.

Two costs were paid rather than accepted:

- **A folder still lists in one request.** A thread's row used to be summarised by listing its
  messages, which was fine while most rows were lone mails and is a request per row once every mail
  is a thread. The row is now stored on the conversation (`config.summary`, `src/lib/thread.ts`),
  written forward by the mirror as it files each message, recounted by the two writers that change
  `seen` and by the drafts index. A thread with no summary is listed the old way.
- **The account index stopped walking every thread.** It listed the children of every conversation to
  answer one question for the flag pass; it is now one paged `containers/by-type` scan, built only
  when something asks for it. A pass that finds new mail lists one level per folder and no
  conversations at all — pinned by a test.

Verified in a browser through a throwaway harness rather than the dev stack (another session owned
it): the folder list draws a conversation of one with no count badge, the fallback row for an
unsummarised thread is correct, every row drags its conversation — including the link row, which
carries the thread and not the message — and `MailThread` with one message draws it expanded with no
collapse control, which is what `MailMessage.vue` draws.

**No migration shipped with it.** The dev instance's mailbox was brought to the new shape by a script
that ran once and was deleted, so the product carries no repair path and no per-folder flag: a
message's parent _is_ its conversation, the registry enforces it, and `conversationFor` throws rather
than mending. A second instance mirrored under the old rule would need that script run against it —
there is not one.

**2026-08-30, the desktop app: two things a browser could not have shown.** Both reported by eye,
both invisible to 2292 green tests.

PDFs drew as blank white boxes at the right size. pdf.js 6.2 calls
`Map.prototype.getOrInsertComputed`, which Chrome has and the Chromium inside Electron 38 does not,
so every raster threw `this[#t].getOrInsertComputed is not a function` — into a `catch` that treated
every failure as a cancelled render, which is why nothing was reported anywhere. The viewer now
imports `pdfjs-dist/legacy/build/pdf.mjs`, the transpiled build carrying core-js's polyfills, which
is what `blobs/extract.ts` already did on the server because Node lacks the method too; and
`PdfPage.vue` rethrows anything that is not pdf.js saying a newer raster owns the page. **The general
form is worth keeping:** the shell and every plugin run in Electron's Chromium as well as in a
browser, and it is months behind — a green browser test is not evidence about the app.

And the window could not be moved with no tab open. `TabStrip` carries `app-region: drag` and is the
only thing that does, so a pane whose last tab had just been closed — and a fresh installation, which
opens on no workspace at all — had no draggable pixel anywhere, with the platform's buttons painted
over the start page. `WindowDragStrip` stands in with the strip's own forty pixels, empty, in the two
places that have no pane: `EditorPane`'s empty branch and `LayoutRoot`'s.

Neither needs a new installer. The shell comes from the server (ADR 0039), so both reach an installed
app at its next launch.

**2026-08-30, the desktop app: signed out on every close.** `Session.absorbCookies` looped over every
`Set-Cookie` on a proxied response and let each one overwrite the stored session. A sign-in sets
three — the refresh token, then the media cookie (ADR 0007) and the download cookie (ADR 0101), both
short-lived access tokens — so what every installation sealed was `note_download=<access token>`, and
the next launch sent that to `/api/auth/refresh` and was answered 401.

`refreshCookieName` moves to `@note/protocol`, which is where a name the server writes and the desktop
app reads belongs, and the absorb loop matches on it. The six tests around this one all hand it a
single header, which is the whole reason it survived; the two added hand it what a sign-in sends.

**This one is in the main process, so it needs an installer** — unlike the PDF and drag-strip fixes
above, which are the shell's and arrive on their own (ADR 0039). 0.1.2 carries all four.

**2026-08-30, the updater could not start.** Settings → Desktop app answered "Cannot set properties of
undefined (setting 'autoDownload')" to anybody who pressed Check for updates. electron-updater is
CommonJS and publishes `autoUpdater` as a lazy getter, so which of its four platform updaters is
constructed is decided when it is first read; Node's named-export detection sees through that and the
loader in the packaged app did not. `.default.autoUpdater` is the fallback, and a namespace carrying
neither now raises an error naming what it did carry.

**Only a packaged build can see it**: `Updater.check` returns "Updates only apply to an installed
copy" before reaching the import unless `app.isPackaged`, so neither the unit tests nor
`e2e-desktop/` — which runs from the checkout — can reach the line that threw. It was found by
driving a real `linux-unpacked` build, which is the only way this part of the app is testable today.

The whole path was then walked for the first time, 0.1.2 against an instance serving 0.1.3:
`check -> {available, 0.1.3}`, `download -> {ready, 0.1.3}`. 0.1.3 is published for both platforms.

**2026-08-30, "Everything" copied nothing (ADR 0103).** The offline setting's third value turned
eviction off and did nothing else: `note:offline` set the policy and called `enforce`, and `enforce`
for `"all"` returns on its first line. The copy still filled only from responses that happened to pass
through the proxy, so somebody who chose "Everything" and waited got exactly what they had before —
measured in a running app as 100 rows and 12,093,215 bytes, unchanged over a minute.

The surrounding code had been built to receive a walk that was never written: `store.ts` referred to a
`Backfill` class by name, and `meta`/`setMeta` were documented as "the backfill's watermark" with zero
call sites. `packages/desktop/src/store/backfill.ts` is that class. Per container: the row, every page
of children, the §5 text projection, the blobs it references — under the same URL the shell builds,
`containerId` and all, because the store is keyed by path _and_ query — and the CRDT snapshot, which
is applied into the peer rather than cached, since nothing reads that URL.

**The interesting decision is what it refuses to ask for.** MediaWiki and RocketChat containers are
mirrored lazily, and `mirror`, `refresh` and the plugins' own `search` would pull more of somebody
else's system into this one. A checkbox about disk space must not do that, so the walk's URL list is
closed, and a test fails if any path it asks for ever matches those. The one endpoint on the list that
reaches a plugin at all is `toText`, which is defined not to fetch.

Four requests a second — the server's limit is keyed by address _and bearer_, and the walk carries the
window's own — and a `429` is waited out. Interruptible, and resumed by restarting: a pass skips what
the copy holds and **answers those skips out of the copy**, so an interrupted pass does not lose the
child ids in the listings it already had.

Verified in a real app on a profile with a working keyring: 8 containers, 50 requests, the PDF's 730
bytes stored under `/api/blobs/<id>/content?containerId=<id>`, eight text projections, eight listings,
and zero `crdt` rows in the cache because the snapshots went into the peer.

**2026-08-30, 0.1.4.** Carries the "Everything" walk (ADR 0103) and the ceiling on what it will pull
into memory. Both are main-process code, so unlike the PDF and drag-strip fixes earlier in the day
they do not arrive with the shell. Published for both platforms and verified the way the others were:
feeds naming 0.1.4, downloads whose sha512 matches the file on disk, and an older installed build
asked to check for updates — `{available, 0.1.4}` then `{ready, 0.1.4}`.

**2026-08-30, the walk was too polite.** Reported as "incredibly slow — about one container a
second, for a few kilobytes of files", and it was: a flat four requests a second against six requests
per container. Both halves were wrong.

The rate is no longer a constant. Every answer carries `x-ratelimit-limit`, `x-ratelimit-remaining`
and `x-ratelimit-reset`, so the walk bursts — six in flight, a 50/s floor — until the budget is down
to a tenth of the limit, then waits out the window. **`API_RATE_LIMIT` is the knob**, and it belongs
to the operator: an instance with tens of thousands of containers should raise it and the copy speeds
up proportionally.

And the requests per container went from six to four: a listing already carries whole rows in the
shape `/api/containers/:id` returns, so they are kept under their own URLs rather than fetched again,
and a container the server says is a leaf is not asked for a tree document.

Measured on a 211-container fixture: 134 containers and 549 requests inside three seconds, then the
wait for the next window — against roughly one container a second before.

**2026-08-30, nothing a navigation fetched worked in the desktop app.** Reported as "the rocketchat
profile pictures do not load", and the profile pictures were the visible corner of it.

An `<img src>`, an `<a download>` and a `<video>` send cookies and nothing else, which is why the
platform issues the media cookie (ADR 0007) and the download cookie (ADR 0101). Neither can reach the
desktop app's page: `LocalOrigin` takes every `Set-Cookie` off a proxied response and keeps it,
because the session lives in the main process. So those requests arrived at the server carrying
nothing and were answered 401 — every avatar, every inline image, and the installer link in Settings.

Measured, the same URL from both clients: `browser 200 application/pdf`, `desktop 401
application/json`. The proxy now puts the bearer it already holds back on exactly the requests those
cookies were scoped to — `GET`, under `/api/blobs` or `/api/desktop`, and never over one the page
sent itself.

**This also corrects the 0.1.3 note above.** The installer download from inside the app was reported
there as working on the strength of a `will-download` event; that event fired on the 401's JSON body,
with `getTotalBytes()` of 0. It was broken in exactly the same way, and by the same cause.

**2026-08-30, 0.1.5.** The walk's pacing and the credential a navigation cannot carry, both
main-process. Published for both platforms; feeds naming 0.1.5, downloads matching the files on disk,
and an older installed build offered `{available, 0.1.5}` then `{ready, 0.1.5}`.

**2026-08-30, the offline panel says how much, in both directions.** Reported bluntly, and fairly:
the panel was a sentence about a quantity, and it answered "paused after 134 containers" when a pass
ended for any of four unrelated reasons.

Two bars now. **Copying from the server** is containers finished over containers discovered — the
walk reports `discovered` as it goes, so the denominator grows the way a crawler's does and the bar
is honest at every moment rather than only at the end. **Sending to the server** is the outbox's own
count against the high-water mark of the batch it is draining, which resets when the queue empties.

And `stopped` is gone as a state. A pass that ends early always ends for a reason somebody can act
on, so `idle` carries the reason with it — "Waiting until the app has a signed-in window to copy
through", "The setting changed", "The app is closing" — and the rate-limit wait, which is the one
that looks most like a stall, is its own `waiting` state with the time it resumes, counted down in
the panel. The retry that picks up a stood-down pass went from ten minutes to one, because ten
minutes of a panel saying it is waiting, after the window signed in nine minutes ago, is its own bug
report.

`Progress` came from the shadcn CLI (CLAUDE.md §3); the version bumps it tried to make to
`@lucide/vue` and `reka-ui` on the way past were reverted, so only the two component files landed.

**2026-08-30, `0 of NaN` over a full bar.** The bars shipped in the shell and the shell updates itself
from the server (ADR 0039) — the main process does not. So the panel immediately found itself running
against an app that had never heard of `discovered`, divided by `undefined`, and drew a full bar
labelled `0 of NaN`.

Every number the panel reads is now checked before it is used, and **absent is distinguished from
zero**: an unknown total is a count with no bar ("3 copied"), not a bar drawn against the number
already finished, which would read "134 of 134" over a copy that had barely started. Verified against
a main process with the field stripped.

This is the shape every "the shell is newer than the app" bug takes, and it will keep happening: the
shell is always the newer half. A field added to a bridge payload is optional until every installed
app has been replaced, which is never.

## The desktop update is silent now (2026-08-30)

Reported: _"I do not like update functionality. On Windows this downloads an installer which is quite
weird user experience. I would like to have a completely silent background update."_

They were right, and the cause was four values in `packages/desktop/src/updater.ts`. ADR 0101 set
`autoDownload = false` and `autoInstallOnAppQuit = false` deliberately — "a download is somebody's
bandwidth" — and then `install()` called `quitAndInstall()`, whose default for `isSilent` is `false`.
On Windows that spawns the NSIS installer **with its window up**. So keeping an installed copy current
meant: open Settings, press Check, press Download, press Restart and install, and then click through a
setup wizard for software already installed and in the act of closing itself.

Now: `autoDownload = true`, `autoInstallOnAppQuit = true`, `disableWebInstaller = true`, and the one
remaining button calls `quitAndInstall(true, true)` — silent, and relaunching, which is the only reason
to press it rather than just closing the window. Checks are every six hours instead of daily (the
install happens on quit, so the bytes have to be there _before_ somebody quits), with the first at 45s
and a 30s retry while the check is still refusing for a reason that ends by itself — no server
configured, or no window signed in yet, which is the bearer the whole design borrows.

**The silent path was read out of electron-builder's own NSIS templates rather than assumed**, because
`oneClick: false` makes it a fair question: `installSection.nsh` honours `${isForceRun}` under
`${Silent}`, `assistedInstaller.nsh`'s `initMultiUser` selects per-user mode from
`HKCU\Software\<appId>\InstallLocation` with no page shown, `multiUser.nsh` takes `$INSTDIR` from the
same key, and `_CHECK_APP_RUNNING` sees `--updated` and waits for the app to exit instead of showing
its dialog. `perMachine: false` is what keeps UAC off the path entirely. ADR 0104 has all of it.

The settings panel is now a report rather than a console: no state in it asks for a click, `available`
is momentary, `ready` says when the install will happen, and the download draws a bar instead of a
percentage in a sentence. Verified in a real browser against the running stack with a stubbed bridge —
all eight states, the button hidden while something is happening, no layout jump, the bar at 41%
translated -436.6 of 740px, and `install` reaching the bridge. `packages/desktop/test/updater-silent.test.ts`
mocks `electron-updater` and covers the three defaults that were the bug; each was put back and each
test failed.

**This needs an installer to reach anybody.** `updater.ts` is main-process. A copy running 0.1.5 still
has the old updater, so the _last_ manual update is the one that gets somebody onto a build that never
asks again.

## 0.1.6 is released, and the silent update was watched happening (2026-08-30)

Built and published to the dev instance for both platforms:

| platform  | artefact               | size     | sha512 (first 16)  |
| --------- | ---------------------- | -------- | ------------------ |
| win-x64   | `Note Setup 0.1.6.exe` | 107.4 MB | `4gAo+98/NPTxpEGU` |
| linux-x64 | `Note-0.1.6.AppImage`  | 135.4 MB | `w1nxqC9awcsSqch/` |

Both digests were re-computed from the files on disk and match the channel files the instance serves.
`verify-package.mjs` passed on both (`every import resolves`), the publish `--dry-run` was read before
sending — it picked the NSIS installer over the portable `.exe` and 0.1.6 over the five older versions
sitting in `dist/desktop` — and the `releases:write` token was revoked afterwards.

**The update was verified by watching it happen, not by reading the state machine.** A second Linux
build was made from the _same commit_ with the version set back to 0.1.5, so it is the new updater in
an app the instance considers out of date. Driven headless with Playwright's `_electron`, signed in,
and then given exactly one instruction — `note.update({ action: "check" })`:

```
this build says it is version: 0.1.5
check -> {"state":"available","version":"0.1.6"}
  0.0s {"state":"available","version":"0.1.6"}
  0.2s {"state":"downloading","version":"0.1.6","percent":100}
  0.3s {"state":"ready","version":"0.1.6"}
closing the app — nothing below asks for an install
```

Nothing asked for the download; `autoDownload` did it. Then `app.close()`, and the file `APPIMAGE`
pointed at — staged beforehand as a copy of the **0.1.5** release, 141,932,421 bytes,
`XWOKPZ1WFOS9IhTp` — came back as 141,940,652 bytes, `w1nxqC9awcsSqch/`: byte-identical to the
published 0.1.6. The app replaced itself on the way out with nobody pressing anything, which is the
whole of ADR 0104.

**What that does not cover is Windows, and Windows is the platform that was complained about.** The
silent `/S` NSIS install cannot be executed on this box. What stands behind it is the unit test
asserting `quitAndInstall(true, true)` and the two flags (each put back, each test failed), and a read
of electron-builder's own NSIS templates — `initMultiUser` selecting per-user mode from the registry,
`multiUser.nsh` taking `$INSTDIR` from the same key, `_CHECK_APP_RUNNING` waiting on `--updated`
instead of showing its dialog, and `perMachine: false` keeping UAC off the path. The first Windows
copy to take this update is the first real test of it.

**Getting there still costs one noisy update.** A copy on 0.1.5 has the old updater, so the last
manual Download → Restart and install → setup wizard is the one that lands on a build that never asks
again.

## 0.1.7, and the silent update proved on the shipped artefact (2026-08-30)

Published to the dev instance for both platforms: `Note Setup 0.1.7.exe` (107.4 MB, `cdML0owM561wFuEe…`)
and `Note-0.1.7.AppImage` (135.4 MB, `jiD7QkyEaT6jEbO3…`). Feed digests re-checked against the files on
disk; `--dry-run` read first; token revoked after.

It carries one visible change, and it is there so that an update nobody sees can be seen to have
happened: **the panel now says which version this copy is.** `This copy · version 0.1.7`. That the one
panel whose subject is "this copy" could not name it was a gap on its own.

**The verification is no longer a stand-in.** 0.1.6 → 0.1.7 was run on the _published artefact_:
`Note-0.1.6.AppImage` unpacked with `--appimage-extract` and launched directly, so the binary under
test is the one the instance is serving rather than a rebuild that resembles it.

```
this build says it is version: 0.1.6
check -> {"state":"available","version":"0.1.7"}
  0.0s available 0.1.7
  0.3s ready 0.1.7
closing the app — nothing below asks for an install
```

The staged install target went from 141,940,652 bytes / `w1nxqC9awcsSqch/` (published 0.1.6) to
141,944,789 bytes / `jiD7QkyEaT6jEbO3JaRk` (published 0.1.7). One `check`, no download asked for, no
install asked for, and the app replaced itself as it closed.

Windows remains unexecuted here — the `/S` NSIS path stands on the unit test, the templates, and now a
Linux run of the same code. The first Windows copy to take this is still its first real test.

## 2026-08-31 — the tree stops offering what it cannot do

Three reports, and the third one turned out to be sitting on top of a fourth that made the shell
unusable in development.

**A row a person did not name no longer pretends otherwise.** Rename, Appearance…, Cut, Copy and
Delete were on every row in the tree. On a mirrored one each was between useless and untrue, and the
three failure modes are worth keeping apart, because only one of them looks like a bug:

- Reverted. `mediawiki`'s `ensureRow` writes the wiki's title back on every pass, and `rocketchat`'s
  room sync writes back the title **and the icon** whenever either differs upstream. A rename or a
  custom icon survived until the next check for changes.
- Meaningless. `rocketchat-group` ("Channels", "Discussions", "Direct messages"), `rocketchat-people`,
  `mediawiki-media` and `calendar-period` are shelves a plugin makes and names.
- **Kept**, which is the bad one. Nothing overwrites a `mail-message`'s title, so a rename stuck — and
  a message's title _is_ its Subject header, so search, the agent's `write-a-reply` skill and every
  reply built from one afterwards read a subject the mail does not have.

`containerTypeManifestSchema.derived` is the declaration; thirteen types carry it (the list is asserted
in `manifests.test.ts`, so a plugin that starts mirroring something new fails until it has said so).
It stops at the root of each mirror: a mail account, a chat server and a wiki site are a connection
somebody made and named, and renaming or disconnecting one is how you manage it.

It deliberately does not touch **New…**. That is containment's question and was already answered
right — a draft replying into a mirrored thread is exactly what mail is for. Checking that did turn up
one real hole: `mediawiki-page` declared no `contains`, so it defaulted to `"*"` and every mirrored
article offered to hold a new document.

**Making a container offline put no row in the sidebar.** ADR 0046 wrote the new container under its
own path and stopped, so the sidebar's next move — refetch the parent's children, which is how a row is
drawn at all — was answered from the copy with the listing from _before_. Offline nothing would ever
have corrected it, and it read as a create that had silently failed on the one path where a person
cannot try again. Its _own_ listing had never been written either, so the pane that opened asked for
children the copy had never seen and got a 503: a directory reporting a failure to be empty. Create,
rename, move and delete now amend the stored listings the same way they already amend the stored
container.

**And a new directory no longer opens.** A pane listing the nothing inside a directory made one second
ago is the tree repeating itself, and it stood between the person and the rename they were about to
type. Structural types are revealed where they were made; a document still opens as a permanent tab.

### The one that was in the way

`npm run dev` could not sign in at all. `packages/client/src/lib/native-contract.ts` re-exported the
contract number from `packages/client/native-contract.ts` — the **Vite plugin** that emits it, which
reads the build output off the disk — so importing it from `settings/DownloadsSection.vue` pulled
`node:crypto`, `node:fs` and `node:path` into the browser graph. Vite externalises those in dev: the
chunk threw on evaluation, the login POST returned 200, and the screen said "Something went wrong. Try
again."

A production build tree-shook the offending imports away and emitted `native-contract.json` correctly,
which is why `npm run check` was green throughout. The number now lives under `src/`, and the build-time
plugin imports it from there. **Raising `nativeContract` is now `packages/client/src/lib/native-contract.ts`**
plus the two desktop files; CLAUDE.md says so.

Verified in a browser, not only in the suites: menus read back item by item with their disabled state,
before and after, on a received mail, a mail folder and thread, a wiki site and page, a RocketChat
server, group, channel and message, and a directory for contrast. The offline half is
`packages/desktop/test/structure.test.ts` against the real `LocalOrigin` over real HTTP — this box has
no keyring, so the app itself cannot reach that code.

## 2026-08-31 — 4242 is the application, not a development server

`npm run dev` ran `vite dev` on 4242, and that quietly made half the desktop app
undevelopable against a checkout. `shell-source.ts` detects a shell with `/@vite/client` in it,
serves it live, refuses to write it down, and **deletes** any cache an earlier launch left — correctly,
because a Vite module graph _is_ the server and a cached `/src/main.ts` imports a dependency URL whose
hash died with the last restart. Pointed at 4242 the app therefore could never cache a shell and never
go offline, and nothing on screen said so: ADR 0039, 0041, 0043 and 0046 were all out of reach of the
one command anybody runs.

The `preview` block in `packages/client/vite.config.ts` had been written for exactly this and was
never wired up. Now `vite build --watch` feeds `vite preview` on `CLIENT_PORT`, so what answers at the
address `PUBLIC_ORIGIN`, the render service, `CLIENT_URL` and a desktop installation all name is the
shell as it ships — hashed assets, the real CSP, and `native-contract.json` beside `index.html`, which
is what the app's cheap "same build?" check reads.

**One client setup, deliberately.** No hot module replacement: a change is a rebuild — about two
seconds warm, eight from cold — and a reload. Watch for `built in …` on the `[shell-build]` lines
before reloading, or you are looking at the previous one. `npm run -w @note/client dev` is still there
by hand on `CLIENT_DEV_PORT` (4243) for dense CSS work, and nothing else knows that port exists.
`[client]` waits for `packages/client/dist/index.html`, because `vite preview` exits on an empty
`dist` and the supervisor reads any exit as a reason to stop everything.

### What running e2e on the real thing turned up

Two specs had been green for reasons that were not about the product, and both failed the moment the
suite met a built shell.

- The notification badge asserted `/^(oklch|rgb)/` on its tint. The production CSS minifier rewrites
  `oklch()` to `lab()` — the same colour, a syntax `vite dev` never emits — so the assertion was
  really about which pipeline served the stylesheet.
- The capture spec reset the layout and reloaded, expecting no tabs, and got two. `resetLayout`
  deletes what the _server_ has, and **a workspace is not on the server until somebody saves it**: the
  tabs were a `local-…` group in `localStorage`, which `load()` adopts before it asks the server
  anything. Clearing the keys and reloading does not work either — navigating away fires `pagehide`,
  the shell flushes its layout on the way out, and they are rewritten before the new document reads
  them. `resetWorkspaces` clears them from inside the new document with an init script.

Both are worth reading as a pair: the suite was measuring the development pipeline in one case and a
race in the other, and neither could have been found while 4242 was Vite. 125 passed, 0 failed.

## 2026-08-31 — the offline copy is keyed by the query, and nothing was testing that

The directory-made-offline fix earlier today was written against a request shape **nothing in the
product sends**, and the user found it in a minute: `GET /api/containers/:id/children` was still 503,
the pane still said it could not load its contents, and the row still did not appear.

`GET .../children` is asked with a `limit` by nearly everyone who asks it, and the number is the
caller's preference rather than anything about the answer — the sidebar and the directory plugin page
with 200, `editor-document`'s block source and three plugin views ask with 500, and the walk that
fills the copy stores 200. The copy is keyed by path _and_ query (`backfill.ts` says so out loud), so
one stored level was a miss for two callers out of three. `store/paths.ts` now drops `limit` from the
key on both sides and keeps `after`, which is not a preference but the name of a page.

**The tests were the other half of the bug**, and that is the part worth keeping. They wrote
`/children` and read `/children`, so both halves agreed with each other and neither agreed with the
caller. Putting the bug back did not catch it either — it dutifully proved the mechanism I had just
written. A cache test composed by the same hand that wrote the cache is not evidence.

### `npm run test:offline`

So there is a third suite. `e2e-offline/` is the real `LocalOrigin` with a real `LocalStore` under a
fake `SecretBox`, serving the shell out of `packages/client/dist` and driven by Chromium: everything
except Electron. A throwaway proxy sits in front of the API and closing it is what "offline" means, so
the dev stack is never touched. Five tests, about fifteen seconds, each red without the fix it is
about — the row appears with its rename open and opens no tab, its contents read as empty rather than
as a failure, it survives a reload, a rename survives one, the queued create lands when there is a
server again, and no service worker is asked for.

It had to be a third suite: the browser suite owns a stack and deletes fixtures, and `e2e-desktop`
launches Electron, which on a box with no OS keyring is constructed with **no local copy at all** and
quietly behaves like a browser tab with a proxy. That is why nothing was covering this.

Two things the harness has to get right, each of which cost a round: the shell needs a stubbed
`window.note` or it believes it is a browser tab and tests a different product, and going offline has
to drop live connections — `server.close()` waits for open sockets, the sync socket is a WebSocket and
by design does not end, so an awaited plain close never resolves and the run hangs somewhere
unrelated.

### And the service worker

The same report carried a 404 for `/sw.js?build=…&mode=…` on every launch. Serving it would have been
the wrong fix: the main process already answers from `ShellSource` and `LocalStore`, so a worker there
is a second cache in front of that one, filled from it. And it would not even be one cache — the
loopback origin takes a fresh port every launch, so each launch registers a new worker on a new origin
and abandons the last one's in the profile. The shell now registers none when `window.note.desktop`
is true.

## 2026-08-31 — offline takes away what needs the server, and 0.1.10 carries the other half

**The report was two failures wearing one face.** With the network to this machine cut, the
connection dot never went red and Check for updates "did nothing".

- **The dot was never there.** It, the update notices and the fast dead-socket detection are all in
  `packages/client`, which is fetched from the server and cached (ADR 0039) — so they need no
  release, but the app only picks up a new shell on a launch where it _can reach_ the server.
  Offline it serves `fromCache("/index.html") ?? fromBundle(...)`, and the bundled fallback was baked
  into the installer. An app that has not started online since the shell changed is running one
  without the feature in it. This is the ADR 0101 rule from the other direction: the client half
  reaches everybody eventually, but not while they are offline, which is exactly when they look.
- **"Sign in first" was a network failure wearing a session's clothes.** `LocalOrigin` records a
  bearer only from a real request the window made through the proxy and deliberately never records an
  offline session token, so a copy that _started_ offline has none — and from inside `Updater` "not
  signed in" and "cannot reach anything" are one observation. It now keeps the outcome of every
  upstream attempt (`seemsOffline`), on the ordinary proxy path _and_ in `forwardJson`, because a
  structural change or a deferrable send returns before the ordinary path is reached.

**And the general form, which is what the report was really about.** Twenty plugin actions across four plugins go
through `core.rpc`; exactly three may be queued (mail `send`, `sendInvitation`; rocketchat `send`).
The agent is not among them — it reaches the server through `core.request`, so the guard does not
cover it and its Send button is disabled directly.
The guard is at the call, not on the buttons — the list of who may wait is the manifest's, already
published to the shell for the offline half to read — and `core.reachability` lets a plugin take a
control away before it is pressed rather than after. The agent's Send is the first to use it; its
composer stays live, because a draft written offline is the thing somebody wants waiting for them.

Everything is silent on `connecting`. A reconnection is usually over before a click lands.

**Published `0.1.10` (win-x64)** — it carries the two desktop-half fixes that 0.1.9 could not
(`6bff98b` children-listing cache key, `d42eac0` delete with no server) plus the updater fix.
Verified the way ADR 0101 asks: sha512 of the served feed against the bytes on disk, and a full
112,643,407-byte download **through 4242**, the address the app is actually pointed at.

Still open, unchanged: the queued-send indication (mail and rocketchat resolve with `{queued:true}`
and no UI reads it), and the same behaviour when RocketChat or the mail server is down while Note is
up, which has no server-side retry queue at all. The remaining online-only plugin buttons — the
`refresh` actions in mail, rocketchat and mediawiki, and literature's lookups — now fail with a clear
message rather than being disabled up front.

## 2026-08-31 — an answer is not proof the server answered (0.1.11)

**The offline half was never entered, and the app fell back to the sign-in screen.** Reported as
"offline detection is still broken", with a console full of 401s on every startup route
(`/api/containers/roots`, `/api/plugins/runtime`, `/api/notifications`) and nothing saying offline.

The 401 was the whole clue: the two failures already covered — a refused connection and a silent one —
both make `fetch` **throw**, and the proxy's entire test for "is the server there" was whether a
request came back. What sits between a machine and this server is not always a wire. A forwarded port,
a dev tunnel, a captive portal and a reverse proxy with a dead upstream all _reply_ when the far end
is unreachable, so `fetch` resolved, the copy was never consulted, and the 401 on `/api/auth/refresh`
read as a dead session — the app offered a login form while holding a complete copy of the workspace.

There is no header to check. The platform stamps nothing that identifies it, and reading helmet's
defaults as a signature would be inventing one. What it does do without exception is answer every
failure as `{"error":{"code":…}}`, which nothing in between has heard of. So on the handful of
statuses an intermediary invents (401, 403, 407, 502, 503, 504, 511) the **body** decides, and an
answer that could only have come from something else takes the path a refused connection takes. The
fallback is extracted rather than duplicated: the two are one situation, differing only in how loudly
the network lied.

`e2e-offline` gained `goRude()` — a proxy that answers 401 instead of failing — and two tests: the
copy answers through it, and a **genuine** 401 still reaches the window. Without the second, an
expired session would answer from the copy for ever and nobody could ever be signed out.

Also in this round: `rocketchat.react` and `rocketchat.edit` are deferrable (the pinned list in
`manifests.test.ts` is the record of that decision), and a prompt written in an agent chat with no
server now waits in the transcript and is picked up on reconnect — its queue is in the chat plugin,
not the outbox, because `agentSend` is a socket frame rather than an HTTP request. A **draft** chat is
the exception and says so: its first message creates the chat over HTTP and switches the tab to what
comes back, so there is an id the caller reads, and an action whose result is read may not wait.

**Published 0.1.11 (win-x64)**, verified the way ADR 0101 asks: sha512 against the bytes on disk and a
112,644,716-byte download through 4242.

## 2026-08-31 — the third way to be offline: a request that hangs (0.1.12)

**"The web requests are just stuck in pending state."** A sidebar item that never expanded, a chat
that only ever said loading, and a green connection dot throughout. A restart was healthy, which was
the clue: this is the **transition**, not the state.

There are three ways to be unreachable and the app now handles all three. A refused connection
**throws**. A tunnel with nothing behind it **replies** (fixed earlier today). A network that goes
while connections are established does neither: undici keeps its sockets pooled, so the next request
is written into one whose peer is gone and simply waits — `fetch` never settles, nothing gives up, and
the copy is never consulted. A fresh process has no pooled socket to a dead peer, which is exactly why
relaunching looked like a fix.

`firstByteMs` (10s) is now a deadline on **time to first byte**, not on the whole request: clearing
the timer once the headers are in leaves a 500 MB attachment as long as it needs. It goes on the
ordinary proxy path, on `forwardJson` — where the outbox is standing right there — and on the
backfill's walk, which stops for good on one hung socket.

**The green dot had the same cause and needed no separate fix.** When new connections are dropped but
the established socket keeps flowing, the sync socket is genuinely alive and has nothing to report:
the indicator was not wrong about the socket, it was answering a question nobody asked. What settles
it is the offline header on an answer served from the copy — and until a request could come back,
there was no answer to carry it.

`e2e-offline` now has **four** ways to be unreachable, and they are not interchangeable:
`goOffline()` refused, `goSilent()` swallowed with no close, `goRude()` answered by an impostor,
`goStalled()` new connections dropped with the socket left alone. Anything touching reachability
should be tried against all four.

Also fixed: the offline settings panel drew the _default_ policy while waiting for the answer —
"What you have opened" highlighted above "Using 0 B for 0 items on this machine" — then swapped to the
real one. A default is a sensible thing to apply when nobody has chosen and never a sensible thing to
display as though somebody had. The test slows the bridge deliberately, because the real answer
arrives too fast for the flicker to be caught otherwise.

**Published 0.1.12 (win-x64)**, verified through 4242: 112,645,752 bytes, sha512 matching disk.

## 2026-08-31 — asking, rather than waiting to find out (0.1.13)

Three complaints with one shape: **the shell only ever learned it was offline from a header on a
request it happened to make**, and a window nobody is touching makes none.

- _"Without me clicking on anything, it does not even detect offline after 30s"_ — now about ten
  seconds, untouched. `state/probe.ts` asks `/api/health` every 8s while visible, 4s while offline,
  and immediately on `visibilitychange`. The socket cannot answer this: when new connections are
  dropped and established ones keep flowing, the sync socket is **genuinely alive** and answers every
  heartbeat truthfully. It is not the product's connection, it is _a_ connection.
- _"Once offline, even when there is network it does not come online for a rather long time"_ — the
  same question backwards, three seconds now. The offline mark is only cleared by an answer that does
  not carry it, so a window with nothing to ask stayed offline. Asking more often while offline is not
  tuning: online this is a smoke alarm, offline somebody is waiting.
- _"A 20s hang is still a lot"_ — `firstByteMs` (10s) is for **doubt**, and after a failure there is
  much less of it: `firstByteAfterFailureMs` is 2s, and with the probe running the first click is
  usually already in that state. `/api/health` gets `probeMs` of its own, because a probe that waits
  ten seconds _is_ the delay it was meant to measure.

The probe carries its own `AbortSignal`, which is not decoration: in a browser nothing sits between it
and the network to give up on it, so without one the first probe into a stalled network would never
settle and the timer chain would stop on the one occasion it exists for.

**And the plugin assets.** Offline, the drawing plugin waited on `Excalifont-Regular.woff2` and then
failed — the container reads as broken rather than the file as absent. `frontend.files` is what the
copy fetches in advance and it was read off the **rollup bundle**, but a file copied in `writeBundle`
is not in the bundle: Excalidraw's own vite config copies its fonts out of the library there, because
the alternative is the library fetching them from a CDN that `connect-src 'self'` blocks. 25 of its
204 files were invisible this way. `scripts/vite-note-plugin.mjs` now reads the output directory in
`closeBundle`, after every `writeBundle` has run, so what is declared is what is there by
construction. Any plugin copying a font or a wasm blob is covered without having to remember to say so.

**Published 0.1.13 (win-x64)**, verified through 4242: 112,648,552 bytes, sha512 matching disk.

## 2026-08-31 — a backoff is a guess, and an answer is not

_"When I start offline and then there is a connection available, it goes online again. However, when
it starts online and transitions to offline, even after waiting for 2min it does not reconnect
automatically."_

**The asymmetry is the diagnosis, and it is the reconnection ladder.** `reachability` asks two things:
the desktop app's offline header, and the sync socket. The probe above clears the first within a probe
interval — but the second is on exponential backoff, and `looksOffline` turns a socket that is merely
_waiting_ into a red dot. A window that has just started has climbed one or two rungs and comes back in
a second; a window that has been offline for a minute is at the top of a thirty-second ladder, waiting
out a timer while holding proof, in its hand, that the server is answering.

So the probe now empties the ladder: a `/api/health` that comes back **without** the offline header —
from the server, not from the copy — calls `connection.reconnectNow`, which was already the door for
the two other moments when waiting out a backoff is the wrong thing to do (`window online`, and the
window being looked at again). This is the third and the strongest of them: those two are guesses about
the network, this is an answer from the server. It does nothing while a socket is open or being opened,
which is what keeps a probe every four seconds from becoming a reconnection every four seconds.

Measured untouched after a minute offline: **9.8s and 16.0s before, 3.8s after.** `e2e-offline` grew
"comes back promptly after a long spell offline, untouched", which sits there for the minute first —
every test before it went offline for _seconds_, and a socket that has failed twice is a second away
from trying again, so none of them was measuring the ladder at all. The ten seconds of
successful-but-still-red were caught with `OFFLINE_LOG=debug`, which turns on the origin's own account
of every request it is asked for: the probes stopped being logged as failures well before the dot
changed colour, and that gap was the whole bug.

Client-side, so no release — but like anything in `packages/client` it reaches an installed app only on
a launch where that app can reach the server (ADR 0039).

## 2026-08-31 — the socket nobody was watching (0.1.14)

_"This did not fix anything. Even worse, when in this pseudo-online mode now every loading rocketchat
channel takes 10s or so."_

Correct on both counts, and the first one is the more interesting: **the fix above is inert in the
desktop app.** The window's socket ends in the main process (ADR 0042), on loopback, and stays open
through anything the network does — so `looksOffline` is never true there, `reconnectNow` finds a
socket that is open, and a backoff ladder that measured beautifully in `e2e-offline` does not exist on
the machine the report came from. The suite could not say so, because **it never wired the gateway**:
with none, the origin forwards `/api/ws` byte for byte and the window's own socket is the one that
dies. Two rounds of reasoning about a socket the product does not have.

**The socket that can die is the app's own, and it had nothing watching it.** No heartbeat, no
deadline on connecting, and only a `close` event to schedule the next attempt — while a network cut at
the network layer closes nothing. So it sat in `OPEN` for ever, and `connectUpstream` will not build a
second one while the first exists: sync stopped permanently, silently, and the dot went green the
moment the HTTP probe got through. Quitting and reopening was the only thing that ever fixed it,
because it is the only thing that ever built a new socket — which is exactly what the reporter said
two rounds ago and I read as being about a _transition_.

The browser client learned all of this already; the lesson simply landed on the wrong socket. So the
gateway now has the same heartbeat (`ping`/`pong`, any inbound frame disarming it), a deadline on an
attempt that never opens, and `terminate` rather than `close` for a peer that will not answer. Noticed
in **8.9s**; back in **0.4s**, because the origin passes on any answer it gets from the server —
proof, where a backoff is a guess — and that proof outlives a handshake that started while the network
was still gone.

**And what was written while it was down.** Everything that is not `sync` was forwarded when there was
a server and dropped when there was not: right for presence, wrong for a prompt somebody typed. The
shell cannot protect it either — it hands the frame to a socket that is open and believes it sent.
Held in the gateway now and flushed on the welcome, bounded at fifty, exactly as the window's own
`Connection` holds frames until its socket is welcomed. Found by wiring the gateway into the suite: the
offline-prompt test went red immediately, and it was right to.

**The ten seconds.** `forwardJson` had `firstByteMs` written into it while the ordinary path had moved
to `deadlineFor`. Every plugin call goes through it — not only the sends the outbox exists for,
because the action's name is in the body and reading the body is how it finds out — so a window that
already knew it was offline still spent the full patient ten seconds on each one. A channel list, a
member list and a message page, each waiting out a deadline meant for a server nobody had reason to
doubt yet. **2.0s** now.

**And impatience must not arm itself.** Any failure used to arm the two-second deadline, and that
deadline is itself a cause of failure: a server reachable but slower than two seconds failed, which
armed the two seconds, which failed the next request. A rule that feeds itself, and a plausible
reading of "pseudo-online mode" all on its own. A failure now counts only when the request had room to
succeed — the probe, whose deadline nothing else can shorten, or one that waited the full patient
deadline — and any answer at all clears it.

`e2e-offline` is now wired as `main.ts` wires it, gateway and outbox both, and is 20 tests. Three are
new: a plugin call answering as fast as anything else, the app noticing its own socket has died and
building another, and the prompt that survives the moment the shell believes it is online before the
gateway does. Each was checked by putting the defect back — without the heartbeat the gateway reports
`online: true` for a full thirty seconds into a black hole.

**Published 0.1.14 (win-x64)**, verified through 4242: 112,652,961 bytes, sha512 matching disk.

## 2026-08-31 — stop guessing: let the app say what it believes (0.1.15)

_"Still broken. I think its time for debug logging I can provide you."_

Right on both counts. Three rounds of this fault were diagnosed from the outside and answered wrongly
three times, and **every one of those answers was about something the application knew for certain and
had no way to say.** The half that knows is the main process: invisible from the window, writing to a
file on a machine nobody debugging it is sitting at. Reasoning harder was not going to fix that.

**Settings → Diagnostics**, one report and one Copy button:

- What this window believes — reachability, the offline header, the socket, the last probe and what
  came back from it.
- **What it has seen**, which is the part a snapshot cannot give: a trail of reachability and socket
  transitions with the probe's results in among them. Every fault in this sequence has turned on an
  _order_ of events rather than on a state.
- **Which build of the shell it is running.** A client-side fix reaches an installed app only on a
  launch where it could reach the server (ADR 0039), so "is the fix even in the thing you are running"
  is a real question, has already mattered twice, and could not be answered from inside the window.
- What the app believes: the origin's verdict and its ages in seconds, whether the gateway's socket is
  `ready`, `connecting` or `none`, its attempt count, what it is holding for the server, the outbox
  depth, the copy's mode.
- The last four hundred lines of the app's log, and the path to the rest.

The log is a **ring in memory**, and it keeps every level whatever the file is set to. A flag somebody
has to turn on before reproducing costs a round trip with a person who has better things to do, and an
intermittent fault does not always come back on request — so the last few minutes are always there to
be handed over.

`diagnostics` is optional on the bridge for ever, and an app older than the shell says so **in words**:
a report that looks complete while missing the half that knows is worse than no report at all. That is
the second half of its test. And `localStorage.noteDebug = "1"` turns the shell's own console logging
on in a production build, because the packaged app is where faults happen.

**Published 0.1.15 (win-x64)**, verified through 4242: 112,660,642 bytes, sha512 matching disk.

## 2026-08-31 — what the log said (0.1.16)

One `desktop.log` from the reporter's machine settled in a single reading what three rounds of
reasoning had got wrong. Three faults in it, all of them real.

**1. The app cannot renew the credential its socket signs in with.** Every fifteen minutes:

```
17:27:27 warn the server closed the socket before welcoming this app  code=4002 "Invalid access token"
   … thirty-nine more, over twelve minutes …
17:39:19 info connected to the server
```

The token this process signs in upstream with is whatever a window last said hello with, and an access
token is good for minutes. So the server closed the socket and the ladder dialled again with the same
dead token — twelve minutes in the first burst, then again at 17:54, 18:09, 18:25. **Invisible
throughout**, because the window's own socket ends in this process and stayed open.

It recovered by _accident_. The window's `ping` was forwarded upstream, so with no upstream no pong
came back, the shell concluded a socket that was working perfectly had died, dropped it, and opened
another — whose hello carried a fresh token. An accident holding up a feature, at the cost of a
reconnect every six seconds for as long as the server was away. The ping is answered here now, where
that socket ends, and a refusal asks the windows for a better credential with `reauthRequired` — the
protocol's own word for this, which the shell has always answered. Only a _different_ token dials
again; retrying with the one just refused is how a rejection becomes a loop.

**2. Pseudo-online, named exactly.** The other interesting stretch is two and a half minutes of `1006`
on the socket while every request came back perfectly — the web forwarded, upgrades refused, which is
a tunnel shape. The shell had no way to know: everything it could see was working. The gateway reports
its state over the bridge now and `reachability` reads it — `connecting`, not `offline`, because the
server is right there and it is the live half that is missing. _"Reconnecting — live updates are
paused"_.

**3. The fallback could throw.** `answerWithoutServer` read the local copy without a guard, so a store
closed on the way out threw `database is not open` past the 503 and into the server's catch-all: a
**502 with no offline header**, which reads to the shell as the _server_ having answered. On
`/api/health`, which is the one request the whole verdict is built from.

`e2e-offline` is 22 tests, with a mode for the shape in the log — requests forwarded, upgrades refused
— and a harness stub that answers `server()` from the real gateway. Both socket fixes were checked by
putting them back out: without them the app never asks for a token and never answers a ping.

**Published 0.1.16 (win-x64)**, verified through 4242: 112,663,515 bytes, sha512 matching disk.

## 2026-08-31 — the app dismantled itself and kept running (0.1.17)

Seven lines, two minutes after a clean launch:

```
19:29:43 info  connected to the server
19:31:46 info  nothing came back within the deadline …   path=/api/health
19:32:45 warn  the local copy could not be read           path=/api/health
               database is not open
```

**Nothing had quit.** The teardown ran on `before-quit` — the event that can be _cancelled_, by this
handler itself while it holds the quit for a last checkpoint, and by anything else in the process with
an opinion. A cancelled quit left an app still running and still serving its window, with its local
copy, its outbox and its socket to the server already closed. Every offline answer after that is a
503, and the shell cannot tell that from a server that has gone: exactly the reported fault, and
exactly why closing and reopening always fixed it.

It is on `will-quit` now, which fires only once the quit is really going to happen — fully alive or on
the way out, never the half-dismantled thing in between. And the quit is never held open while an
installer waits for this process to exit (ADR 0104): the index is a cache and can be rebuilt, an
interrupted installation cannot. **Not covered by a test, and said plainly rather than papered over:**
it is Electron's own lifecycle, the desktop suite cannot cancel a quit, and the fix is shaped to make
the state unreachable rather than to catch it.

**And far more logging, which is what was actually asked for.** Every one of these was missing while
the fault it explains was being guessed at:

- the quit being asked for, the last window closing, the window closing, the renderer going away, the
  window going unresponsive and coming back, a subresource failing to load;
- **the operating system suspending and resuming.** A machine that has slept wakes with every socket
  dead on the far side and nothing having closed them — the exact shape of everything in this area,
  and until now indistinguishable in the log from a network that simply went. Resume and unlock now
  nudge the socket as well as being recorded;
- the updater's every state, because an update installs on the way out and "what was the updater
  doing" is a question about anything that happens near a quit;
- the store saying when it is closed, which is the line that would have ended the round above in one
  reading;
- `still cannot reach the server` every thirty seconds with the duration on it. A log that says
  "offline" once and then goes quiet cannot be told from the log of an app that stopped running.

The file rotates at 8 MB keeping one previous, and **Settings → Diagnostics can turn it up to `debug`
at runtime** — every request, without asking anybody to set an environment variable, which on Windows
means starting the app from a terminal, which is a different application from the one they have the
problem with.

**Published 0.1.17 (win-x64)**, verified through 4242: 112,667,319 bytes, sha512 matching disk.

## 2026-08-31 — slow to come back was never coming back (0.1.18)

_"I made the server offline and then online again, but it never reconnected."_

**"Gone" and "slower than I am willing to wait" are the same observation from inside the app**, and the
only way to tell them apart is to wait longer — which is exactly what an app that has already decided
to be impatient will not do. A server behind a tunnel, a forwarded port or a VPN is slow on its _first_
request while the thing underneath it is rebuilt. That is the one request that would have proved it
was back; it was cut off at seven seconds, and the failure kept the impatience armed. A rule that
feeds itself — and the reason restarting the app always worked, because a fresh process has never
failed and so waits the full ten seconds and gets through.

Patience now grows with the length of the outage. Under a minute this is still "is it there" and stays
brief; past a minute the question has become "is it _coming back_", and that one is worth twenty
seconds of nobody waiting. The window's own backstop moves out of its way (25s).

Reproduced before it was fixed: with the escalation taken back out, an app that has been offline for a
minute never reconnects to a server answering in nine seconds. Ninety seconds of red dot beside a
working network — the report, in a test.

**And the field the log was missing.** `fetch` reports every network failure as the same three words,
`TypeError: fetch failed`, and puts what actually happened in `cause` — which the logger dropped. A
refused connection, a timeout, a DNS failure and a deadline of our own all reached the log as one
useless sentence, and a whole round went on being unable to say which. Causes are serialised now, two
deep, with `code`, `errno`, `syscall`, `address` and `port`:

```
connect ECONNREFUSED 127.0.0.1:45999      ← nothing is listening
The operation was aborted due to timeout  ← we cut it off; the deadline is on the same line
```

The window's own trail goes into the app's log over the bridge, so one file has both halves on one
clock — what the window believed and what the app was doing, which until now lived in two places, one
of them a browser console nobody has open on the machine where it happens. And the updater speaks only
when it changes, rather than repeating itself every thirty seconds and doubling the length of the log
of an outage.

**Published 0.1.18 (win-x64)**, verified through 4242: 112,669,259 bytes, sha512 matching disk.

## 2026-09-01 — the question with nothing of ours in the answer (0.1.19)

The diagnostics report settled what a week of reasoning could not. The app had held a **live,
ping-answered socket to the server for 835 seconds** — `gateway.online: true`, `awaitingPong: false`,
`secondsSinceAttempt: 834.9` — while every HTTP request ended the same way:

```
still cannot reach the server   deadline=20000   AbortError
```

So the server was up and answering, and only _new requests_ were dying. And from inside `fetch` those
look identical whether nothing is listening, something accepted and never spoke, or **our own HTTP
client never dialled at all**. Three faults, three different owners, no way to choose.

So the proxy opens a **bare socket** to the same address and says what happened — connected, refused,
or timed out. Nothing is sent, nothing is read; it runs on the first failure and then on the
thirty-second rhythm of the line beside it.

**And when the answer is "connected" while requests keep failing, the app acts on it.**
`setGlobalDispatcher` — which `VpnRoute` calls — replaces the client every `fetch` in this process
uses, and if what it points at cannot carry traffic then every request hangs while a socket opened
earlier goes on working perfectly. That is the observed state exactly, and it is what restarting the
app has always fixed. On that evidence and only that, the HTTP client goes back to a fresh direct one,
and a tunnel that was up is stood down so `auto` decides again from what is true now.

**The VPN said nothing in the log and nothing in the report.** It is the one thing this process does to
its own networking, it changes where every request goes, and it was invisible — which is most of why
this took as long as it did. Every state change is logged now, the dispatcher swap loudest of all, and
the diagnostics carry it.

Both halves are tested against a server that accepts connections and never says a word: the bare
socket reports `refused` on a dead port, and `connected` plus a failing proxy puts the HTTP client
back on the direct path.

**Published 0.1.19 (win-x64)**, verified through 4242: 112,671,315 bytes, sha512 matching disk.

## 2026-09-01 — a client that has never failed (0.1.20)

Two facts from the reporter close off everything the last three rounds assumed: **no VPN**, and the
outage is a port forward switched off and on again. So the dispatcher theory is dead — and the shape
in the report is unchanged. A live socket to the server for 835 seconds beside `AbortError` on every
request, and restarting the app is the only cure anybody has found.

**"Restarting is the only cure" has a precise meaning: use a client that has never failed.** Everything
in this process shares one pooled HTTP client, and a client can get into a state that no request of
ours can get it out of. From inside `fetch` that is indistinguishable from a network that has died —
which is why five rounds of reading failures could not tell them apart.

So while the proxy believes the server is unreachable, the probe — the one request whose whole job is
to decide — dials **fresh and unpooled, sharing nothing** (`dispatcher` per request, which the
built-in `fetch` honours). Coming back is now structurally independent of whatever state the shared
client is in, at a cost of one connection every few seconds during an outage. Not while a tunnel is
up: through one, direct is the wrong way out, and `route.direct()` is what says so. And when that
probe answers while nothing through the shared client does, the shared client is replaced. **That is
the restart, without the restart.**

Beside it, the evidence — because a fix nobody can see working is one that has now been shipped four
times this week. On failure the proxy opens a bare socket, and if that connects it sends one plain
`node:http` request on an agent of its own. Three outcomes, three owners, one line in the log:

| what it says                           | who it is                                                 |
| -------------------------------------- | --------------------------------------------------------- |
| `tcp: refused`                         | nothing is listening; the app is right                    |
| `tcp: connected`, `control: timed out` | something accepts and never answers; the fault is between |
| `tcp: connected`, `control: answered`  | only _our_ requests fail; ours — and now acted on         |

Both halves are tested, **including the counter-test**: a server that accepts and never answers must
not be read as our fault, or the cure gets applied to a network that is genuinely broken.

**Published 0.1.20 (win-x64)**, verified through 4242: 112,672,346 bytes, sha512 matching disk.

## 2026-09-01 — it is not the client, and now it says so (0.1.21)

The report answered the question 0.1.20 was built to ask:

```
tcp: "connected", inMs: 1,  control: { answered: false, why: "ECONNRESET", afterMs: 3 }
tcp: "connected", inMs: 2,  control: { answered: false, why: "timed out",  afterMs: 8006 }
```

A plain `node:http` request on a fresh agent — sharing nothing with the pooled client — fails exactly
as everything else does. **It is not this app's HTTP client.** Something on `localhost:4242` accepts a
connection in one millisecond and never delivers it, and the first failure of the outage names it
outright: `UND_ERR_SOCKET: other side closed`. Five rounds of theories, ended by two lines.

So the app says it in a **sentence** now, rather than leaving three numbers for somebody who already
knows how to read them — `nothing is listening there`, or `something accepts connections and does not
answer — a forwarded port, a tunnel or a proxy whose far end has gone`, or `requests answer on a
connection of their own; this app's HTTP client was the problem`. `origin.lastCheck` carries it into
the report. Every fault in this area has been reported as "it says offline"; which of the three it is
turns a report into an instruction.

Two more things the report showed:

- **`localhost` is two addresses and nothing said which one answered.** On Windows it resolves to
  `::1` before `127.0.0.1`, so a forwarder left listening on one family accepts every connection while
  the working one is on the other — indistinguishable in every line above. The bare socket records the
  address it reached, and when the control request fails each family is asked separately.
- **`shell build: unknown`**, because the window fetched `native-contract.json` to find out — and a
  window whose whole complaint is that requests do not complete is exactly the one that gets nothing
  back. The app has the stamp on disk and answers it now.

**Published 0.1.21 (win-x64)**, verified through 4242: 112,673,669 bytes, sha512 matching disk.

## 2026-09-01 — it was the VM, and most of the week comes back out (0.1.22)

_"It actually was a bug in the transportation layer of the VM with stale connections."_

**The app was right every time it said it could not reach the server.** Everything from 0.1.19 on was
built to find something on this side of the wire, and there was nothing there. The entries above are
left standing because they are what happened, and this is the correction beneath them.

Taken out — 954 lines against 23:

- **Settings → Diagnostics**, the report, the window's trail, the `noteDebug` console flag and the IPC
  behind them; the log ring, the runtime level and the file rotation, all of which existed to make
  that report worth sending.
- **The lifecycle and power logging**, the updater's running commentary, the store's closing line, the
  VPN's state changes, and `still cannot reach the server` every thirty seconds.
- **The bare socket, the control request and the per-family check.** They did their job — the report
  they produced is what identified the transport layer, in one line, after five rounds of theories —
  and they earn nothing now the answer is known.
- **The unpooled probe dispatcher and `resetHttp`**, the fix for a wedged HTTP client that the control
  request then proved was not happening; and **the escalating probe deadline**, the fix for a
  slow-to-return server that was not happening either.

Kept, because each fixed something that was really wrong and has a test that fails without it: the
gateway's heartbeat and the credential it could not renew, the frames held for a server that was not
there, the teardown that outlived its own quit, one deadline asked for rather than remembered, an
impatience that cannot arm itself, the guard on reading a closed copy, and the connection dot telling
the truth about a socket the window cannot see. `error.cause` stays in the log too: "fetch failed"
with the reason thrown away was a bug in the logger, not a diagnostic.

**What to take from it.** The instrument was worth building and was worth removing. What it cost was
built one release at a time on the strength of a theory each time; what it earned was one line —
`tcp: connected, control: { answered: false }` — that could have been the first question rather than
the sixth. When an app insists it cannot reach something, ask what a plain socket does, before
explaining why the app might be wrong.

**Published 0.1.22 (win-x64)**, verified through 4242: 112,657,765 bytes, sha512 matching disk.

## 2026-09-01 — "Everything" copied everything except the documents

_"The desktop app is in the mode sync everything; however, when I open documents that I have never
opened, I just see an empty document if in offline mode."_

**The walk could not fetch a single document, and said it was finished.** `GET
/api/containers/:id/crdt` was `requirePluginService` (ADR 0036) on the reasoning that a browser has
the document over the sync socket and no business with somebody else's bytes. True, and too wide by
exactly one caller: the "Everything" walk carries the **window's user bearer** — it has no credential
of its own — so every snapshot request on the instance came back `401 Invalid service token`.
Confirmed in one line against the running server before anything was changed.

`Backfill.document` swallowed that with a bare `continue`, and `Backfill.request` had already
flattened every status to `undefined` before it arrived, so the pass reported `done` with a full bar.
The copy held every row, listing, text projection and blob on the instance and not one document. A
container nobody had opened before therefore opened **blank** — the precise failure the setting is
bought to prevent, in the one mode that promises it will not happen.

- **The route is `requireUserOrService`**, with `requireActor(…, "view")` deciding what each may read.
  No new exposure: `ws/sync.ts` hands the same bytes to anyone `acl.resolve` answers for, so it is the
  same door with the same guard. The `PUT` is untouched and stays a service's alone. ADR 0036 and
  ADR 0103 both carry the amendment.
- **The snapshot is fetched and not kept.** ADR 0103 said it went into the peer "rather than kept as a
  response"; `warm` kept everything, so each document was also cached as base64 under a URL nothing
  reads — a second copy, a third larger than the one that gets used. `warm(path, { keep: false })`.
- **The watermark is versioned.** A watermark is a claim about a walk and is worth what that walk was
  fetching. Every copy carrying version 1's has no content in it, so it counts as no watermark and the
  next launch walks again — otherwise somebody who already chose "Everything" and already waited would
  install the fix and wait up to six hours more.
- **A refusal is said out loud**, once per pass: _the server will not give this copy its documents;
  containers will open empty offline_. A walk that cannot fetch documents is otherwise indistinguishable
  from one that worked.

**Why nothing caught it, which is the part worth keeping.** The desktop suite drives a fake server and
the fake answered `200` — it asserted the walk copies documents, and it did, into a mock, while the
platform refused every one. The server suite exercised the route with a service token: the credential
that always worked. Neither was wrong about what it tested; between them was the one combination
nobody ran. `e2e-offline` now closes it — the real walk, the real route, the real peer, the real shell,
opening a document that has never been opened with the proxy shut. It fails on the old route.

Wiring that test found a second instance of the same gap: the harness had never run the **plugin asset
pass** (ADR 0105) that `main.ts` runs on every setting that keeps anything. A document whose bytes are
in the peer still opens blank if the code that draws documents is not on the machine, and it looks
identical from outside — a pass was spent proving the words were missing when what was missing was
`dev.note.document`.

**Also:** the document measure is 84rem, up from 56rem, on both surfaces at once (asked for as "50%
higher"). Verified in the browser rather than in a test — content 1239px wide in a 1600px window,
against a 896px cap before.

**The server half is the one that matters** and reaches every installed app as soon as the instance is
updated: 0.1.22 already asks for the right URL and will start getting answers. A new installer only
buys the immediate re-walk, the halved disk cost and the warning.

## 2026-09-01 — the platform has a surface, and the offline side has to answer for all of it

Asked for after two bugs in one day had the same shape: _"what I would like is an abstraction layer
that sits in between and has two backends — one for the real server, and one for whatever is
happening in the desktop thing."_ ADR 0107 answered a smaller question and was superseded within the
hour by [ADR 0108](adr/0108-the-platform-has-a-declared-surface-and-two-backends.md), which is what is
built here. Stages 1–3 of four; stage 4 stays deferred.

**The layer already existed.** ADR 0039 made HTTP the seam and gave it two backends, the server and
`LocalOrigin`. What it never had was a declared surface, so both sides implemented it by convention
and the convention lived in prose.

- **`@note/protocol/routes.ts` names all 113 routes** — method, pattern, and the credential the
  platform accepts — and `url()` is the only place either side assembles a path or a query string.
  Typed off the pattern, so a route's parameters are required when it has them and refused when it
  does not.
- **The query is sorted**, which is not cosmetic: the copy is keyed by `pathname + search`, so
  `{limit, after}` and `{after, limit}` were two cache keys for one question. `lib/blobs.ts` and the
  walk now call the same function rather than agreeing by comment — checked, byte for byte.
- **`packages/desktop/src/store/offline.ts` maps every route** to where its answer comes from with no
  server: `copy`, `app`, `outbox`, or `server`. `Record<RouteName, …>`, so a new route stops the
  desktop package compiling until somebody decides. It caught four routes on its first compile.
- **The 503 says which of three things it is.** "Not implemented offline", "not copied yet" and
  "needs the server" were one identical response, which is how "Everything" shipped twice with
  nothing in it. The body now carries `copyable`, so the shell can tell "wait for the copy" from
  "you need to be online".
- **`packages/server/test/routes.integration.test.ts`** keeps the description honest: same set, same
  methods, same guards, read off a real `buildApp` through a new `onRoute` hook.

### What the method found before it was finished

Both of these are real and neither is fixed here — they are named because the point of the exercise
is that they stop being invisible.

- **`GET /api/plugins` is `requireAdmin`**, and both the walk and the plugin-asset pass (ADR 0105)
  ask it with the window's user bearer. For a non-admin, no plugin code is ever copied and the panel
  says _"Waiting until the app has a signed-in window to copy through"_ for ever — so every container
  opens blank offline, which is a larger version of the bug fixed this morning. The user-readable
  `pluginRuntime` carries `deferrable`, `entry` and `css` but not `manifest.frontend.files`, so the
  fix is a field on that schema, not a new guard.
- **The walk pages children by 200; three plugin views ask for 500** (mediawiki's page, rocketchat's
  conversation, literature's index). A listing copied under one limit is not a listing held under the
  other. The catalogue stops the two sides drifting further apart; it does not make them ask the same
  question. The real answer is for the copy to re-page what it holds rather than replay a stored
  response, which is a change to `answerWithoutServer` and not to a URL.

### The tests that had to be wrong first

The catalogue check earned its place on the first run by naming two routes a source-level extraction
had missed — both registered through `scope.withTypeProvider<…>().put(…)` rather than `routes.put(…)`
— and then by proving that matching guards **by name** says "unknown" for all 58 routes that take a
user, because every guard is an anonymous function expression handed to `decorate`. It matches on
function identity now, which is the thing that is actually true.

## 2026-09-01 — the copy was reading its own listings, so it could not see anything new

Reported from the app: **5553 items on this machine**, a page made in the browser while the app was
closed, and then — the page in the sidebar (the shell was online, so that came from the server) but
the item count unmoved, and the page **blank offline** while opening perfectly well online.

The walk had one rule for everything it fetched: _skip what the copy already holds and is still
fresh_, twenty-four hours. That is right for a body — a projection, a blob, a container row — where
the worst it costs is a day-old copy of something the walk already knows about. Applied to a
**listing** it takes the walk's eyes: the frontier of the tree _is_ the listing, so a pass inside
that window read yesterday's page of children, never saw the new row, never visited it, and therefore
never fetched its text, its blobs or its snapshot. It then reported `done` over a full bar. Nothing
anywhere said the copy was a day behind the sidebar drawn on top of it.

- **`Backfill.listing`** is the new door for the two answers that say _what exists_ —
  `containerRoots` and `containerChildren`. It always asks the server. The copy is still the
  fallback, and only a fallback: a request that never landed, a 5xx, or a 429 already waited out
  reads the held page and the walk carries on, so a pass that loses the network half way still walks
  the tree it copied last time. A 403 or a 404 is taken at its word — answering those from the copy
  would keep a deleted subtree walkable here for ever.
- **Rows are rewritten when they change.** `rows()` skipped on "we have a row for this id", so a
  container renamed on another machine kept its old title in the copy for the copy's whole life. The
  listing is fetched afresh now, so the bytes in hand are the server's current answer; comparing
  costs nothing, because `held` was already being called and it is the unseal that is expensive.
- **A pass runs at every launch**, whatever the watermark says. The six-hour gate is right for a
  window that has been open all day and wrong for the one moment the app is _known_ to have missed
  whatever happened while it was closed. Gated on a pass having **finished** rather than on a tick
  having happened, because the first tick of a launch is usually the one where no window has signed
  in yet and there is nothing to ask with. On a copy that is already current a pass is the listings
  and the snapshots and nothing else — the other three requests per container are answered locally.

### What was testing the bug rather than the fix

`packages/desktop/test/backfill.test.ts` asserted that a second pass asks for **nothing** — the
buggy behaviour, pinned. And `e2e-offline`'s harness scoped its walk by seeding `/api/containers/roots`
into the copy and relying on the walk to read it back, which is the same mechanism. The harness now
answers that URL _as the server_ for the length of a pass, which is the honest version of the same
scoping, and still seeds the copy so the sidebar draws the fixture rather than the whole dev instance.

`e2e-offline` has the report itself as a test: two passes with a page made between them, then offline,
then the words on screen. Put the old `listing` back and it fails on `after.containers` — 2, expected 3.

### Still true, and deliberately

A **blob listing** and a **text projection** are still trusted for a day, so an attachment added to a
container that already existed can wait that long. That is a body, not a frontier: the walk knows the
container is there, and the cost of asking is one request per container per pass on each of them.
Deletions are the other half nobody has asked for yet — a container dropped from a listing keeps its
rows in the copy, because nothing walks the copy looking for what the server has stopped mentioning.

## 2026-09-01 — the dev stack cost 22 GB to save a second, and now costs 4

The report was one line: "this takes 23 GB RAM, this now definitely needs improvement." It did. What
the stack was holding, minutes after a clean start, one resident `vite build --watch` per bundle:

```
hylimo   1708 MB     rocketchat 1273 MB   mail      1077 MB   file       948 MB
client   1626 MB     calendar   1200 MB   document  1060 MB   directory  388 MB
excalidraw 1606 MB   chat       1138 MB   mediawiki  985 MB   probe      349 MB
table    1106 MB     literature 1088 MB   workflow   982 MB
```

**16.2 GB of watchers, 21.8 GB across the checkout, on a 33 GB machine.** The advice in `CLAUDE.md`
had been to run fewer of them, which is a way of living with a cost rather than a way of not paying
it, and capping the heap had already been tried and measured as useless (Rolldown is Rust; the graph
is native allocation V8's ceiling does not govern).

### The measurement that decided it

Nobody had asked what the 16 GB was buying. It is a second:

```
                  cold `vite build`   warm watcher rebuild
  probe           0.5 s               —
  mediawiki       1.0 s               —
  file            1.6 s               0.8 s
  client          1.9 s               1.0 s
  hylimo          3.2 s (the worst)   —
```

Every bundle in the repo builds cold in under three and a half seconds, most in under two — Vite's
dependency pre-bundling and the workspace's `tsc -b` output are already on disk, so a cold build is
reading them rather than recomputing them. A gigabyte, held all afternoon, for half a rebuild.

### What replaced it

`scripts/builds.mjs`: one supervisor holding inotify watches, spawning a `vite build` when something
actually changes and letting it exit. **3.9 GB across the checkout, 64 processes instead of 125**, and
the builder itself is 62 MB.

- **A shared package still fans out.** The old watchers followed the module graph for free. The edges
  are read out of the package.json files instead, transitively — and _which_ directory of a shared
  package to watch is read out of its `exports`, because this repo does both: `@note/ui` and
  `@note/editor-document` publish `./src/*.ts` and are watched at the source, while `@note/protocol`,
  `@note/plugin-api`, `@note/editor-model` and `@note/container-model` publish `./dist` and are
  watched there — the signal for those is `tsc -b --watch` finishing, not the keystroke. Getting that
  backwards is silent: the build succeeds, against the previous version of the package.
- **Three at a time.** A change to `@note/ui` queues all fifteen; the peak is 3–6 GB for about eight
  seconds rather than 16 GB for the session.
- **A restart is nearly free.** Every watcher used to build once before it started watching, so a
  restart was fifteen full builds. Now `dist` is either newer than every input or it is not.
- **`--warm=<label>`** brings one resident watcher back, for a session spent on the shell's CSS where
  the rebuild is the cost that matters. Stated in the log with its price.

### Two bugs that stop existing

- **`scripts/plugin-dev.mjs` is deleted.** It existed because Vite reads `vite.config.ts` once at
  startup, so a watcher that outlived a manifest edit went on emitting the old `plugin.json` on every
  rebuild — the "a plugin does not declare its own type" failure, chased three times. Every build is
  now a new process, so it reads the config it is being run against.
- **A build cannot leak.** What leaked was a long-lived watcher whose wrapper caught the signal. An
  orphaned `vite build` exits by itself in seconds, because finishing is what it does. `strays.mjs`
  stays for orphans from stacks started before today, and its advice line now says what a healthy
  footprint looks like.

### The one that nearly shipped

`dev.mjs` imports `targets` from `builds.mjs` to validate `--plugins=` and to answer `--dry-run` —
and `builds.mjs` ran its watches and queued nine builds at module load. So `--dry-run`, whose entire
promise is that it starts nothing, started the most expensive thing in the stack. The runtime is
behind a `main()` and a direct-execution check now, as `strays.mjs` has always been.

## 2026-09-01 — 0.1.23, which is the half of the offline fix that reaches anybody

The copy fix earlier today was entirely in `packages/desktop/src`, and that half reaches **nobody**
without an installer — so the report came back unchanged: "the offline usage bug persists, maybe you
need to release a new desktop version?" Yes. That is the standing hazard in `CLAUDE.md`'s release
section, met head-on: a fix committed and a fix delivered are different events, and only one of them
is visible from the app.

Published for `win-x64`, carrying two desktop commits since 0.1.22 — the copy asking the server what
exists (`9f612bd`) and the exhaustive offline route map (`45e1d00`).

Checked rather than assumed, which is step 4 of the release flow:

- `latest.yml` reports `sha512: Yopm…H4g==` and `size: 112676813`;
- the same digest for the bytes in `dist/desktop/Note Setup 0.1.23.exe`;
- and the same digest again for 112,676,813 bytes streamed back out of
  `GET /api/desktop/updates/win-x64/Note Setup 0.1.23.exe` — the download hop nothing else exercises.

`nativeContract: 2` on the release, so the shell and the app agree about the bridge. The
`releases:write` token minted for the upload was revoked afterwards.

**For whoever tests this:** launch the app once **online** after updating, then go offline. The walk
runs at launch and needs a reachable server to run against; testing offline first measures the
previous copy. See [[note-offline-app-runs-the-old-shell]] for the general shape of that trap.

## 2026-09-01 — a read is not a write, and the limit had never been measured

"Get rid of the server rate limit for downloading stuff (or at least that absurdly low one) — it will
need to download tens of thousands of things in the future, that would take forever." It would.

`API_RATE_LIMIT` was **600 a minute for every route on the platform** — ten a second, shared by every
kind of request there is. The desktop app's "Everything" walk asks four times per container, so the
walk spent almost all of its life asleep, waiting out windows.

### What the number should have been, measured rather than guessed

`GET /api/containers/:id` against the development box, with the whole stack and Postgres beside it:

```
  1 connection    176 req/s
  6 connections   800 req/s
 24 connections  1382 req/s
```

Ten a second was **two orders of magnitude below capacity**. That is not a safety margin; it is a
number nobody had ever put a stopwatch to.

### A limit is a statement about what a request costs

The two kinds do not cost the same, and the split is already in the shape of the API: a `GET` here is
a primary-key or index read out of this platform's own database and object store, while every
expensive operation is a `POST` — `/search`, `/export`, `/mirror`, a plugin RPC, a turn with a model —
because each of them creates a job or a query rather than fetching a row. One number over both meant
the cheap half was throttled by a ceiling chosen for the expensive half.

So: `GET` and `HEAD` spend `API_READ_RATE_LIMIT`, default **30,000/min (500/s)**; everything else
keeps `API_RATE_LIMIT` at 600. `PLUGIN_ASSET_RATE_LIMIT` went 600 → 6,000 for the same reason — an
immutable content-hashed file out of object storage is the cheapest thing this process does, and both
the e2e suite and the dev `.env` were already overriding a default that was simply wrong.

**They have to be two buckets, not one bucket with two ceilings.** `max` is consulted per request
against a count kept per key, so a shared key would mean a caller who had legitimately made 5,000
reads then failed their next `POST` — reading a lot would lock you out of writing, which is a worse
bug than the one being fixed. The class is part of the key.
`packages/server/test/rate-limit.integration.test.ts` is six tests over exactly that, and the one
about starvation fails if anyone ever simplifies the class back out of the key.

### The client half, without which none of it is visible

`Backfill` documented itself as going "as fast as the server says it may go" and did not: a constant
of fifty a second capped it below every budget an operator could set, so raising the server limit
changed nothing and the copy stayed slow for a reason nobody could see. It now paces at the rate the
server's own `x-ratelimit-limit` implies, with `burstPerSecond` (50) as the fallback when a server
states nothing and a hard `maxPerSecond` (500) so a rewritten header costs a burst rather than an
outage. Concurrency went 6 → 12, because over a tunnel — which is how a desktop app usually reaches
its instance — the round trip and not the rate limit is what decides throughput.

### End to end, on the dev instance

The same walk, the same 777 containers, the same 3,457 requests, nothing cached:

```
  before   363.9 s   10 req/s
  after      6.0 s  576 req/s
```

Sixty times. Extrapolated to the instance the report was about — twenty thousand containers, ~89,000
requests — that is two and a half **hours** against two and a half **minutes**.

## 2026-09-01 — the app came back a stranger every launch

"In contrast to the web version, the desktop app does not seem to remember opened workspaces etc."

**The port was part of an origin, and nobody had noticed.** `LocalOrigin` bound `listen(0)` — whatever
the operating system has free — which is exactly right for a server nobody has to find, and exactly
wrong for one whose address a browser uses as an identity. The window loads
`http://127.0.0.1:<port>`, so a fresh port every launch is a **fresh origin every launch**, and every
browser store keyed by origin came up empty:

- the working arrangement and each workspace's draft (`local-view-groups.ts`, ADR 0019 — "a reload
  finds the window exactly as it was left");
- which workspaces the rail has open (`rail.ts`);
- which plugin updates have already been seen (`what-changed.ts`).

The web version at `localhost:4242` keeps all of it, which is precisely the contrast in the report.

The port is remembered in the session file and rebound next launch. A port something else has taken
is not an error — it is Tuesday on a machine with other software on it — so the app asks for another
and remembers _that_, which is what stops it fighting for one address for ever.

**What the randomness was buying, and what it costs to give up.** `origin.ts` argued "the port is
random ... a page in somebody's browser that guesses the port gets 403". It is now random per
_installation_ rather than per _launch_. The layer doing the actual work is untouched: the launch
secret is still `randomBytes(24)`, minted per start, checked on every request — so a guessed port
still gets a 403 before the proxy has looked at the path. What an attacker gains is a port they
learned once and still cannot use.

### The "etc."

The window's own size and position were not remembered either — a hard-coded 1440×900, centred, every
launch. They are kept now, with `getNormalBounds()` so a maximised window does not save the screen's
rectangle as its restored size, and with one guard that is the only interesting part: **a remembered
position is only good while the display it was on still exists.** Unplug the second monitor and
`x: 2400` opens the window where nobody can see it, with no way back that does not involve finding
this JSON file. If the rectangle overlaps no current display, the size is kept and the position is
dropped, and Electron centres it. `window-bounds.test.ts` is five tests over that function.

## 2026-09-01 — 0.1.24 published

Carries three desktop changes since 0.1.23: the stable loopback origin and the remembered window
bounds (`3518ccf`), and the walk pacing off the server's stated budget rather than a constant
(`1de9ff8`'s client half).

Checked the same way: `latest.yml` reports `sha512: Df0r…SpOA==` / `size: 112680189`, the bytes in
`dist/desktop/Note Setup 0.1.24.exe` hash to the same value, and so do 112,680,189 bytes streamed
back out of `GET /api/desktop/updates/win-x64/Note Setup 0.1.24.exe`. `nativeContract: 2`. Token
revoked; no live `releases:write` token remains.

**One thing to say when somebody tests the workspace fix.** No installed app has ever written an
`originPort`, so **0.1.24's first launch still comes up empty** — it binds a port and writes it down.
The rail, the layouts and the drafts survive from the _second_ launch onward. Window size and
position are read from the session file rather than from browser storage, so those work immediately.

## 2026-09-01 — the wiki mirrors categories

`mediawiki-categories` (the `Categories` drawer) and `mediawiki-category` (one folder per category),
holding `link` containers rather than pages. Before this, `[[Category:X]]` was extracted from the
wikitext and drawn as an inert chip at the foot of a page, and nothing mirrored the category itself.

Three things to know if you touch it:

- **The folders hold links, deliberately.** A page belongs to as many categories as it names and a
  container has one parent. The page stays mirrored once under its site and appears in each of its
  categories; a subcategory is a link to the sibling folder, which is how the wiki's category _graph_
  survives a tree. This is also the reason the plugin's service can create a `link` at all —
  `mediawiki-category` names `link` in `contains`, and `AclService.serviceMayReachInside` needs the
  parent to name the child type outright.
- **The cheap update check is `size`.** `list=allcategories` reports each category's membership count
  in the listing, so the per-category `categorymembers` call is made only for a folder that is new or
  whose count moved. Do not "simplify" that away — without it a wiki with 300 categories costs 300
  requests every five minutes.
- **`size` and `linked` differ on purpose.** The mirror holds a window and a category spans the whole
  wiki, and files are deliberately not linked, so a folder normally holds fewer members than the wiki
  counts. That difference is the honest "the rest of this category is on the wiki".

The dev wiki now has three real `Category:` pages (`Internal`, `Software`, `Platform`, the last a
subcategory of `Software`) — `node scripts/seed-wiki.mjs`, which is idempotent again: `importImages
--overwrite` fails on byte-identical bytes, so every run after the first used to throw before writing
a single page.

## 2026-09-03 — one height for every top bar, and a listing you can sort

**`--note-head` (3.25rem) is now the height of every pane's top bar**, declared on `:root` in the
shell's `index.css` and inherited into plugin shadow roots like every other token. Five bars used to
disagree — the container search panel 49px, a listing 68px, the chat rail 52, mail's list 56 and
mail's reader 44 — which reads as a wobble in the line between two columns rather than as five
decisions. RocketChat's `--chat-head` now reads the shared token, so its three columns keep agreeing
with each other _and_ with everything beside them.

Two consequences worth knowing:

- **The listing's match count moved out from under the search field.** `ListSearch` stacked it there
  on a reserved line, which is what made a listing the one bar in the product that could not fit; it
  is now a strip above the rows (`[data-slot=container-list-count]`, which is what the e2e assertion
  names). The field keeps the line where it is placed by a caller of its own — the wiki category —
  through `showCount`.
- **The strip is present for exactly as long as there is text in the box, and never blanks.** `held`
  in `ContainerList` says why: a count that comes and goes moves the list a row's height twice per
  keystroke. It also tracks _which query the rows answer_ rather than `busy`, because the old rows
  stay on screen through the debounce and a count computed from them is confidently wrong.

**A listing can be ordered** — tree order (the default, and the only one somebody authored), name,
edited or created, ascending or descending, from a control right of the search field that collapses
away while there is a query. Server-side, because paging is: `sort`/`dir` on
`GET /api/containers/:id/children`, with the keyset comparison moved from `(sortKey, id)` to
`(the sorted value, id)`. Rows now show when they were last edited instead of their raw type.

Three things to know if you touch it:

- **The default order sends no parameters at all.** That is deliberate and load-bearing for the
  desktop copy, which keys what it holds by the URL a client asked for: the ordinary listing asks the
  same URL the backfill stored. A _reordered_ listing offline is a miss and shows "could not be
  loaded", exactly as a search of a folder already does.
- **The cursor's own value needs a cast.** A row constructor gives the driver no column to infer a
  parameter's type from, so a `Date` handed to it goes out untyped and the connection refuses it at
  the socket with a query that reads perfectly. `cursorValue` writes `::timestamptz`.
- **Sorting by name reads through a link**, as the title _filter_ already does, because a wiki
  category is nothing but links. Unlike the filter, that cannot be undone after the ACL has answered:
  a link whose target the reader may not see still takes its place in the order, so its position is a
  weak statement about a title nobody granted them. No user can hold such a link today — it needs a
  share, and sharing has no UI — but it is the thing to revisit the day one ships.

## 2026-09-03 — a search is a list of questions

`Ctrl+F` inside a container asked one container about one query, and one fork
(`fromPlugin() || fromPlatform()`) decided who answered it for the whole panel. That is right for a
document and wrong for every mirror: inside a mail account the mail in the reading pane was one row
among four thousand, inside a chat server the open room had no bearing on the order, and a wiki page's
panel was good at the whole wiki and useless about the page. [ADR 0113](adr/0113-a-search-is-a-list-of-questions.md)
has the reasoning; the proposal it came from is `docs/proposals/search-where-you-are.md`.

**A type now says where to look.** `ContainerTypeImpl.searchContext` answers with an ordered list of
`SearchScope`s — nearest first — and each becomes a section of one list with its own request, its own
paging and its own upstream. `ContainerSearchRequest.scope` says which container a provider is being
asked about. Mail names the open conversation, its folder and the account; RocketChat the open room and
the server; a wiki page itself; a document itself and, when it has any, its blocks.

Four things to know if you touch it:

- **The default is the old behaviour, written as data.** A type that names no scopes gets one — this
  container, claimed if it has a `search`, upstream if it has a `searchUpstream` and is not answering
  itself — and one section is drawn unheaded with the scroller's own sentinel. That is why this landed
  as a refactor: `packages/client/test/container-search.test.ts` passed unchanged before the new cases
  were added to it.
- **Nothing moved on the server.** Every scope is `GET /api/search?container=<id>`, which the API and
  the offline PGlite store already answer, and `containers.searchUpstream` already took a container id.
  What was one request per keystroke is now two or three, in parallel, aborted together, capped at four
  scopes.
- **Overlap is resolved by recomputing, not by remembering.** `visibleHits` is a pure function over
  every section's raw answer: the nearer section keeps a hit, and a section that listed places inside
  something also claims that container so the folder below cannot list it again as "this matched". The
  sections answer in whatever order the network chooses and the order of the list must not depend on it.
- **A section never lists the container it is about, and its rows know they are inside it.** The
  subtree filter includes the root, so a room whose name matched turned up inside its own section; the
  index half drops that row (`fromPlatform`), while a provider's _places_ in the scope stay. And a row
  drawn for a claimed section is told so, which is what stops a mail's row printing the subject —
  which lives on the conversation above it, so what it printed was "(no subject)".
- **A view paints its own matches.** `markHits` is dispatched like `reveal`, called on every change of
  the results or the cursor, and called with an empty list to clear — the only teardown there is.
  `@note/ui/lib/find-text` is the walker (drawn text → offsets → `Range`), and the paint is the CSS
  Custom Highlight API styled once in `@note/ui/base.css`, which is adopted into every plugin's root.

Two limits worth keeping in mind rather than rediscovering:

- **A mail shown as its original HTML _is_ searched** — this said the opposite for a day, and the
  frame was never the obstacle: it carries `allow-same-origin` (the host measures the document to size
  it), so the page around it reads and paints it. What it cost: a message hands over a **list** of
  trees (its original, then the page around it) and a place carries which one; ranges are grouped by
  document before the registry is asked, since there is one registry per document; the
  `::highlight()` rule is restated in `renderableDocument`. The bug that hid behind all three was
  `elementOfHit` narrowing with `instanceof HTMLElement`, which is false for every element in another
  realm — so clicking a hit in a frame opened a tab instead of scrolling to the words.
- **A browser without `CSS.highlights` gets the list and the scroll and no highlight.** The `<mark>`
  fallback the proposal offered means inserting elements into a tree a renderer owns, which is how a
  highlight survives into the next patch as a stray element.

The Playwright suites were **not** run for this (the user asked to avoid them); `packages/client`,
`packages/ui`, `packages/plugins/{mail,rocketchat,mediawiki,document}` suites, `npm run typecheck` and
`lint` all pass. The panel's own e2e cases in `e2e/shell.spec.ts` search a directory and a document
with no blocks, both of which are the single-scope default, so they should be unaffected — that is a
reasoned expectation and not a run.

**Open, and unverified either way: the wiki page's in-page section came up empty on 2026-09-03.**
`Ctrl+F` on the Deployment runbook for a word that is plainly on it ("replica") answered "Nothing here
matches" in a browser driven against the dev stack, with no section headings at all. Nothing in that
day's change touches `mediawiki`'s `search` — it is `readTextFlow` + `findInFlow` over the drawn page,
both untouched — and the user reported the wiki working the day before, so the likeliest explanations
are a stale or mid-flight plugin bundle in that particular run, or the page's finder not being
registered for a page opened as a tab. Reproduce before changing anything: open
`/c/01a06207-d1b9-7b8e-9d78-c6be614b4e68`, `Ctrl+F`, type `replica`, and check whether
`registerFinder` has run for that view. **Closed the same day: the page finds its words, and that
container id does not exist in this instance** — see the section below.

## 2026-09-03 (later) — the end-to-end suite, and the calendar token that was hiding two of its assertions

**Seventeen full runs; the last five clean ones are 139 of 139.** Three tests failed over the day,
each for a different reason and none of them a timeout to raise. What follows is what each turned out
to be, because two of them say something about the product rather than about the suite.

**A calendar with no service token had been holding two assertions up.** The platform's sealed copy of
`dev.note.calendar`'s token was gone while `.env` still carried a plausible-looking one — the failure
[[note-plugin-services]] describes: the service boots, holds 4317, and every platform→service call
answers `That plugin has no service token`, eighteen of them from the boot sweep. So a calendar was
indexed as its title and nothing else. Reissued (`npm run plugin:token dev.note.calendar`, into `.env`,
restart) — and `shell.spec.ts`'s two calendar tests went red, because **they had been passing on the
broken projection**. With the service answering, a calendar's text _is_ its entries (ADR 0036: one
projection door for the agent and the index), so the nonsense word a fixture invents is in two
containers' index rows — the appointment, and the calendar holding it. Both are honest, and which of
them lands first is not stable either, since the calendar's row is rewritten by the indexer's sweep
rather than by the write that created the entry. The tests counted rows; they now **name the row they
are about**: `entryHit()` takes the one with a date block on it, which is the row the calendar plugin
draws (`renderHit` is declared on the event, ADR 0064) and the shell's own row never has.

**A card dropped into a page that had no editor yet.** `documents.spec.ts` "selects the card when the
page holds nothing else" is the one drag in that file which cannot type into the page first — an empty
page is the whole point of it — and `document-view` is not proof that a drop can land: it is the outer
element and is drawn at once, while `NoteEditor`, which carries `containerDrop` (the extension that
_takes_ the drop), waits for the document's handle. A drop in that gap is let go of by the page and
taken by nobody, so the card simply never appears. It waits for the editor's first line now. Every
other drag in the file was already covered by the `type(page, "Intro")` in front of it.

**A redo that had not reached the server before the reload asked for it.** `workflows.spec.ts` "takes
back a wire and a step" asserted `data-edge-count="1"` — this window's picture of the graph — and then
reloaded, which asks the API. It now polls `/api/containers/:id/text` for the `, after ` clause a wire
is written as (`packages/container-model/src/workflow-text.ts`) before reloading, which is the wait the
run test forty lines above it already does.

**Left open, and worth the next person's evidence rather than their guess:** `shell.spec.ts` "captures
a plugin's open" failed once in twelve runs at the `expandRow(page, testsRoot)` _after_
`resetWorkspaces`, with the `Tests` treeitem not in the DOM at all. The arithmetic says the row **was
there and then went**: the test failed at 13.4s where it takes ~4s to pass, ten of those seconds are
the assertion's own timeout, so `revealRow` returned immediately — which it only does when it has
found the row. Ruled out since: rate limits (no 429 in the server log for the whole day), paging and
virtualisation (a worker account's top level is one or two rows — measured, not assumed), and the tree
failing to load (that costs a 15s wait the arithmetic has no room for). Fifty amplified cleared-layout
reloads on an idle stack reproduced nothing. What remains is something calling `forget()` on a
top-level row in the ten seconds after such a reload — a `deleted` frame, or a `refresh()` that
answered 403/404. `trace: retain-on-failure` is on; the next occurrence has the answer in it, and
`test-results/` is wiped by the next run, so copy it out before running anything else.

**Two things about running the suite at all**, neither of which is in `CLAUDE.md`:

- **The agent specs skip against a development stack.** `playwright.config.ts` starts its own server
  with `LLM_PROVIDER=mock`, but `reuseExistingServer` means a run attached to `npm run dev` keeps
  whatever provider that stack has, and `agent.spec.ts` asks and skips — quietly, as `10 skipped` in a
  run that otherwise reads as a pass. Set `LLM_PROVIDER=mock` in `.env` and restart the stack to run
  them (they pass: that is where 129 becomes 139). Restored to `litellm` afterwards.
- **Never drive a worker account in a browser while the suite is running.** Each run's `globalSetup`
  deletes everything at every worker account's top level, so from a probe's point of view the sidebar
  empties itself a few seconds after a reload — which is exactly the failure above, and is not it. It
  cost a false reproduction (2 in 20, then 0 in 30 on an idle stack) and probably one unrelated
  failure in the run that was going on at the time.

**And the wiki question from this morning is closed: it works.** `Ctrl+F` on the Deployment runbook
finds "replica" in the page, paints it, and finds both occurrences of "snapshot"; clicking a row
scrolls to the words, makes that one the current match and opens no tab. The page id in the entry
above (`01a06207-…`) is not a container in this instance — `GET` answers "No such container" — which is
the likeliest thing to have gone wrong in a browser run that reported no sections at all. The runbook
is `019ffada-1274-7913-9596-2935988f7551`.

## 2026-09-04, later — sharing, part two: the picker, the wiki, and what an action costs

Three things the first sharing pass left broken, all found by looking at it rather than by a test.

**The share picker listed the instance alphabetically.** `SharingService.directory` matched a
substring and ordered by display name, so on an instance with real history — every `acct-…`,
`blob-…` and `atest-…` account a test run has ever left behind — typing `r` put twenty of them above
Robin, and typing a name did no better. It ranks now, in SQL and therefore **before the limit**:
exact, then a prefix of the name or the address, then a match at a word boundary (a list of `like`s
over ` . _ @ + -`, not a `similar to`, so a bracket typed into the box cannot fail the query), then
the rest. Ids named by the caller sort first of all and are never crowded out.

**And it drew the results outside the dialog.** `max-h-40` on a `ScrollArea` is the
known trap: the viewport is `height: 100%`, a percentage against an indefinite box resolves
to `auto`, so it was as tall as its twenty-five rows and nothing above it clipped. The bound belongs
on the viewport (`[&>[data-slot=scroll-area-viewport]]:max-h-56`). Measured after: viewport 224px,
`scrollHeight` 864, entirely inside a 572px dialog. The row also stopped drawing the address twice
for accounts whose display name _is_ their address, which is most of a development instance's.

**`npm run seed:sharing` now mirrors the same wiki under Robin's account and shares it back.** It
copies the site's settings and credentials from whichever `mediawiki-site` the target owns — never
the mirror's own bookkeeping — and if the target mirrors none, it says so and skips. It is the case
worth having as a fixture: a shared subtree that a **plugin service** fills in. The service reaches
containers by declared type rather than by owner, so it mirrored Robin's site within seconds, and
every page it made belongs to Robin while the reader sees all of it through one grant at the top.

**Which found the real bug: a plugin RPC cost `edit` whatever its manifest said.** `permission` in
`pluginRpcRequestSchema` defaulted to `"edit"`, and the route takes the **stricter** of the body and
the declaration — so since no plugin frontend in the repo passes the field, every declaration of
`view` was dead outside the context menu and the agent. Opening a wiki page fetches it (ADR 0023), so
a wiki shared read-only said "This requires edit permission" on every page in it. The field is now
optional and omitted means _what the manifest says_; `edit` remains the answer for an action nobody
declared. `mediawiki-page` declares its two — `refresh` and `page`, both `view`, both pulls that can
only ever copy the wiki into a container whose content is by definition the wiki's.

The same latent bug was sitting under `rocketchat-channel.refresh` and every other `view` action a
view calls, and is fixed by the same line. Guarded now in `accounts.integration.test.ts`: a call that
says nothing is charged the declaration, and one for an undeclared action still costs `edit`.

Gate: typecheck, eslint, prettier clean; 577 server, 1454 packages, 536 client+desktop; 138 e2e
(10 skipped, the agent specs); 23 offline.

## 2026-09-04, later still — sharing every container type, one at a time

The question was whether a share works for **anything**, not just a folder of documents, so all 37
container types this instance has were shared with a second account — each one **alone**, with every
ancestor invisible, in a fresh browser context — and opened. (`share-one2.mjs` in the session's
scratchpad; the shape is worth repeating: share exactly one row, sign in as the recipient, `goto
/c/<id>`, read the pane's text through the shadow roots, collect console errors and 4xx, unshare.)

**Thirty-three of thirty-seven rendered correctly with a clean console.** Mail, RocketChat, the wiki,
the calendar, tables, drawings, diagrams, the literature shelf, workflows, chats, files, links, and
the platform's own directories all draw properly for somebody reading through one grant, and the text
projection (`/text`) answers for every one of them — including the types whose text comes from a
plugin service, which never sees a user's ACL.

**The first attempt was contaminated and it is worth saying how**: one long-lived page for all 37, so
the shell kept what it had already loaded and every unshared subject went on being drawn — its id
turning up as a 404 under the _next_ subject's name. A context per subject fixed it; the refresh
cookie rotates, so each one signs in for itself rather than reusing a saved state.

Four bugs, all fixed:

- **A section or a code block could not be opened at all** — "This section could not be opened", plus
  a 404. Those two rows have no content of their own: the text is a range of the document above them,
  which the reader may not have. So a grant on one can never work, and now nothing offers to write
  one (the row's menu, the tab's menu) and the platform refuses it (`SharingService.share`), naming
  the document instead. A grant made before this — or by hand — renders a placeholder that says which
  of the two to ask for. `projectedContainerTypes` in `@note/protocol` is the one list of the two type
  names; the shell already needed it for `core-views.ts`.
- **Plugin views logged a 404 for every ancestor they could not read.** A wiki page shared alone asked
  for its site _and_ the site's 500 children; a category asked for its drawer and the site; a chat
  message climbed to its room; a Drafts folder resolved links to conversations elsewhere. Each was a
  `containers.get(id).catch(() => undefined)` — the author already knew it might fail — and each was a
  red line under a view that was working. `maybeContainer(containers, id)` in `@note/plugin-api` asks
  the batch route instead, which answers 200 with the id left out (ADR 0059).
- **A deep link to something not shared** left the same 404 and a toast saying it was "no longer
  available", which is one of the two things it could mean. `openContainer` now asks through the batch
  route and says both: it may have been deleted, or it may not be shared with you. The platform cannot
  tell those apart on purpose, so neither should the sentence.
- (From the same pass, fixed earlier the same evening: a plugin RPC cost `edit` whatever its manifest
  declared, which is why a shared wiki refused to fetch the page somebody opened.)

**Checked and correct, no change:** at `edit`, a collaborator creates, renames, nests and deletes in a
shared folder of every type, and everything they make belongs to the **folder's owner**; re-sharing is
403 on every type; moving anything into their own tree is 403; at `view` every write is refused.

**Known and left alone**, both being "a derived row shared entirely on its own": a `rocketchat-draft`
logs one 404 listing the room it belongs to (`findDraft`), and a `rocketchat-user` cannot fetch its
avatar, because the blob is filed under the _server_ and the reader has only the person. Fixing either
means an extra request on every open of the ordinary case.

**"Can comment" is gone from the dialog.** The level still exists in the ladder and is still enforced
where a row already carries it; nothing in the product has comments, so offering it was offering a
choice between "can look" and "can look".

## 2026-09-05 — one occurrence of a series, changed

[ADR 0119](adr/0119-a-changed-occurrence-lives-under-its-series.md). Since ADR 0071 an occurrence
could be **skipped** and nothing else; "the standup is at 14:00 this Thursday, in the other room" had
no representation, and what people did instead was skip the occurrence and make an unrelated
appointment beside it — the meeting invited to twice, under two identities.

**A changed occurrence is a `calendar-event` filed under the series**, carrying the original start of
the occurrence it replaces in `config.recurrenceId`. Where it is filed is the whole decision and it is
a sharing one: under its month, where its date says it belongs, it would sit outside a grant on the
series (ADR 0118 — a grant reaches everything _under_ the container it is attached to), so anybody the
meeting was shared with would go on seeing the occurrence at its old time, with nothing at either end
able to detect it. Under the series, one grant covers both, a delete cascades, a move carries it, and
`contains`/`creatableIn` on `calendar-event` name `calendar-event` at both ends because the platform
checks both.

**The occurrence is subtracted by the exception's existence, never by an `EXDATE`.** They mean
different things — "does not happen" against "happens differently" — and a series carrying both for
one date has that occurrence removed in every other client with the replacement left orphaned.
`occurrencesIn` takes an `except` list beside the `exdates` it already had. The one place both are
written is "skip this one" _on_ an exception, where the occurrence really does stop happening.

**Both gestures.** "Change just this one" mints the exception and opens it. "Change this and all
following" is a real split: the master stops a second before the seam (`UNTIL` is inclusive, and
iCalendar stamps have no milliseconds, so a millisecond before rounds back onto the occurrence), a
`COUNT` is divided rather than copied, the tail gets its own `UID` and sequence 0 — two series under
one `UID` is the second superseding the first in every calendar that receives them — and the
exceptions after the seam move under it keeping their stamps. Written in the order that is safe to
interrupt: create the tail, move the exceptions, then truncate the master, so a failure leaves days
drawn twice rather than lost. Offered only for a meeting we organise: a fork of somebody else's series
is a local invention their next update overwrites.

**The iCalendar half was broken in both directions and one of them was silent.** `parseIcs` ignored
`RECURRENCE-ID` entirely, so a `CANCEL` for one occurrence was applied to the **series** — an
organizer calling off a single Thursday cancelled the whole standup here. It now lands on the
occurrence, creating the exception if we have none, bounded by requiring that the series' own rule
produce that occurrence. `writeIcs` emits `RECURRENCE-ID` and takes `overrides`, so a series exports
as one calendar with its exceptions in it: without that, a weekly meeting with one occurrence moved
goes out as a rule that still says Thursday, well-formed and wrong, through the same
`exportFormats`/`toExportBytes` path an event embedded in a mail is delivered by (ADR 0114). An
exception exported **alone** goes as an appointment with its own `UID` and no `RECURRENCE-ID` — an
export is `PUBLISH`, and an orphan exception is a fragment. `RANGE=THISANDFUTURE` is read, logged and
not obeyed.

**And the same for an invitation**, which is the half the first pass missed. `writeIcs` has exactly
two production callers — `toExportBytes` and the invitation senders — and fixing only the first left
an invitation to a series describing a rule that still said Thursday: the identical failure, on the
other producer, found by asking where `writeIcs` is called rather than by a test. `exceptionsOf` is
now the one reader both use. Where the rule about _which methods_ carry them lives moved too, and a
test is what moved it: the first version put "not for a `CANCEL`" in `invitationFor`, so a caller
passing overrides to `writeIcs` with `METHOD:CANCEL` still got them. It belongs to the writer — a
`REPLY` answers one component and a `CANCEL` of the master takes the series with it — so `writeIcs`
decides and a caller may hand them in regardless.

**Two older bugs, both about where a repeating event is filed.** `calendar.organise` ("File loose
entries") filed _every_ loose event under its month, repeating ones included — and ADR 0071 files a
series loose on purpose, because `loadEntries` reads only the months a view asks for, so a weekly
meeting filed under the month it began in disappears from every month after that one. It was the one
gesture in the product that could make a standup vanish, and it said "Filed 12 entries" while doing
it. `calendar.createEvent` filed the same way, so a series arriving by mail was drawn in one month.

**Verified in a browser** (`scratchpad/occurrence.mjs`), which is where the two probe bugs worth
repeating turned up. Paging to the fixture's month by looking for its name in a title element that
does not exist clicked "next" six times a round and measured a month **five months** past the fixture,
reporting every placement as wrong; and a month chip is drawn in the grid's **lane layer** rather than
inside its day cell, so walking up from the chip to a `[data-day]` finds nothing and answers `?` for
every one — the measurement has to be geometric. With both fixed: October 2026 draws Thursdays 1, 15,
22 and 29 at 10:00, the 8th is empty, Friday the 9th has the moved one at 15:00, and after a split no
day is drawn twice. Two e2e tests in `e2e/calendar.spec.ts` assert exactly that, and 18 unit tests in
`test/series.test.ts` pin the arithmetic.

**And the banner's first wording was wrong in a way only the screenshot showed**: "one occurrence of a
repeating event, changed" on an exception that had just been minted and was still identical to the
occurrence it replaced. What a person opening one needs to know is the **scope of an edit** — typing
here moves one Thursday — with where it used to be as a clause only once it has actually moved.

## 2026-09-06 — an embedded diagram gives the wheel back

A HyLiMo diagram on a page took every wheel event that crossed it. Upstream's zoom listener
(`@hylimo/diagram-ui`, `features/viewport/zoom.ts`) calls `preventDefault` on a wheel _before_ it has
decided whether it will zoom, which is right in a tab — nothing behind the canvas scrolls — and wrong
in a paragraph: a reader coming down the page stopped dead under the pointer while the picture zoomed
out about fourfold per flick, and the way past a card as wide as the column was to aim at the margin
beside it. ADR 0085 and `plugins/hylimo/src/index.ts` both claimed a diagram "does not pan on a wheel
it was not given"; measured on the running instance, it did. Both texts are corrected here.

**Outside a tab the wheel is the page's until the picture is clicked.** `DiagramCanvas.vue` takes the
event in the **capture** phase on its wrapper and stops it there when `:focus-within` is false — the
one place that catches every consumer inside the canvas without knowing where upstream binds them, and
the mechanism has to stop somebody else's `preventDefault` rather than add one. An event that reaches
no listener keeps its default action, which is the page scrolling. A blocked wheel says so once, in a
pill over the picture that fades on its own: a reader who meant to scroll got what they wanted and
needs no explanation, and the one who meant to zoom would otherwise get no zoom and no reason.

**Letting go puts the picture back.** A zoom in an embed is an inspection rather than a setting, so
losing the focus dispatches HyLiMo's own fit-to-screen. Without it the first accidental flick leaves
somebody else's page showing a field of grid dots for the rest of the session — fit-to-screen exists,
is `Ctrl+Shift+F`, and no reader of a page will ever find it. A window that has lost the focus
altogether is not somebody putting a diagram down, so alt-tab leaves the view as it is.

**And the gate found a bug that had made the whole feature dead: no canvas in the product could be
focused by pointer.** `lib/canvas.ts` focuses the drawing on `pointerdown` — the fourth of the four
shadow-root repairs in that file, without which sprotty's keyboard shortcuts are bound to a canvas
that never has the keyboard — and it looked the element up with `querySelector("svg")`. The toolbox is
inserted as the base div's `firstChild`, so the first `<svg>` under the widget is a lucide icon on one
of its buttons; an icon carries no `tabindex`, and `focus()` on an unfocusable element is not an
error. So undo, redo and fit-to-screen over the picture had done nothing since the plugin was written,
in a tab as much as in an embed. It is `:scope > svg` now — the same trap `index.ts` documents for the
SVG export, which for the same reason once exported a 271-byte chevron. A press that _starts_ in the
toolbox is left alone, because the search box focuses itself when its panel opens.

Verified against the dev instance rather than only in tests (`scratchpad/wheel-probe.mjs`), including
the negative control: with the gate turned off the page's scroll stayed at 964 and the drawing went
from `scale(0.825)` to `scale(0.217)` on one wheel; with it on, the page moved to 1364 and the
transform did not change; after a click, the zoom moved and the page did not; and clicking back into
the prose restored the transform exactly. One e2e test in `e2e/diagrams.spec.ts` asserts that sequence.

## 2026-09-07 — a container read stops being a cache key

The desktop's local copy was a map from request to answer, keyed by `pathname + search` (ADR 0041).
That is right for blob bytes and wrong for containers, and it had been producing 503s nobody could
act on: a level of a tree was several keys because `limit` is the caller's preference (the sidebar
pages by 200, three plugin views by 500), a batch read names its subjects in the query string so no
walk can ever have fetched the URL a later render asks with, and a listing could only be handed back
in the pages, order and filter it happened to be fetched in. Four routes were declared copyable and
were, by construction, a permanent 503 wearing the words "not copied yet".

**Container reads are queries over rows now** (ADR 0135). `store/model.ts` runs the server's own
query — the same displayed-title CASE reading a link's title through its target, the same
`ilike … escape`, the same keyset on `(sorted value, id)`, the same `limit + 1` — so a level copied
once answers any paging, ordering and filtering of itself. The model is tried before the response
cache and falls through to it, and `store/paths.ts` is the identity function again.

Three refusals are part of the design and each marks a place where answering would assert something
this machine cannot know: `complete` (a container merely _mentioned_ in a search hit is findable and
never served, because its permission and its place among its siblings would be invented), `listed` (a
level walked halfway must not answer as a folder somebody emptied), and an empty batch (which is a
claim about the instance, not about the network).

**Three things worth carrying around came out of it, none of them visible in a diff.**

_PGlite's default collation is `C` and the platform's is ICU `en_US`._ Ordering a folder by title
offline put every lower-case title below every upper-case one — `Bread, Cider, apricot`. Of the five
collations PGlite offers, `unicode` and `und-x-icu` match the platform exactly; `C`,
`pg_unicode_fast` and, of all things, `en_US` do not. PGlite's `en_US` is not ICU's and behaves like
`C`, which makes it the one that would have survived a review. It has to be inside the sort
expression, because the keyset that pages the listing must compare under the same collation the order
applies or the listing skips and repeats a row at every page edge.

_A projection that answers reads may not run behind._ The 750 ms write batch was free while the table
only fed search. Measured in `e2e-offline`: a pass finished, the window reloaded, and the listing was
answered 320 ms before the drain that would have put the new container in it — so the sidebar drew
the level as it was before the pass. The response cache never had this problem because `store.put` is
synchronous.

_`e2e-offline/harness.ts` was not building the app._ It had a comment claiming "the same wiring as
`main.ts`" and no database, projection, model or search — a configuration `main.ts` never produces,
because those are all built inside the block that builds the copy at all. It went unnoticed while the
database only fed offline search, which that suite does not exercise. Three test fixtures had the
same shape of fault: they wrote listings straight into the store, in a shape the platform has never
sent, with no projection involved.

Also: `drain` wrapped every row in one `try`, so a single container the database would not take
discarded every container after it in the same batch under one warning naming neither. Per row now.

ADR 0134 was written at the same time and is the reason ADR 0135 is small: the change feed carries
whole containers with the reader's own permission, resolved from the walk that already decided
readability, so catch-up applies rows instead of fetching them. It records a measurement that changes
what comes next — **`since=0` is not a first copy**, because the scan is over the instance clock while
the filter is per account, so a reader holding nothing pages ~1,250 pages of other people's churn to
reach its own. A first copy still needs an ACL-scoped sync, and that is the next thing to build.

Gate: build, lint, format, and every unit suite green (server, client 617, plugins 858,
desktop+protocol 319), plus all 23 `test:offline` specs. The browser e2e suite was **not** run: the
change is confined to `packages/desktop` and `docs/`, and `test:e2e` attaches to the running dev stack
and deletes its fixtures.

## 2026-09-07 — a first copy stops being a walk

ADR 0134 measured the gap the change feed leaves: it keeps a copy current and cannot start one,
because its scan is over the instance's clock. On the development instance — a clock past 636,000
against 58,663 live containers, of which the account in question can read 9,649 — a reader holding
nothing would page about **1,273 times** through other people's churn to deliver twenty pages' worth
of rows.

`GET /api/containers/all` (ADR 0136) scans the other way round: the ACL decides the set first, by
running the guard's own rule backwards. The guard climbs from a candidate to its root and says yes if
the chain holds something you own or were granted, so the seeds are exactly those two things and the
set is them plus everything beneath. **One rule, two directions — and if the two ever disagree, this
one is wrong**, which is what the test asserts rather than assumes: every id the route returns goes
back through `filterReadable`, and the sets must match.

Measured: ~1,273 pages becomes 20, at 338 ms each. The recursive CTE is recomputed per page, so a
whole first copy is about seven seconds of database time. Left there on purpose — the next step is
`container.root_id`, which exists and is indexed and would turn the descent into a lookup for every
reader whose grants are all at root level, and that is worth doing when a first copy is measured end
to end over the socket rather than now.

On the desktop the walk's whole job was discovery, so a first pass now fetches **no children listing
at all** — only bodies, for rows already in hand. Two things had to be got right:

- **A partial copy may claim nothing.** Rows from this route come from no listing, so `listed` has to
  be set another way, and that is only true because the set is closed: a copy holding every container
  this account can read holds every child of every one of them. Said once, after the paging
  completes, and not at all if the pass was cut short. The watermark follows the same rule.
- **`live<T>` casts what it parsed and does not check it.** A 404 body cast to a `FirstCopy` has no
  `rows`, which threw out of the middle of a pass and reported `failed` for a copy that should simply
  have walked instead. Found because the fixture server answers `{}` for anything it does not know —
  which is exactly what an older instance does, and the desktop app talks to whichever server it is
  pointed at.

The walk is not vestigial: it is the fallback for an older instance, and it is still how
`reconcileShares` copies a subtree that has just become readable.

**The offline harness was scoped for the third time.** It pretends the roots and the share list to
keep a pass inside its fixture; a first copy ignores both, so a spec that used to copy two containers
copied the signed-in account's nine and a half thousand and timed out. It now scopes the new route by
doing what the route does and narrowing it — because answering 404 there would have been less work
and would have left the suite exercising only the fallback, which is the mistake this harness has
made twice in one day.

What is still to do, in order: the socket push (rows arriving without being asked for), the shell
reading from its own in-memory store, and writes over the socket. `container.root_id` is the cheap
win inside the first-copy query when it matters.

## 2026-09-08 — a copy costs what you can read

Asked for reads to be priced by what a person can see, starting from where permission is granted, and
for the platform to behave that way generally. The first copy now does; the principle is ADR 0139.

**The rule was right and the plan was not.** A recursive CTE's cardinality is guessed at ten times its
seed, so for an account owning ten thousand containers the recursive term was estimated at 712,789
rows against 2,677 actual — and against an estimate like that a merge join over a full scan really is
cheaper than index lookups. Postgres sequentially scanned and externally sorted all 65,341 rows once
per level of depth, and again for every page.

It is a cliff rather than a slope, which is what made it invisible: the identical query costs **1.3 ms**
for an account with one container and **92 ms** for one with ten thousand, and the 92 ms is mostly
other people's data. So a big account's copy was priced by how much everybody else had. No cost knob
reaches it — `random_page_cost` at 4.0, 1.1 and 0.5 all keep the plan, and disabling the join types
fixes the recursion while poisoning the outer query (92 ms → 1,112 ms).

The descent is a loop now: the seeds, then one query per level over the frontier, so the planner costs
each level on what it actually is.

| frontier | per level | plan       |
| -------- | --------- | ---------- |
| 1        | 0.073 ms  | index      |
| 10       | 0.100 ms  | index      |
| 100      | 1.163 ms  | index      |
| 500      | 6.292 ms  | sequential |

A small account touches only its own rows. A large one tips a level onto a scan because it is about to
read much of the table anyway — and its _own_ size is what decides, which is the whole difference.
10,068 containers: **1.0 s**, from 5.2 s.

**Two traps.** The seeds nest — own a folder and also own the document inside it, which is every folder
anyone has made — so a descent still needs a dedupe even though containment is a tree; without it every
page held its rows twice and paging a set of 27 by two returned 2, caught on the first test run. And a
container in the trash is still a parent, so the frontier descends through soft-deleted rows while the
answer leaves them out.

**Where this still applies:** `AclService.resolveMany`, which resolves a reader's permission for a page
of containers and runs on every page of every copy, has the same shape — `Seq Scan on container parent
(actual rows=65,376)` inside its recursive chain, 13.3 ms for a thousand origins. Not changed: that
walk decides what somebody may read rather than how fast, and it deserves its own start rather than
the end of a long session. The fix is the same one, and ADR 0139 records how.

Green: build, lint, format, server 652, `test:offline` 24 of 24.

## 2026-09-08 — the gate stopped failing at random

`npm run check` is this repo's only quality bar, and it was failing about one test per run, in a
different file each time — `trash`, then `search` + `sharing`. That is the most expensive kind of red
there is: every one has to be investigated before it can be dismissed, and a gate people learn to
ignore is not a gate.

**Two causes, and only one of them was parallelism.**

`vitest.config.ts` set `fileParallelism: true` on the argument that a per-suite
`const prefix = \`<suite>-${Date.now()}\``makes sharing one Postgres safe. The prefixes do work; the
argument is wrong, because **not everything a suite touches is under its prefix**.`containerTypes.ready()`is the instance's plugin registry — one list — so`sharing`asserting which
types carry credentials reads a value another file may change mid-assertion, and`instance_settings`is a single row for the same reason. Neither belongs to a suite. Now`false`, which plain `npm test`and`npm run check` inherit: **2855 passed in 4.5 minutes**, and every red it produces is a real one.

`search.integration.test.ts` was a **genuine bug wearing a flake's clothes**. Its nonce was
`String(Date.now())` mapped through a ten-letter alphabet — unique, and not _distinct_: two runs
differ in one or two characters, and this suite has its own spelling correction, so a query reaches
the previous run's word. That needs the previous run to have left rows, which an interrupted run
always does — `afterAll` never happens. Five orphaned `search-…` owners were in the development
database, one holding `Folder bhihjjhefiehdquokka`, `Fox` and `Silver`, which is exactly what the
`type=document` assertion received instead of its own fixtures. The file already said precisely this
about `spellNonce` and never applied it to earlier runs of itself. Both nonces are random over
disjoint thirteen-letter alphabets now, so two runs cannot resemble each other by construction rather
than by nobody having been interrupted lately. The orphans were deleted.

**The browser suite keeps its eight workers, and the measurement is why.** `e2e/fixtures.ts` picks the
account by **worker index** — `e2e-w<n>@note.local` — so `--workers=1` is not a slower equivalent run,
it funnels all 149 tests through `e2e-w0`, which holds 15,983 live containers. The sidebar is a
virtual list, so the expected row is never in the DOM: **20.3 minutes, 112 passed, 27 failed**, every
sampled failure `treeitem … element(s) not found`. At eight workers it is 2.3 minutes and 149 passed.
Its files already run one at a time per worker, and the two browser reds seen this session were a
five-hour-old dev stack — gone on a fresh one, twice.

Green after a full reboot of the box: build, lint, format, unit 2855, e2e 149.

## 2026-09-08 — the row push was single-instance

Found by answering a question rather than by a test: does an open desktop app track other devices
live, or only every few hours? It tracks them live — container rows arrive on the socket and are
applied to PGlite at once, and a document that changes is named on the feed and `adopt`ed, so the
CRDT reconcile pulls its body without anybody opening it. The six-hour figure belongs to the
**backfill walk**, which now carries only what the push does not: bodies of documents that have not
changed since your watermark and were never copied, blob bytes, and the §5 text projection — and it
runs once per launch regardless of the gate.

**The gap the question uncovered.** `ContainerPush.announce` was wired to `ContainerService.onChange`,
an in-process emitter, and iterated the local connection registry. What crossed the Redis bus was the
older `containerChanged` **nudge**, not the row. At `server_replicas: 1` — the default — nothing was
wrong. At 2, a reader attached to the instance that did not make the change would have been told
something changed and never sent what it changed to: a browser stale until it reconnected, a desktop
copy stale until its next backfill pass, hours later. It was harmless while the shell re-fetched on
the nudge and stopped being harmless when reads moved into the client's own store (ADR 0135), because
the row is now the delivery rather than a hint that one is available.

Closed as the second half of the fan-out the hub already does for presence and CRDT deltas. The bus
never delivers to its own publisher, so `containerService.onChange` is exactly the local half and
`SyncHub.onContainerChanged` exactly the remote one, and neither can double the other. The change
kind is narrowed rather than cast on the way through: a rolling upgrade means the publishing instance
need not be this build, and a kind this one has never heard of is not something it can decide a push
for. Three tests on the branch and one that drives the real seam on a live socket — create a
container, rename it straight in the database so the local listener cannot fire, and assert the new
title arrives. It fails with the wiring removed. ADR 0137 amended.

**Also fixed, and not mine:** `survival.test.ts` asserted a rate-limit wait of exactly 38,000 ms, and
the value is a real-clock subtraction — `read` stores `Date.now() + 37s`, `untilReset` takes
`resetAt - Date.now()`. A millisecond between the two makes it 37,999 and the gate red for nothing.
Now a range.

**The desktop release needed nothing.** 1.0.0 win-x64 is published and current: the artefact in
`dist/desktop` has the same sha512 as the published row and as the 130,611,712 bytes downloaded
through the update route, and it was built five minutes _after_ `f55824ff`, the last commit to touch
`packages/desktop`. Everything since is `packages/client` and `packages/server`, neither of which the
app bundles — the shell comes from the server (ADR 0039).

Green: build, lint, format, e2e, server 658, the workspace unit suites, `test:offline` 24 of 24.

## 2026-09-08 — and what if a hundred accounts are large?

The right question to ask of the entry above, which was measured on an instance of 65,376 containers
whose largest account holds 16,733 — not enough spread to be evidence of anything. So the instance
was copied into a scratch database and grown to **1,065,376 containers by a hundred synthetic
accounts of 10,000 each**, then to 1,165,376 with one account of 100,000, and the same real accounts
were run against both.

**Other people: gone, and it holds.** One container, 1.5 ms at both sizes. 10,088 readable, 26.1 ms
against 26.4 ms. 15,565 readable, 34.1 ms against 39.9 ms. The recursive CTE this replaced, over the
same accounts, went 49.3 ms to **239.0 ms** and 64.5 ms to **221.0 ms** — per page.

**Concurrency is not where it breaks either.** Thirty-two distinct large accounts descending at once
finished in 471 ms of wall clock against 1,632 ms of serial work.

**Your own size was still quadratic, and that is what this session fixed.** The descent for an
account of 100,000 containers costs 356 ms, and a copy at a thousand rows a page ran it a hundred
times: **20.71 s of a 100-page copy was re-deciding the same thing**, against 0.64 s once the set is
derived once and held between pages. Keyed by reader, five-minute expiry, capped at a million ids
with least-recently-used eviction; a miss costs the descent again and nothing else, which is why two
servers behind a load balancer need share nothing.

Holding the set still turned out to be the _stronger_ guarantee. A copy already reads the clock
before its first page and the reader keeps that watermark, so a container created mid-copy is the
feed's to report — a page that quietly included it would hand over a row that nothing would ever
mention again. A page with no cursor is the first page of a copy, so a reader that gives up and
starts over gets the instance as it is now. Both properties are tested, and both tests fail with the
derivation put back inside the page.

**What is left, and it is now the only shape-level thing.** The set is materialised in the server's
memory — 100,000 uuids is some eight megabytes — so an account large enough to be uncomfortable
there needs the next design rather than a bigger cap. The data says what that is: ownership never
crosses a tree (645 trees on the development instance, not one with two owners), so the owned part of
a readable set is exactly `root_id = any(<my roots>)` and could be paged by a keyset index scan that
materialises nothing. Every grant on the instance is mid-tree, though, so the shared part stays a
descent, and merging two ordered streams under one cursor — plus an index on `(root_id, id)`, which
after 1.0.0 means a `0001_` migration — is worth doing on evidence rather than pre-emptively.
`AclService.resolveMany` is still untouched, for the reason given above.

Green: build, lint, format, e2e 149 of 149, server 654, `test:offline` 24 of 24.

## 2026-09-07 — a create costs no requests at all

The last thing the plan named that had not been done: "delete the page replay in
`loadChildren(force)`". Four callers — create, copy, link, move — each answered the server's own
authoritative row by throwing it away and re-listing the level it went into, and `loadChildren(force)`
replays _every page_ the level had. Making something in a folder somebody had scrolled deep into cost
up to fifty requests for one new row.

They place the row instead, with the same `relink` the push uses — one placement rule whether a row
arrived because this window asked for it or because somebody else changed it. Measured in a browser:
creating into an open folder now costs **zero requests**, and into a folder that has never been
listed, one page.

**It cost five browser tests to get right**, which is the part worth keeping. `relink` deliberately
does _not_ add a row to a level this window has never listed — it only counts it — because a pushed
row for a folder nobody has opened has no business loading it. That is right for the push and wrong
for these four, which have just put something into a level they are about to show: dropping a
container onto a closed folder left the folder with a chevron and nothing under it. Every unit suite
was green through all of it.

Two forced reloads are left and are deliberate: the reconnect resync, which re-lists the expanded
levels because a reconnect is exactly when this window does not know what it missed, and `restore`,
which is rare and already guards on the level being loaded.

### Also closed

- **The offline paging spec the plan asked for.** It pages a level two at a time through the cursor
  and asks for it backwards by title — shapes no walk ever stored, because a cursor is a value the
  copy would have had to answer to know. Checked both ways: passes against the model, fails against
  the response cache.
- **Two ADRs that contradicted themselves.** 0137 still stated the 64 KiB `bufferedAmount` ceiling as
  its mechanism four paragraphs above the section explaining that the ceiling measured zero and was
  replaced; 0133's addendum repeated the claim while using it to dismiss an objection that deserved
  more credit. A correction that leaves the original claim standing is worse than no correction.

Green: build, lint, format, server 652, client-side 1786, `test:offline` 24 of 24, browser e2e 149.

## 2026-09-07 — the measurement the plan asked for, and what it found

The plan's own verification list had one item nobody had done: typing latency in another window
_during_ a first copy, "which is the whole claim of the prioritised send queue, and nothing else tests
it". Doing it said the backpressure shipped in ADR 0137 did nothing at all.

A five-megabyte copy to a client on a **100 KB/s link** took 51 seconds. Across the whole of it
`bufferedAmount` read **0** and the push waited **0** times, while a `ping` on the same socket took
**35.4 seconds** to come back against 5 ms on an idle one. Another socket was unaffected throughout,
so it was this socket's backlog and nothing else.

`bufferedAmount` counts what the _server process_ has queued, and it had queued nothing: the kernel's
send buffer accepted every write. Megabytes sit there, beneath anything the library exposes, and Node
only starts buffering — and the number only starts meaning something — once the kernel pushes back. On
a fast link the copy is database-bound and never fills anything, which is exactly why the ceiling
looked fine for a week.

The bound is now an acknowledgement: a WebSocket **ping after each frame**, and the pong is proof the
peer has read everything before it. The protocol's own ping rather than a frame of ours, so there is
nothing to negotiate and no older client that can fail to answer.

|                                           | worst live-frame delay | copy   |
| ----------------------------------------- | ---------------------- | ------ |
| 64 KiB `bufferedAmount` ceiling, 100 KB/s | 35.4 s                 | 51.7 s |
| ping/pong, same link                      | 2.2 s                  | 54.6 s |
| ping/pong, loopback                       | 1.4 ms                 | 4.6 s  |

### And the first copy is four times faster

Measured before building anything, which is what settled the last follow-up. The recursive ACL scan is
**fixed cost per page, not per row** — 245 ms for 500 rows, 226 ms for 2,000, 287 ms for 5,000 — so
asking for 500 paid it twenty-one times where ten would do. Both callers now ask the route's cap of
1,000. And **147 ms of that 245 was the JIT**: `jit = off` makes the same page 88 ms, because a
recursive CTE over a large table estimates expensive and does comparatively little, which is the shape
that crosses `jit_above_cost` and loses. `SET LOCAL`, so the decision stays in the query that was
measured.

A first copy of 10,002 containers went from **5.2 s to 1.3 s**.

**`container.root_id` is not the fix** — though the reason given here first was wrong twice over, and
the correction is in ADR 0136. It needs **no migration**: the column already exists, is `not null`,
fully populated and indexed. And rewriting the readable predicate around it returns the identical set
(10,068 either way) while being 1.6× faster for one account and _no_ faster for another.

What the measurement actually says is that both of these are constant factors on a cost of
**Θ((R / B) · (N log N + R))** — each page recomputes the readable set from nothing, and that
recursion merge-joins by sequentially scanning and externally sorting the whole `container` table once
per level of depth. So doubling the instance doubles every account's first copy, even for an account
that can read none of the new rows. The fix is the one ADR 0133 named and deferred: compute the
readable set once per copy and stream it, which is Θ(N log N + R) for the whole copy instead of
Θ((R/B) · N log N). The steady state is already Θ(Δ) — the feed uses `container_rev_idx` and a page
costs 0.289 ms.

**The first copy being done twice on a launch is measured and left alone.** With `copyBatch` at 1,000
the overlap is about ten requests, once per account per machine, and removing it would mean
re-coupling the walk to the push's completeness one commit after separating their watermarks for
correctness.

Green: build, lint, format, server 652, client-side 1786, `test:offline` 23 of 23, browser e2e 149.

## 2026-09-07 — the push was writing the walk's watermark

Found by auditing the migration rather than by anything failing, which is the point worth keeping: the
copy said it was complete and the pass was told there was nothing to do.

`backfill.watermark` means **"every container up to here is here in full"** — its row, its §5 text
projection, its blob listing, its bytes. The container push (ADR 0137) copies rows and adopts
documents; it fetches no projection and no blob and was never meant to. It was writing that same line
after every batch. So a running app pushed the rows for everything that changed, moved the walk's
watermark to the server's clock, and the walk's next pass asked the feed for changes since _that_ and
was told there were none. The bodies were never fetched.

The symptom would have been a container whose row is in the copy, whose document arrives over the
socket, and whose **text projection and pictures are simply absent**: offline search does not find it,
its attachments do not draw. On a machine whose settings panel says the copy is complete. Nothing
errors anywhere along that path.

The push keeps `push.watermark` now and reads the walk's only as a **floor**, which keeps the good half
of sharing — a copy filled over HTTP is not sent all of it again — at the cost of the walk re-fetching
rows the push already delivered, which is idempotent and bounded. The logic moved out of `main.ts`
into `store/watermarks.ts` for a reason the four tests make plain: nothing can import `main.ts`, so
the one piece of arithmetic that decided whether the copy was complete had no test at all.

**Also settled while auditing:** the plugin API's listings deliberately stay a request, and the batch
routes stay, because both are still what the shell and its copy ask with. What is genuinely still
open is one measurement — typing latency in another window _during_ a first copy, which is the whole
claim of the push's 64 KiB ceiling and is the one thing nothing tests.

Green: build, lint, format, server 651, client-side 1786, `test:offline` 23 of 23. One unidentified
intermittent in the client-side suite: a single test failed in two runs, was never captured by name,
and has not recurred in eight since. Recorded rather than claimed clean.

## 2026-09-07 — the socket carries four writes, not every route

`app.inject` is gone. The first version of ADR 0138 carried a method and a path and dispatched them
through the real route stack, which cannot drift from it — a sound argument for a design that was
still wrong in two ways that only showed up written down. It made **every** write route on the
instance reachable over a second transport, to save a connection setup on four of them. And it was
HTTP-shaped: `inject` reports loopback for everything, so the rate limiter had to be handed the
socket's real address by hand or one account silently got two write budgets, and request ids, audit
lines and tracing were the same problem waiting.

What replaced it is a registry of four operations — `containerCreate`, `containerUpdate`,
`containerMove`, `containerDelete` — named in the protocol, so an operation nobody added is a frame
that does not parse rather than a missing case in a switch. The drift the router protected against
turned out to be small, because the handlers it stood in for are one line each onto a service: the
schema is the route's own object out of `@note/protocol`, the ACL is inside `ContainerService`, and
the error shape is the error handler's own `AppError` branch, extracted rather than restated.

**Narrowing it made a promise keepable that the router version could not make.** An `error` frame now
means nothing ran; a `response` means it did, refusal included. Every check happens before the one
call that touches state. That is what lets a client fall back to HTTP with no chance of writing twice
— and it deleted a list of "codes that mean it did not run" that had been agreed by comment across two
packages.

Verified in a browser: creating a container from the tree's context menu and renaming it made zero
HTTP writes, and both are on the server.

### The rest of the migration

- **`containerRoots` comes out of rows.** It was the last container read still keyed by the URL it
  arrived on, and it only worked because that URL has no query string — a coincidence rather than a
  design, so a root renamed or shared while the machine was away stayed wrong until it was next
  online. The model reproduces `ContainerService.roots` without needing to know anything about the
  ACL: a first copy holds everything the account can read, and a shared folder _inside_ somebody
  else's tree keeps the real `parent_id` it was given, so "no parent" is exactly the set the route
  returns.
- **Plugins read the shell's store.** `containerApi` is one object handed to every plugin by
  reference and it went straight to the network for every call, with no cache anywhere, while the
  shell beside it held the row and was being kept current by the push — a calendar drawing thirty
  entries asked thirty times for containers the window already had. `get` is `ensureContainer` now and
  `many` checks the store for the whole set before one batch for the rest.
- **Listings deliberately stay a request.** A level is ordered by the platform's collation and paged
  by a keyset cursor on it. Answering that from memory would mean a _third_ implementation of the
  order, in JavaScript, beside the server's SQL and the desktop copy's — and `Intl.Collator` is not
  Postgres ICU. A folder that sorted one way online and another in a plugin's panel would be worse
  than the request it saved.
- **Dead HTTP removed:** `api.me()` and `api.emitNotification()` had no callers at all, and `cacheKey`
  had become the identity function called at six sites. Three comments still told callers to omit
  `sort`/`dir` "because the desktop copy keys listings by URL" — half true, and now says which half:
  the primary path is rows, and it is the _fallback_ for a level the model has not seen to its end
  that still turns on the URL.

The harness needed one honest change to go with the roots: it pretends the fixture is a root to scope
itself, and that pretence lived in the response cache, which the shell no longer reads. It now covers
the model too, with a lifetime that matches the copy rather than the pass.

Green: build, lint, format, server 651, client-side 1782, `test:offline` 23 of 23, browser e2e 149.

## 2026-09-07 — a write is a frame, and the offline suite stopped racing

Stage 5, and the end of the plan the last four entries have been working through. `request`/`cancel`
out, `response` back, correlated by an id the client owns — and `serverErrorSchema.replyTo`, written
for this two milestones ago and never sent by anything, finally has a sender (ADR 0138).

Verified in a browser against the running instance: creating a container from the tree's context menu
and then renaming it made **zero** HTTP writes from the page, and both are on the server.

Three things from building it are worth carrying:

- **The server dispatches through `app.inject`.** A socket write goes through the same hooks, the
  same validation, the same rate limiter and the same ACL as the identical HTTP call, because it _is_
  the identical HTTP call with the network taken out. The alternative — a table mapping frame types
  to service methods — is a second copy of the routing layer, one merge away from disagreeing with
  the first about who may do what. It also meant threading `request.ip` through: the limiter keys on
  address plus token hash and `inject` reports loopback for everything, so without it one account
  quietly gets two write budgets. Not observable over loopback, which is why it is a comment and not
  an assertion.
- **A dispatched write is never retried on another transport.** The server may have made the row and
  lost the answer, so falling back to `fetch` is how one create becomes two. `retryable` is true only
  for a socket that was not open and for refusals that happen before anything runs. The test asserts
  `fetch` was never called rather than looking at the error, and it fails with the guard removed.
- **Writing that test found a real gap.** Only the socket that dies _without saying so_ broke its
  pending writes; a graceful close — a server restarting, a lid closing — left one waiting on its own
  thirty-second backstop while the shell was already reconnected. The test took 8273 ms to pass. It
  now takes 1 ms, and a slow green test is the shape that bug always has.

**The desktop deliberately keeps writing through its own origin**, and not out of caution: a window's
`/api` request already ends at that machine's `LocalOrigin`, which applies the write to the copy and
queues it in the outbox when there is no server. Carrying it over a socket that ends in the same
process, to hand it back to that origin, is a longer route to the same place. The gateway refuses such
a frame to the window that sent it and drops an unasked-for `response` — worth having on its own,
because everything it does not recognise is forwarded and returned through `toWindows`, which is a
broadcast.

ADR 0133's "alternatives considered" argued against pushing over the socket eight hours before it was
done. It now carries an addendum saying which two of its premises changed, rather than being quietly
reversed.

Green: build, lint, format, server 650, client-side 1779, `test:offline` 23 of 23 twice. The browser
e2e suite was not run.

## 2026-09-07 — containers are pushed, and two offline specs are red

`containersSince` out, `containers` batches back (ADR 0137). The shell's three reactions to
`containerChanged` are gone with both debouncers: 25 renames used to be 25 requests in every open
window, then one after a debounce, and are now none. Verified in a browser against the running
instance — a rename, a creation and a deletion made entirely server-side each reached the sidebar with
**zero** requests from the shell.

Two things came out of building it that are worth carrying:

- **Backpressure did not exist anywhere.** `grep bufferedAmount packages/` returned nothing. The push
  stops above 64 KiB. _(Corrected later the same day: measured, that ceiling bounded nothing —
  `bufferedAmount` cannot see the kernel's send buffer. The push now waits for the peer to acknowledge
  each frame. See the entry above.)_ It is deliberately not a two-lane queue — live frames are sent
  synchronously by their own paths, so the bound achieves by arithmetic what a scheduler would.
- **`ChangeFeed.now()` was 190,000 revisions behind.** It took the lowest of three sides, conflating
  "unsettled" with "maximum": `crdt_update` peaked at 454,892 while `container` was at 645,726 simply
  because nobody had edited a document in a while. Harmless while the only consumer polled a feed and
  re-read a range it already had; not harmless once the server pushes, because a reconnecting client
  was sent its whole workspace again. A fully settled side constrains nothing now.

### The two `e2e-offline` specs, and what they were actually measuring

Both fixed; the suite is 23 of 23, twice, and about two minutes faster than it was. Neither cause was
in the read path the specs were pointing at, and both were the same kind of thing: **the harness is a
third copy of `main.ts`'s wiring, and it was missing two guarantees the application has never been
without.**

- **The plugins' code was never copied.** `main.ts` runs `PluginAssets` on its own timer for every
  setting that keeps anything (ADR 0105), so the machine holds every enabled plugin's bundle long
  before anybody goes anywhere. The harness built one and ran it only inside `copyEverything`. So the
  only plugin code in the copy was whatever the _shell_ had finished importing — and the shell imports
  all fifteen bundles at startup, taking about two seconds over it. Every spec here was pulling the
  plug in the middle of that: the copy held four bundles out of fifteen, the shell's next refresh pass
  re-imported the other eleven, and eleven `503`s landed in a console two specs assert on. It passed
  for as long as it did because the shell was a little ahead of the test — until reads started being
  answered locally, which made expanding a level fast enough to arrive _before_ the plugins did. The
  fix is `plugins.run()` on the way offline, which is what a real machine has done by then.

- **The copy never learned that a container had been deleted.** A fixture root is a child of Home, and
  each spec deleted its own in a `finally` — on the server. Nothing told the copy: the gateway was
  constructed without `onContainerGone` (ADR 0124's live half), and the walk's end-of-pass sweep, the
  other half, does not run in this suite. So the _offline_ tree drew every fixture the run had ever
  made. That was invisible while listings came from the instance, which of course knew they were gone.

  What turned three phantom rows into a failure is that **the sidebar is a virtual list**:
  `SidebarRows` mounts the first `viewport / row + 12` rows and no more. At twenty-nine children of
  Home it drew twenty-eight, and the one it left out was the newest — which, sorting last, is the row
  every spec here is looking for. The model had all twenty-nine the whole time. Nothing about the
  failure looks like a stale fixture, and the specs that fell over moved around the file between runs
  because what mattered was how many fixtures had accumulated by then.

  `onContainerGone` is now wired, because the harness should be wired like `main.ts` — but it is not
  what makes this deterministic: the delete happens a moment after asking for the network back, and
  the gateway's socket has usually not finished reconnecting, so six of a run's twenty-three frames
  were still being missed. The cleanup says what it means instead and drops the row itself. This suite
  tests offline reads; removal propagation has its own tests.

The general lesson is the one this file keeps relearning: **a harness that leaves out one of the
application's background guarantees does not fail, it becomes a race**, and the race is won by
whichever side is currently slower. Making reads local made the shell faster, and two assertions that
had always been one step from failing took the step.

Everything else is green: build, lint, format, every unit suite (server 643, and 1766 across
client, ui, plugins, desktop, protocol and container-model) and `test:offline` at 23 of 23. The
browser e2e suite was not run.
