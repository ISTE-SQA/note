import type { RouteName } from "@note/protocol";

/**
 * What this app does with each of the platform's routes when there is no server (ADR 0107).
 *
 * ### Why a table
 *
 * The offline backend used to decide this in the flow of `answerWithoutServer`: two special cases,
 * then "does the copy happen to hold this exact URL string", then `503`. Which meant three different
 * facts arrived as one identical response —
 *
 * - this route has no offline implementation, and should have one;
 * - this route has one, and this URL was never copied;
 * - this route can never be answered here and never will be.
 *
 * — so **a feature nobody had implemented offline was indistinguishable from one that worked**. That
 * is how ADR 0041's "Everything" setting shipped copying no documents at all, twice: once because the
 * walk could not fetch them and once because it could not fetch the plugin code that draws them. Both
 * looked, from every angle available, like a copy that had finished.
 *
 * ### Why it is exhaustive
 *
 * `Record<RouteName, ...>` over the catalogue. Adding a route to the platform stops this package
 * compiling until somebody writes down what the app does with it — which is the only mechanism that
 * has ever been proposed for keeping the answer from silently defaulting to "nothing, and no one
 * noticed". {@link needsServer} is a perfectly good answer; it is not the absence of one.
 */

/**
 * The five things this app can do with a request when the server is not there.
 *
 * Deliberately about **where the answer comes from** rather than about whether the route "works
 * offline", because that second question has no useful answer: a `GET` that is in the copy works and
 * the same `GET` for a container nobody opened does not, and they are the same route.
 */
type OfflineAnswer =
    /**
     * From the stored response, keyed by the URL the shell asked with (ADR 0041). Held or not held is
     * a fact about this machine; the route is one the copy is *meant* to hold.
     */
    | "copy"
    /**
     * From the local database, as **rows** rather than as a remembered answer (ADR 0041).
     *
     * The distinction from `copy` is not where the bytes live, it is whether the question has to have
     * been asked before. A stored response answers exactly the URL it arrived on; a table answers any
     * paging, ordering or filtering of what it holds, and a batch read whose subjects are named in
     * the query string — which no walk can ever have fetched, and which was the whole reason four
     * routes here were `copy` and permanently 503.
     *
     * Still copyable, for {@link servedFromCopy}: a miss is "this machine has not got that yet",
     * which is the sentence the shell already knows how to show.
     */
    | "model"
    /** The app answers it itself, out of something other than the response cache. */
    | "app"
    /** Written into the copy now and sent when there is a server again (ADR 0042). */
    | "outbox"
    /**
     * Needs the server, on purpose. Everything that changes what other people see, everything
     * administrative, and everything whose answer is a live computation somewhere else.
     */
    | "server";

/** The answer for a route only the server can give. */
const needsServer = "server" satisfies OfflineAnswer;

/**
 * Every route, and where its answer comes from with no server.
 *
 * Grouped as the platform groups them, and each group carries the reasoning for the ones that are not
 * obvious. Where a whole group is `server` it is said once, at the group.
 */
