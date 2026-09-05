# 0122 — A restore is a merge, not a rollback

**Status:** accepted, 2026-09-05
**Context:** PLAN.md Milestone 11 item 3 — the last thing in **A** that was not waiting on somebody
else's credentials or hardware, and the only item on that list whose absence is invisible until the
day it matters. Everything else there degrades a feature; this one loses the instance.

## What has to be backed up, and what turns out not to

Two stores hold an instance, and the split is not where it looks.

**Postgres holds the CRDT history.** `crdt_update.payload` and `crdt_snapshot.payload` are `bytea`
columns (`db/schema.ts`), so every document's oplog and every snapshot is inside an ordinary database
dump. There is no third thing to back up, no ordering to arrange between two systems, and no way for
rows and documents to be restored to different moments — which is the failure that "CRDT snapshot
integrity", as M11.3 names it, sounds like it is going to be about. It is not, and the reason is a
storage decision made long before this.

**rustfs holds blob payloads** — uploads, export results, avatars — keyed by the SHA-256 of their
bytes and never rewritten. A content-addressed append-only store needs no snapshot: a key that exists
has the content it has always had, so a copy taken during traffic is missing recent objects rather
than holding a torn one. `blob` rows in Postgres reference those keys, so the two can be restored
independently and the worst disagreement is a row whose bytes have not arrived yet.

So: Postgres gets continuous backup (base backups plus archived WAL, recoverable to a point in time),
rustfs gets a periodic non-deleting copy. `infra/tofu/backup.tf`.

## The part with a decision in it: what a restored instance is to the peers still holding it

The obvious mental model of a restore is a rollback — the world goes back to Tuesday. That model is
wrong here, and being wrong about it in the other direction is what would cost data.

