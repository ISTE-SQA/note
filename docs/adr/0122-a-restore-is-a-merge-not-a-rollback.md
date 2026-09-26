# 0122 — A restore is a merge, not a rollback

- **Status:** accepted
- **Date:** 2026-09-05
- **Related:** [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md), [0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md), [0129](0129-the-images-come-from-the-projects-registry.md), [0123](0123-the-trash-is-a-week-long-and-then-the-row-is-gone.md), [0045](0045-a-copy-you-can-live-on-can-seed-a-new-server.md)

## Context

An instance with no tested backup loses everything on the one day it matters. Two stores hold an instance,
and the split is not where it looks.

**Postgres holds the CRDT history.** `crdt_update.payload` and `crdt_snapshot.payload` are `bytea`, so every
document's oplog and snapshot is inside an ordinary database dump. There is no third thing to back up and no
way for rows and documents to be restored to different moments.

**rustfs holds blob payloads**, and objects are never rewritten in place — a new form is written under a new
key ([0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md)). A copy taken during traffic is missing recent objects rather than holding a torn one;
the worst disagreement after a restore is a `blob` row whose bytes have not arrived.

The obvious model of a restore is a rollback: the world goes back to Tuesday. Here it is wrong. Every open
tab and desktop app is a **Loro peer** with its own copy of the documents it holds ([0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md)). A
restore does not reach them; on reconnect they send the server everything it lacks, and the CRDT merges it.
**The peers heal the server forward.** The same property means a restore is not authoritative over anything
a peer still holds:

- **A deletion after the backup does not stay deleted** if any peer still has the document.
- **A container created after the backup exists on its peer and not in SQL.** Its document has no
  `container` row; placement refuses it, so it fails closed (orphaned, not half-attached) and is not repaired.
- **The desktop outbox will replay.** `idempotency_record` is in the rewound database, so a replayed mutation
  looks new and is applied twice. Exactly-once holds against a crash, not across a restore.

None of these is repaired automatically, and none should be: the alternative is the platform deciding which
of two histories is real — the "no conflict-resolution UI, ever" rule one level down.

## Decision

1. **Postgres is backed up continuously** (base backups plus archived WAL, point-in-time recoverable) through
   the **CloudNativePG Barman Cloud plugin**, and **rustfs periodically**, to a destination the deployment
   names (`infra/tofu/backup.tf`). The default destination is a second bucket in the instance's own rustfs,
   which protects against software faults and nothing under them — same node, same StorageClass. That is
   stated, not implied.
2. **Never `--delete` when copying blobs**: `rclone copy`, not `rclone sync`. A mirror that propagates
   deletions propagates exactly the mistake a backup exists to survive. Orphans cost storage, not correctness.
   rclone remotes are defined with `RCLONE_CONFIG_<NAME>_<KEY>` variables: a connection string splits on the
   `:` in `http://` and the resulting error echoes `secret_access_key` into the pod log.
3. **A restore is offline.** Scale `note-server` to zero (dropping every sync socket), restore, then bring it
   up. Restoring under live peers turns the known losses above into an unpredictable merge.
4. **Postgres first, then blobs.** A row without bytes is a failed download; bytes without a row are
   invisible. Spend the gap on the harmless side.
5. **Recovery is a new Cluster**, bootstrapped from the archive (`bootstrap.recovery`), which is also what
   makes it rehearsable beside the live one. **Set `database` and `owner`** in the recovery manifest: their
   default is `app`, which yields a healthy cluster with an **empty** `app` database and an `-app` secret that
   connects to it — a migrate Job would build the schema there and bring the instance up blank.
6. **The plugin configuration** (`backup.tf`, `infra/tofu/README.md`):
   - an `ObjectStore` (`barmancloud.cnpg.io/v1`) holds the destination, **and the retention policy** — left
     on the Cluster, retention silently applies to nothing;
   - the Cluster names it in `plugins` with `isWALArchiver: true` (exactly one plugin owns `archive_command`);
   - `ScheduledBackup` needs `method: plugin` and `pluginConfiguration`, or it defaults to the in-tree method
     the Cluster no longer has and fails on an object nobody watches;
   - `externalClusters` for recovery names the same `ObjectStore` in a `plugin:` block;
   - cert-manager and the plugin (in the operator's namespace) are cluster-wide prerequisites. Operator
     **1.30**; plugin pinned at **`v0.14.0`**, deliberately not the newest (pre-1.0, monthly releases — the
     `.npmrc` cooldown reasoning applied to the component read once, on the worst day).
7. **Redis is not backed up.** It holds BullMQ queues and the socket fan-out bus; a lost job is re-runnable
   and its durable record is in Postgres.

## Consequences

- A restored instance is, for every connected peer, "at T, and then whatever they tell it". Announcing an
  outage window and getting people to close tabs is part of the procedure.
- **The restore is what must be rehearsed, not the backup.** CNPG reports a `Backup` `completed` on its own
  upload, which says nothing about whether Postgres can start from it. The README has the rehearsal as a
  numbered procedure against a throwaway Cluster. It was run against `note-prod` on 2026-09-05, before and
  after the switch to the plugin: a row written after the base backup came back via WAL replay, and the
  archive was continuous across the switch under one `wals/` prefix.

## History

- 2026-09-05 — Continuous Postgres archive, non-deleting blob copy, offline restore into a new Cluster; in-tree `barmanObjectStore` (was ADR 0122).
- 2026-09-05 — Moved to the Barman Cloud plugin and operator 1.30: the in-tree integration is removed in 1.28 and pinned the cluster to an unsupported operator line (amendment in ADR 0122).