const offline: Record<RouteName, OfflineAnswer> = {
    // --- the assistant ------------------------------------------------------------------------
    // A turn is a conversation with a model that is not on this machine. What the shell needs in
    // order to *say* that clearly — the model list, the approvals — is worth holding.
    agentApprovals: "copy",
    agentModels: "copy",

    // --- accounts and sessions ----------------------------------------------------------------
    // The session is the exception, and it is the line that keeps somebody signed in through a
    // tunnel that answers 401 to everything: this process is holding the refresh token, so it can
    // answer a refresh out of what it has (ADR 0042). Everything else here changes a credential,
    // and a credential changed on a machine that cannot tell the server is a credential in two
    // states — so they all wait.
    authRefreshCreate: "app",
    authMe: "copy",
    authAccounts: needsServer,
    authAccountUpdate: needsServer,
    authInviteDelete: needsServer,
    authInviteRedeemCreate: needsServer,
    authInvites: needsServer,
    authInvitesCreate: needsServer,
    authLoginCreate: needsServer,
    authLogoutCreate: needsServer,
    authMePasswordCreate: needsServer,
    authMeSettingsUpdate: needsServer,
    authMeUpdate: needsServer,
    authMeTotpConfirmCreate: needsServer,
    authMeTotpCreate: needsServer,
    authMeTotpDelete: needsServer,
    authPasskeyDelete: needsServer,
    authPasskeys: needsServer,
    authPasskeysChallengeCreate: needsServer,
    authPasskeysCreate: needsServer,
    authPasskeysLoginChallengeCreate: needsServer,
    authPasskeysLoginCreate: needsServer,
    authPasskeysSupport: needsServer,
    authPasskeyUpdate: needsServer,
    authSessionDelete: needsServer,
    authSessions: needsServer,
    authSessionsRevokeOthersCreate: needsServer,

    // --- blobs --------------------------------------------------------------------------------
    // The bytes of a container are copied with it, under the URL the shell builds (`lib/blobs.ts`),
    // `containerId` and all. An upload is taken by this machine and queued (ADR 0227), below.
    /**
     * **From rows, because no walk has ever fetched this URL.**
     *
     * `copy` for its whole life, and wrong for the same reason `blobSource` was: the walk fetches a
     * container's *listing* and each blob's *bytes*, and nothing has ever asked for the row on its
     * own. So it was a route declared copyable that nothing writes — the unconditional 503 wearing
     * the words "not copied yet" that the comment on the batched reads below warns about — and it
     * was the one in front of every file the product draws, because the viewer reads the safety
     * flag off this row before it will fetch a byte. A paper's PDF, fully copied, would not open.
     *
     * The listing the walk *does* fetch already contains this exact object, and the projection
     * already keeps it in `container_blob`. So there was never anything to copy: only a row to read.
     */
    blob: "model",
    blobContent: "copy",
    /**
     * Which container these bytes were exported from — what draws an attachment as the thing it is
     * rather than as a filename (§7.7).
     *
     * **The server's answer, kept; never one derived here.** This was `model` for a while, answered
     * from `container_blob` — but that table records which container *lists* a blob, and the
     * question is which container *rendered* it (a verified `export` reference, which nothing on
     * this side holds). For a PDF somebody sent into a chat the two differ: the platform says
     * `null`, and the copy named the file's own container. So whenever the server was slow to
     * answer, a received attachment was drawn as an embed of itself, behind the "not marked safe"
     * gate, and opening it went through the embed's slow road; online after a restart it was a pill
     * again. The walk fetches this route beside each blob's content (`backfill.ts`) and every answer
     * that passes through is kept, so the copy holds the server's own sentence; a miss is a 503,
     * which `exportSources` reads as "a file", the right fallback.
     */
    blobSource: "copy",
    /**
     * **A file is taken here and delivered later** (ADR 0227). The ticket is made on this machine with
     * an id decided here, the bytes are kept in the copy, and both calls are queued; the platform
     * honours the id (`CreateUploadRequest.id`). Answered by `takeUpload` (origin/uploads.ts) whether or not
     * there is a server, so this entry only ever describes the no-copy case's absence of one.
     */
    blobContentSet: "outbox",
    blobCreate: "outbox",
    /**
     * **The safe/unsafe flag, changed here and delivered later** (§7.2). It was `server`, which put
     * "This needs the server" in front of a PDF this machine held in full, over a decision that is
     * the person's own. The flag is a field of a row the copy holds, so `safetyOffline` (origin/blob-safety.ts)
     * changes it there and queues the `PATCH`, the way a saved workspace's patch is.
     */
    blobUpdate: "outbox",

    // --- the assistant's conversations --------------------------------------------------------
    // A chat is readable — the transcript is a container like any other — and cannot be added to,
    // because the answer to a prompt comes from a model. What the shell must do with that is say so
    // rather than appear to start something: see `e2e-offline`'s "says a new conversation needs a
    // server, rather than pretending to start one".
    chat: "copy",
    chats: "copy",
    chatActiveCreate: needsServer,
    chatCreate: needsServer,
    chatForkCreate: needsServer,
    chatUpdate: needsServer,

    // --- containers ---------------------------------------------------------------------------
    // The heart of it (ADRs 0135 and 0042). Reading comes from rows; the four structural
    // edits are written into the copy and queued; everything else is a computation the server owns.
    container: "model",
    /**
     * **Composed, not copied** — the ids are in the query string (ADR 0059).
     *
     * `copy` is the wrong answer for a route whose URL is decided at render time: a view asks
     * `?ids=a,b,c` and the next one asks `?ids=b,d`, so there is no key a walk could have filled and
     * no launch on which either is a hit. Classified `copy` they were a **guaranteed** 503 — one that
     * read, correctly by the table's own rules, as "not copied yet" and would never become anything
     * else however long the copy ran.
     *
     * `model` now, and the change is more than bookkeeping: this used to be composed out of the
     * `/api/containers/:id` keys the walk happened to have filled, so it could answer for a container
     * whose own row had been fetched and not for one that had only ever appeared in its parent's
     * listing — which is most of them. A `where id = any(...)` has no such gap.
     */
    containerBatch: "model",
    containerBlobs: "model",
    containerCanEmbed: "copy",
    /**
     * **Re-paged from rows** (ADR 0135).
     *
     * This was the worst case of URL keying in the product, and the comment that used to stand here
     * described the symptom as permanent: a page was identified by its `limit`, the walk stored 200,
     * the sidebar asked for 200, and the three plugin views that ask for 500 (mediawiki's page,
     * rocketchat's conversation, literature's index) were "copy in principle and a miss in practice".
     * A reordered listing was a miss for the same reason, and so was a filtered one.
     *
     * None of that survives rows. `ContainerModel.children` runs the server's own query — the same
     * displayed-title CASE, the same keyset on `(sorted value, id)`, the same `limit + 1` — over
     * whatever this machine holds, so a level copied once answers every paging, ordering and filter
     * of itself. What it will **not** do is answer a level it has not seen to the end; see
     * `database.ts` on `listed`, because a listing that is quietly short is worse than a 503.
     */
    containerChildren: "model",
    /*
     * The batched reads the walk fills the copy *with* (ADR 0132), and `server` is the right answer
     * for all four.
     *
     * They exist so that one pass costs two thousand requests instead of two hundred thousand, and
     * nothing ever reads them back out: what the walk does with an answer is write its parts under
     * the **per-container** URLs the shell asks with — `/api/containers/:id/text`, `:id/blobs`,
     * `:id/children?limit=200` — exactly as `rows()` has always done with the container rows a
     * listing carried. So the copy holds everything these fetch and holds none of it under these
     * URLs, which is the same arrangement `containerCrdt` has had since ADR 0041.
     *
     * Classifying them `copy` would be the mistake this table was built to catch: a route declared
     * copyable that nothing writes is an unconditional 503 wearing the words "not copied yet".
     */
    /**
     * The first copy (ADR 0103). `server` for the same reason the feed is: it is how the copy is
     * *filled*, and a machine with no server has nothing to fill it from.
     */
    containerFirstCopy: needsServer,
    containerChildrenBatch: needsServer,
    containerTexts: needsServer,
    containerBlobsBatch: needsServer,
    containerCrdtBatch: needsServer,
    // The body of one container, out of the same place `containerContents` gets a page of them —
    // this peer's `content` document (ADR 0042), which is what the server reads too. Never walked as
    // a URL of its own, so `copy` was a 503 for every reader that is not an editor.
    containerContent: "app",
    containerContents: "app",
    containerRoots: "model",
    /**
     * **Stored, and as fresh as the last time the server composed it** — a limit, stated rather than
     * fixed (ADR 0103).
     *
     * The server computes this live on every request; the copy holds the answer it was last given,
     * refreshed only by an online `GET` or the "Everything" walk. So a document edited since — here,
     * or anywhere, with the change already in this peer's CRDT — answers offline with its older text.
     * Declining when the document is newer does not help, because the response cache behind the model
     * holds the same older body; and composing the text here would be this machine deriving what only
     * the server may say (a budget, a plugin's own `toText`, a folder's child listing). Nothing in the
     * shell reads this route today — the agent and the plugins' services do, and both need the server.
     */
    containerText: "model",
    containerTypes: "copy",

    containerCreate: "outbox",
    containerUpdate: "outbox",
    containerMoveCreate: "outbox",
    containerDelete: "outbox",

    // The document itself does not travel this way: it reaches the shell over the socket and, with
    // no server, out of the local peer (ADR 0042). The walk fetches this route to *fill* that peer
    // and nothing ever reads it back out of the cache, so there is nothing here to answer with.
    containerCrdt: needsServer,
    containerCrdtSet: needsServer,

    containerAcl: needsServer,
    containerAclSet: needsServer,
    containerAclLeave: needsServer,
    // Who a container reaches is a live answer about other people, and giving up a share is a
    // decision that has to land where it can be enforced. Neither is a thing this app may guess at.
    containerSharing: needsServer,
    /*
     * The sidebar's Shared section, held. It names containers in *somebody else's* tree, so it is the
     * one listing the walk cannot reach by descending from this account's root — and without it a
     * disconnected app draws a sidebar that quietly omits everything that was shared, which looks
     * exactly like nothing having been shared.
     */
    containerShares: "copy",
    containerContentSet: needsServer,
    containerCopyCreate: needsServer,
    containerExportCreate: needsServer,
    // A mirror pulls from somebody else's system, which is upstream of the server, not of this app.
    containerMirrorCreate: needsServer,
    containerRestoreCreate: needsServer,
    /*
     * The trash, all three of it, and `server` is the decision rather than the fallback (ADR 0123).
     *
     * The **listing** could be copied and must not be. It is what somebody reaches for when they have
     * just lost something, and a held copy would answer with the trash as it stood whenever the walk
     * last ran — offering to restore what has already been purged and, worse, quietly omitting what
     * was deleted since. An emergency tool that is confidently out of date is worse than one that
     * says it needs the server.
     *
     * The **two destructive ones** may never be `outbox`, which is the whole reason they are routes
     * of their own rather than a flag on `containerDelete` (which *is* `outbox`, correctly — the trash
     * is what makes that safe). A permanent delete queued on a plane and replayed on landing cannot be
     * taken back, and the idempotency ledger that would stop it being applied twice lives in the same
     * database a restore rewinds (ADR 0122). So they need a server, and the app says so.
     */
    containerTrash: needsServer,
    containerTrashEmpty: needsServer,
    containerPurgeCreate: needsServer,
    // Same reasoning as the purge above, and it never arrives here in any case: a plugin service is
    // not something a window holds, so nothing in this process is ever the one asking.
    containerDiscardCreate: needsServer,
    containerSearchCreate: needsServer,
    containerSecrets: needsServer,
    containerSecretsSet: needsServer,
    containerSecretsStatus: needsServer,
    containerByType: needsServer,
    /*
     * The change feed (ADR 0103), and `server` is the only answer that means anything: it is a
     * question *about* the server — what has happened there since this machine last looked — so a copy
     * of yesterday's answer is not a stale version of it, it is a different question. The walk asks
     * this one when there is a server and skips it entirely when there is not.
     */
    containerChanges: needsServer,

    // --- the people on this instance ----------------------------------------------------------
    /*
     * The directory the sharing dialog picks from, and a live question about other accounts — one
     * this app has no business guessing at, and no reason to: the **names** the sidebar needs come
     * with `containerShares`, which carries a summary of every owner it names. Nothing reads this
     * route out of the copy, so holding it would be bytes kept for a dialog that needs the server
     * anyway to save what it collected.
     */
    users: needsServer,

    // --- the desktop app's own updates --------------------------------------------------------
    // There is no point pretending: an update is bytes from the server (ADR 0101).
    desktopReleases: needsServer,
    desktopReleaseArtifactSet: needsServer,
    desktopReleasesCreate: needsServer,
    desktopUpdateFile: needsServer,

    // --- exports ------------------------------------------------------------------------------
    // A job on a queue, rendered by a service (ADR 0006).
    exportJob: needsServer,

    // --- health -------------------------------------------------------------------------------
    // **The probe, and its failure is the product.** This is the request whose refusal is how the
    // app decides it is offline at all, so answering it from anything here would be answering the
    // one question that must not be answered locally.
    health: needsServer,
    healthReady: needsServer,

    // --- the instance's own settings ----------------------------------------------------------
    // Read from the copy so the shell can draw itself; changed by an admin, on the server.
    instanceSettings: "copy",
    instanceSettingsUpdate: needsServer,

    // --- the render service -------------------------------------------------------------------
    // Not a route a window ever calls: the render service talks to the platform directly.
    internalRenderJobs: needsServer,
    internalRenderJobsFailureCreate: needsServer,
    internalRenderJobsResultCreate: needsServer,

    // --- notifications ------------------------------------------------------------------------
    // A notification is about something that happened somewhere else, so the list is worth holding
    // and everything that acknowledges one has to reach the server to mean anything.
    notifications: "copy",
    notificationMutes: "copy",
    notificationDelete: needsServer,
    notificationMutesSet: needsServer,
    // Only the settings dialog asks, and without an answer it still lists what has notified or is muted.
    notificationSources: needsServer,
    notificationReadCreate: needsServer,
    notificationsClear: needsServer,

    // --- push ---------------------------------------------------------------------------------
    // A phone registering for pushed notifications (ADR 0211). The registration is the server's
    // record of where to send, so there is nothing a copy could answer it with.
    pushDevices: needsServer,
    pushDevicesCreate: needsServer,
    pushDeviceDelete: needsServer,

    // --- plugins ------------------------------------------------------------------------------
    // The registry and the code, which are what make a copied container openable at all (ADR 0102):
    // a document whose bytes are here and whose plugin is not opens exactly as blank as one with no
    // bytes. The runtime registry is the one a window reads; `plugins` is the administrative list.
    pluginRuntime: "copy",
    pluginAssets: "copy",
    // What each bundle is made of. Held, because the answer with no server is the one that says how
    // much of the plugins' code is on this machine — a panel that goes blank exactly when somebody is
    // checking whether they can work is the failure this table exists to make impossible.
    pluginBundles: "copy",
    // An RPC to a plugin's service. Actions the plugin declares as `deferrable` are queued; the rest
    // are refused promptly, which is a feature — a plugin call that hangs for ten seconds with no
    // server is the app looking broken rather than looking offline.
    pluginRpcCreate: "outbox",
    plugins: needsServer,
    pluginCreate: needsServer,
    pluginDelete: needsServer,
    pluginMe: needsServer,
    pluginTokenCreate: needsServer,
    pluginTriggersCreate: needsServer,
    pluginUpdate: needsServer,
    pluginUserSettingsUpdate: needsServer,

    // --- search -------------------------------------------------------------------------------
    // The one route the copy could never answer from a stored response, because a query nobody has
    // typed before has no cached answer. It has an index of its own instead (ADR 0041).
    search: "app",

    // --- storage ------------------------------------------------------------------------------
    // A measurement of the server, taken now. A stored answer would be yesterday's number presented
    // as today's, and the settings section says what this machine holds from the app instead.
    storage: needsServer,

    // --- personal access tokens ---------------------------------------------------------------
    tokens: needsServer,
    tokenCreate: needsServer,
    tokenDelete: needsServer,

    // --- the shell's layout -------------------------------------------------------------------
    // Which tabs are open is read from the copy, so the window comes back looking like itself.
    viewGroups: "copy",
    /**
     * **A patch of a workspace the copy is already holding**, and the one write here that waits.
     *
     * `server` for its whole life, and the comment beside it said "and wait" the whole time — which
     * `server` does not do; it refuses. The shell disagreed with the classification too, and had to:
     * `state/layout.ts` opens, closes, renames and refiles a workspace **locally first** and sends
     * afterwards, because a rail that waits for a round trip before it redraws is a rail that lags
     * the click. So with no server, opening a saved workspace worked, the rail moved, and a toast
     * said "This needs the server" on top of it.
     *
     * The toast was the visible half. The invisible half was that the patch went nowhere: a relaunch
     * still offline drew the listing out of the copy and found the workspace that had been closed
     * open again, because nothing had written the change down. `layoutOffline` (origin/workspaces.ts) patches
     * the held listing and queues the request, which is what `outbox` has meant since ADR 0042 —
     * this is the same arrangement the four structural container edits have.
     */
    viewGroupUpdate: "outbox",
    /*
     * The other three stay, and it is a decision rather than work left undone.
     *
     * A **create** and a **reorder** are the server deciding something rather than a patch of a row
     * this machine holds: a saved workspace is a document that does not exist anywhere yet, and a
     * reorder is a fractional index computed between two neighbours. A **delete** of a saved layout
     * is not a thing to replay from a queue a week later.
     *
     * None of them is in anybody's way, because the workspace somebody opens on a plane is not one of
     * these: an unpinned group never touches the server at all (`lib/local-view-groups.ts`), so `+`,
     * its tabs and its panes are local by construction. Saving one *as* a workspace is the gesture
     * that needs the server, and it is a gesture, with a dialog, that can be made again on landing.
     */
    viewGroupsCreate: needsServer,
    viewGroupDelete: needsServer,
    viewGroupReorderCreate: needsServer,

    // --- workflows ----------------------------------------------------------------------------
    // A run happens on the server, over operations the server holds (ADR 0057).
    workflowCatalogue: "copy",
    workflowRun: needsServer,
    workflowRuns: needsServer,
    workflowRunsCreate: needsServer,

    // --- the socket ---------------------------------------------------------------------------
    // Terminated in this process and open whatever the network is doing (ADR 0042), which is the
    // whole reason the shell needs telling separately when the *app's* socket to the server has
    // died — the window's own never does.
    socket: "app"
};

/** What to say in a 503, so the three reasons stop arriving as one. */
export function whyUnavailable(name: RouteName | undefined): string {
    if (!name) {
        return "There is no server, and this is not something the app can answer.";
    }
    switch (offline[name]) {
        case "copy":
        case "model":
            return "There is no server, and this has not been copied to this machine yet.";
        case "outbox":
            return "There is no server. This was queued and will be sent when there is one.";
        case "app":
            return "There is no server, and the app could not answer this itself.";
        case "server":
            return "This needs the server.";
    }
}

/**
 * Whether the copy is meant to be able to answer this at all — for a caller deciding what to say.
 *
 * Both storage answers count. Whether a container read is served from a row or a mail's bytes from a
 * stored response is this app's business; what the shell needs from a 503 is whether waiting for the
 * copy to finish could ever change it, and for both of these it could.
 */
export function servedFromCopy(name: RouteName | undefined): boolean {
    return name !== undefined && (offline[name] === "copy" || offline[name] === "model");
}
