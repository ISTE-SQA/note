# Runbook — turning on blob compression (ADR 0181)

**Written for:** whoever runs this, person or agent, against a deployed instance. Every command is
given in full. Nothing in it is reversible-by-accident, and the last section is how to go back.

## What this is, in one paragraph

ADR 0181 stores a file compressed when that is at least 1% smaller. An instance does not do it on its
own until it is told to (`BLOB_COMPACTION_ENABLED`, default `false`), because **a server built before
that ADR reads `storage_key` and has never heard of the `encoding` column** — handed a compacted row
it answers a zstd frame as though it were the PDF, which is a corrupt download with a 200 on it. A
rolling deploy runs both versions at once, so the unsafe window is the one release that introduces
the column. This runbook closes that window by making the compaction happen at a moment when only one
version is running.

It is a runbook and not a migration on purpose: the work is reading and rewriting every object in a
bucket that may hold tens of gigabytes. A schema migration cannot touch object storage, and a
deployment that waited for one would be down for as long as the bucket is large.

## Before you start

- [ ] The release you are deploying contains ADR 0181 (`packages/server/dist/cli/compact-blobs.js`
      exists in the image — the check below proves it).
- [ ] You know the namespace. It is `note` unless `var.namespace` was changed.
- [ ] `kubectl` is pointed at the right cluster: `kubectl config current-context`.
- [ ] There is a database backup you would be willing to restore. This does not write to Postgres in
      any way that loses data, but you are about to rewrite every object in the bucket and that is
      the moment to know where the backup is (`infra/tofu/backup.tf`).

## Path A — with the platform taken down

This is the belt-and-braces order. Nothing serves a single request between the first compacted object
and the last, so there is no window in which any version could serve one it cannot read.

**1. Deploy the new image, with compaction still off.**

```
git tag -a v1.2.3 -m "blob compression" && git push --tags   # the pipeline builds the images
cd infra/tofu && tofu apply -var image_tag=v1.2.3
kubectl -n note rollout status deploy/note-server --timeout=10m
```

This release reads `encoding` everywhere and writes nothing compressed, so it is safe to roll out the
ordinary way. The migration (`0004_blob_compression.sql`) runs as the `note-migrate-*` Job before the
server rolls, adding four nullable columns and two partial indexes to `blob`.

**2. Check the image really has the CLI**, before taking anything down for it:

```
kubectl -n note exec deploy/note-server -- ls packages/server/dist/cli/compact-blobs.js
```

**3. See what the run would do.** Read-only; it changes nothing and needs no downtime:

```
kubectl -n note exec deploy/note-server -- node packages/server/dist/cli/compact-blobs.js
```

It prints a line per content type — how many blobs, how many bytes, and whether each type will be
read or skipped on its media type without being read. Note the "would be read and tried" total; that
is the work you are about to queue.

**4. Take the platform down.**

```
kubectl -n note scale deploy/note-server --replicas=0
kubectl -n note rollout status deploy/note-server --timeout=5m
kubectl -n note get pods -l app.kubernetes.io/name=server      # expect: no resources found
```

Nothing is serving from this point until step 7. Postgres, Redis and rustfs stay up — the compaction
needs all three.

**5. Run the compaction as a Job.**

The Job is built from the Deployment's own pod template, so it inherits every environment variable,
secret reference, volume and security context without any of them being retyped:

```
kubectl -n note get deploy note-server -o json | jq '{
  apiVersion: "batch/v1", kind: "Job",
  metadata: { name: "note-compact-blobs" },
  spec: { backoffLimit: 0, template: { spec: (.spec.template.spec
    | .restartPolicy = "Never"
    | .containers |= map(select(.name == "server")
        | .command = ["node", "packages/server/dist/cli/compact-blobs.js", "--yes"]
        | del(.args, .livenessProbe, .readinessProbe, .startupProbe, .ports))) } }
}' | kubectl -n note create -f -

kubectl -n note logs -f job/note-compact-blobs
```

Note the container name in `select(.name == "server")`; if the deployment's container is named
something else, `kubectl -n note get deploy note-server -o jsonpath='{.spec.template.spec.containers[*].name}'`
will say so.

It prints a running count and finishes with the total saved. **It is safe to interrupt and re-run** —
every blob carries `compacted_at` once it has been considered, so a second run picks up exactly where
the first stopped and reconsiders nothing.

Wait for it:

```
kubectl -n note wait --for=condition=complete job/note-compact-blobs --timeout=6h
```

Size the timeout to the bucket. The pass reads and compresses every object it does not skip, at
roughly 165 MiB/s of one core plus the round trip to the store.

**6. Turn the flag on**, so that files uploaded from now on are compressed as they arrive rather than
waiting for the background sweep:

```
cd infra/tofu && tofu apply -var image_tag=v1.2.3 -var blob_compaction_enabled=true
```

`var.blob_compaction_enabled` is a `bool` in `infra/tofu/variables.tf` and becomes
`BLOB_COMPACTION_ENABLED` in `env.tf`, so this is the whole of it — put it in `terraform.tfvars` so
the next apply does not quietly turn it off again.