Every open browser tab and every desktop app is a **Loro peer** with its own copy of the documents it
has open (ADR 0042 makes the desktop's copy durable across restarts). A restore does not reach them.
When they reconnect, the sync protocol asks what each side is missing, and the peers send the server
everything it does not have — which, after a restore, is everything written since the backup. The
CRDT merges it. **The peers heal the server forward.**

That is the good half, and it means the practical loss from a restore is far smaller than the window
suggests: content edited by somebody whose tab is still open comes back on its own.

The bad half is the same property seen from the other side. A restore is not authoritative over
anything a peer still holds, so:

- **A deletion between the backup and the restore does not stay deleted** if any peer still has the
  document. It is re-announced and merged back in. Restoring to undo a delete therefore works only if
  every peer that saw the delete is gone.
- **A container created after the backup exists on its peer and not in SQL.** The document arrives
  and there is no `container` row to hang it on. The platform already refuses to write a placement
  naming a container from another region (the 2026-09-02 tree-reconciler fix), so this fails closed —
  the document is orphaned rather than half-attached — but it is not repaired either.
- **The desktop outbox will replay.** Queued mutations carry an `Idempotency-Key` and
  `idempotency_record` is in the same database, so a restore that predates the record makes a replay
  look new and it is applied a second time. Exactly-once (ADR 0043) holds against a crash; it does not
  hold across a restore, because the ledger it is written in is the thing being rewound.

None of these is repaired automatically and none should be: the alternative is the platform deciding
which of two histories is real, and §1's "no conflict-resolution UI, ever" is the same rule one level
down. What follows is a procedure, not a feature.

## Decision

1. **Back up Postgres continuously and rustfs periodically, to a destination the deployment names.**
   The default is a second bucket in the instance's own rustfs, which protects against everything
   that goes wrong inside the software and nothing that goes wrong under it — same node, same
   StorageClass. That is stated in three places rather than implied, because a backup in the same
   failure domain is the kind of thing that reads as done.

2. **Never `--delete` when copying blobs.** The blob store is append-only and refcounted, so a mirror
   that propagates deletions is a mirror that propagates exactly the mistake a backup exists to
   survive. Orphaned objects are bounded by what was uploaded, and cost storage rather than
   correctness. `rclone copy`, not `rclone sync`.

3. **A restore is an offline operation.** Take the instance down first — scale `note-server` to zero,
   which drops every sync socket — _then_ restore, _then_ bring it up. Restoring underneath live peers
   is what turns the three items above from a known loss into an unpredictable merge, because peers
   reconnect against a half-restored database.

4. **The order is Postgres first, then blobs.** A `blob` row without its bytes is a download that
   fails; bytes without a row are invisible and cost storage. The first is a broken feature and the
   second is nothing, so the ordering is chosen to spend the gap on the harmless side.

5. **Recovery is expressed in the deployment, not by hand.** CloudNativePG restores by bootstrapping a
   **new** Cluster from the archive (`bootstrap.recovery`) rather than by writing into the existing
   one, which is also the shape that makes a restore rehearsable: the same manifest with a different
   name gives a second database from the same backup, on the same cluster, to look at before
   committing to anything.

## Consequences

- An instance restored from a backup taken at T is, for every peer still connected, "at T, and then
  whatever they tell it". Announcing an outage window and getting people to close their tabs is a
  real part of the procedure, not politeness — it is what makes the result predictable.
- **The one thing that must be rehearsed is the restore, not the backup.** A backup that has never
  been restored is a file of unknown quality; CNPG reports a `Backup` as `completed` on the basis of
  its own upload, which says nothing about whether Postgres can start from it. The README has the
  rehearsal as a numbered procedure against a throwaway Cluster.
- `barmanObjectStore` is deprecated in favour of the barman-cloud plugin, and the operator names the
  version it goes in an admission warning on every apply: **"will be completely removed in
  CloudNativePG 1.28.0"**. It is what 1.27 supports without a second cluster-wide component and its
  cert-manager dependency. Upgrading the operator to 1.28 is therefore a blocking change here, not a
  routine bump: this becomes an `ObjectStore` resource plus a `plugins:` entry on the Cluster, while
  the bucket, the credentials and the schedule survive unchanged.
- Nothing here backs up Redis, on purpose. It holds the BullMQ queues and the WebSocket fan-out bus:
  a lost job is a re-runnable job, and the durable record of everything a job is about is in
  Postgres. An export that vanishes is asked for again.
- **All of this ran**, on 2026-09-05, against the deployed `note-prod` cluster.

  **The blob copy ran** against the deployed `note-prod` cluster on 2026-09-05: the bucket was
  created, `rclone copy` moved the store into `note-backups/blobs`, and source and destination
  counted equal. It found two faults on the way, both of which only running finds. The obvious
  spelling of an rclone remote is a **connection string**, `:s3,endpoint=http://host:9000,…:bucket`
  — and it is parsed by splitting on `:`, so the one in `http://` ends the string and rclone reports
  `Custom endpoint 'http' was not a valid URI`. Worse, its error message then echoes the string it
  could not parse, `secret_access_key=` included, into the pod log. Both go away with
  `RCLONE_CONFIG_<NAME>_<KEY>` environment variables, which is why the job is written that way.

  **The Postgres half was rehearsed on 2026-09-05**, against the `note-prod` cluster, once the
  instance's owner said to go ahead. `ContinuousArchiving` went true, the `immediate` base backup
  completed, and the archive held real bytes — 4.2 MiB, a `data.tar.gz` and four WAL segments. A row
  written _after_ that base backup was then archived on a forced segment switch, `note-pg-restored`
  was bootstrapped from the archive, and the row came back: WAL is replayed, not merely unpacked.
  `container` matched at six rows, `datcollversion` was identical at `153.14`, `pg_trgm 1.6` was
  present, and the generated `-app` secret connected as `note` to `note` and answered a trigram
  query.

  **And the rehearsal earned its keep on the way**, which is the argument for doing it at all. The
  recovery manifest in the README omitted `database` and `owner`, whose defaults are `app`. Restoring
  without them — measured, by putting the fault back — gives a cluster reporting `Cluster in healthy
state`, an **empty** `app` database created beside the restored `note` one, and an `-app` secret
  whose connection string _works_: 0 tables against 33 in `note` beside it. It does not point at
  nothing, which would fail loudly. It points at a real empty database, and a migrate Job aimed there
  would build the schema in it and bring the instance up blank with every row present and
  unreferenced.

## Amendment, 2026-09-05: the plugin, and why the in-tree field was not a tolerable place to stand

The consequence above said `barmanObjectStore` was "what 1.27 supports without a second cluster-wide
component", and treated migrating to the Barman Cloud plugin as a later problem gated on an operator
upgrade. That had the dependency backwards, and the version arithmetic was worse than it looked.

**1.28 is not the future.** The operator's own admission warning says the in-tree integration "will be
completely removed in CloudNativePG 1.28.0", which reads like a deadline and is a fact about the past:
1.30.0 is current, and 1.27's last patch was 1.27.4 in April 2026 — five months before this was
written, with no 1.27.5 since. So the deployment was pinned to an operator line that is out of
support, receiving no fixes, and **the thing pinning it was the backup configuration**. The one
component whose entire purpose is to still work on the worst day was holding the cluster on a control
plane that no longer gets security patches. Deferring that until after a production deploy would have
meant doing the migration under a database with real data in it, to escape a problem that was already
present.

So: **the plugin now**, and the operator with it.

- An `ObjectStore` resource (`barmancloud.cnpg.io/v1`) holds what `spec.backup.barmanObjectStore` held.
  **Retention moves onto it** — that is the only non-mechanical part of the translation, and leaving
  it on the Cluster gives an archive with no retention while the configuration appears to name one.
- The `Cluster` names that store in `plugins`, with `isWALArchiver: true`, which is what makes this
  plugin own `archive_command`. Exactly one plugin may claim it.
- `ScheduledBackup` needs `method: plugin` and `pluginConfiguration`. Without them it silently keeps
  defaulting to the in-tree method, which the Cluster no longer has — the Backup fails rather than
  falling back, and it fails on an object nobody watches.
- `externalClusters` — the recovery path — takes a `plugin:` block naming the same `ObjectStore`
  instead of repeating the destination inline, with `serverName` moving in beside it.
- Two cluster-wide prerequisites join the CNPG operator in the README: **cert-manager**, which is how
  the operator and the plugin authenticate to each other over CNPG-I, and the plugin itself, which
  must be installed in the operator's own namespace.

**The archive is continuous across the switch, which was the thing to prove.** Measured: segments
`…2E` through `…33` were written by the in-tree implementation and `…34` by the plugin, into one
unbroken sequence under the same `note-pg/wals/` prefix, with the same base backup still sitting
beside them. Then the whole rehearsal again from the far side — a row written after the migration,
archived by the plugin, restored out of `note-pg-restored` and read back — followed by the operator
upgrade to **1.30.0**, after which `ContinuousArchiving` stayed true, a forced segment archived
cleanly, and the application still answered.

The plugin is pinned at `v0.14.0` rather than the newest. It is pre-1.0 and releases about monthly;
`v0.15.0` was two days old when this was written. That is the reasoning behind `.npmrc`'s cooldown
applied to a cluster component, and it matters more here than in the dependency tree, because this is
the piece that is read exactly once, on the day everything else has already gone wrong.