**7. Bring it back up.** Step 6 rolls the Deployment, which restores the replica count on its own. If
you scaled by hand rather than applying:

```
kubectl -n note scale deploy/note-server --replicas=1     # or var.server_replicas
kubectl -n note rollout status deploy/note-server --timeout=10m
```

**8. Check it from outside**, not that the commands exited:

```
curl -sS -o /dev/null -w '%{http_code} %{size_download}\n' \
  -H "Authorization: Bearer $TOKEN" \
  "$PUBLIC_ORIGIN/api/blobs/$BLOB_ID/content?containerId=$CONTAINER_ID"
```

Pick a blob that was actually compacted — one whose `encoding` is `zstd` — and check that
`size_download` equals its `size` column, not its `stored_size`. That is the whole property this
depends on: the file comes back as the file.

**9. Tidy up:**

```
kubectl -n note delete job note-compact-blobs
```

The objects compaction replaced are left in the bucket deliberately and are deleted by the orphan
collector once `BLOB_GC_GRACE_SECONDS` has passed — a day by default. **Storage goes up before it
goes down**, by roughly the size of everything compacted, and comes back the following day. Do not
read that as the compaction having made things worse.

## Path B — without taking anything down

Safe for the same reason, and shorter: after `kubectl rollout status` reports the rollout complete,
**no pod of the previous version exists**, so there is nothing that could be handed an object it
cannot read. Use this when the rollout is healthy and you trust `rollout status`, which is a definite
answer and not an estimate.

Steps 1, 2 and 3 as above, then instead of 4–7:

```
kubectl -n note get pods -l app.kubernetes.io/name=server \
  -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.spec.containers[0].image}{"\n"}{end}'
```

Every line must show the image you just deployed. If any shows the old one, stop and use Path A.
Then:

```
kubectl -n note exec deploy/note-server -- node packages/server/dist/cli/compact-blobs.js --yes
```

and steps 6, 8 and 9.

The cost of Path B is that the compaction competes with live traffic for the server's CPU and for the
object store's bandwidth. On a large bucket prefer Path A, or simply set the flag and let the
background sweep work through it at 200 blobs every five minutes, which is what it is for.

## On a development instance

No Kubernetes, and both halves in one line:

```
npm run compact:blobs              # what it would do
npm run compact:blobs -- --yes     # do it
```

Stop the dev stack first if anything else is pointed at the same database and bucket — a second
checkout, another session's `npm run dev` — for exactly the reason Path A takes the platform down.

## Going back

If the instance has to return to a release that predates ADR 0181, the objects have to be plain
first. Take it down (Path A steps 4–5, with `--undo --yes` in place of `--yes`):

```
kubectl -n note scale deploy/note-server --replicas=0
# ... the same Job, with: .command = ["node","packages/server/dist/cli/compact-blobs.js","--undo","--yes"]
```

Afterwards every object is exactly the bytes that were uploaded, under the key those bytes hash to,
which is what the older code expects to find. It is usually only a repoint: the object compaction
replaced is still in the bucket until the collector's grace period is up, so an undo within a day of
the compaction rewrites nothing at all. After that the file is decompressed and written back.

To satisfy yourself that it worked, hash every object against the digest its row records — that is
the strongest statement available, and it is the check that was run over the development instance's
375 objects after a full compact-and-undo cycle, which came back `0 do not`.

**An undo stays undone.** `compacted_at` is left set on the way back, deliberately: the point of a
rollback is that the next sweep does not immediately undo it. If the instance later wants compaction
again, that stamp is what stands in the way, and

```
kubectl -n note exec deploy/note-server -- \
  node packages/server/dist/cli/compact-blobs.js --reconsider --yes
```

clears it, so the next run reads every blob and decides afresh. It is also what to reach for after the
denylist in `@note/compression` changes: a type that used to be skipped is only reconsidered if
something forgets that it was.

## What can go wrong

**The Job fails part way.** Nothing is lost: a blob is either compacted with its row repointed, or it
is not. Re-run it; `compacted_at` means it will not reconsider what it has already done.

**A blob's object is missing from the bucket.** The pass logs it and stamps the row so it does not
meet it again, and the row is left exactly as it was. That is a pre-existing problem this surfaced,
not one it caused.

**The storage page shows the same numbers afterwards.** Correct, and intended. `size` is the length of
the _file_ — it is what the quota charges and what a download declares — and compaction does not
change it. What got smaller is the bucket, which is `stored_size`.

**Nothing was compressed.** Read the dry run's table again. A bucket of photographs, video and Office
documents is already compressed and there is nothing here to win; the single-digit result is the
honest one, and the ADR says so.

---

**Not yet executed against a cluster.** This procedure is written from `infra/tofu` and from the CLI's
own behaviour, and the CLI half of it — the dry run, the full pass, the undo, and the digest check
afterwards — was run end to end against the development instance's 377 blobs. The `kubectl` steps have
not been run: the only cluster on this machine is off-limits to sessions. Treat the Job manifest in
step 5 as the part to read carefully the first time.
