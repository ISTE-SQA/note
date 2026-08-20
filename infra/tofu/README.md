# Deploying Note

`infra/docker/Dockerfile` builds every deployable; this directory deploys them to Kubernetes with
OpenTofu, into a container registry that lives in the cluster. Nothing is published anywhere: the
images are built on the machine running `tofu apply` and pushed straight in.

## What gets deployed

| Workload             | Image           | Notes                                                 |
| -------------------- | --------------- | ----------------------------------------------------- |
| `note-server`        | `server`        | Fastify API and the WebSocket gateway                 |
| `note-client`        | `client`        | the shell, static files behind nginx                  |
| `note-plugin-origin` | `plugin-origin` | the eleven plugin bundles — **no Ingress**, see below |
| `note-svc-*`         | `plugin-<name>` | seven plugin backends, an image each                  |
| `note-render`        | `render`        | export renderer; carries a Chromium, optional         |
| `note-registry`      | `registry:2`    | the registry the four images above are pushed to      |
| `note-pg`            | CloudNativePG   | a `Cluster`, not a StatefulSet of ours                |
| `note-redis`         | `redis:8`       | WS fan-out bus and the BullMQ queues                  |
| `note-rustfs`        | `rustfs`        | S3-compatible object storage                          |

Eleven images, one per deployable. The seven plugin backends come from a single parameterised
Dockerfile stage (`--build-arg PLUGIN=<name>`), and each installs its dependencies with
`npm ci --omit=dev --workspace=@note/plugin-<name>`. That is what makes the spec's claim about a
plugin service — that it holds no database credential "because there is nothing here for one to
open" — true of the image and not only of its environment: the mail image has imapflow and nodemailer
in it, and has no fastify, no drizzle-orm, no AWS SDK, no Postgres driver and none of the platform's
compiled code.

It also has no vue, no reka-ui and no `@note/ui`. ADR 0038 made every package whose output is a
bundle declare no runtime dependencies, which took the mail service's install from 270 MB to 62 MB
and the excalidraw service's from 237 MB to 39 MB. That is a property of the repository rather than
of this deployment, and the images inherit it.

**The plugin origin deliberately has no Ingress.** Plugin assets reach the browser through the
platform's own proxy at `/api/plugins/:id/assets/*`, because `connect-src 'self'` (D4) is what stops
a plugin phoning home. A hostname the browser could fetch bundles from directly would put back the
cross-origin path the proxy exists to remove.

**The shell and the API share one origin** for the same reason, so the Ingress routes `/api` to the
server and everything else to the client.

## Prerequisites

- OpenTofu ≥ 1.8, Docker, and `kubectl` on the machine that applies.
- A cluster, and a kubeconfig for it.
- **The CloudNativePG operator**, installed once per cluster, not by this configuration:
  ```
  kubectl apply --server-side -f \
    https://raw.githubusercontent.com/cloudnative-pg/cloudnative-pg/release-1.27/releases/cnpg-1.27.0.yaml
  kubectl -n cnpg-system rollout status deploy/cnpg-controller-manager
  ```
- The container runtime must accept the registry. Over plain HTTP that is explicit configuration —
  on k3s, `/etc/rancher/k3s/registries.yaml` on **every node**, followed by a `k3s` restart:
  ```yaml
  mirrors:
    "localhost:30500":
      endpoint:
        - "http://localhost:30500"
  ```
  With TLS and a real hostname instead, none of this is needed.

## Deploying

```
cp terraform.tfvars.example terraform.tfvars   # and fill it in
tofu init
tofu apply
```

One apply builds the images, pushes them, and rolls everything out in dependency order. It takes
about ten minutes the first time and a few minutes after that, most of it the npm install and the
TypeScript build.

### The registry address

The defaults are `localhost:30500` for both push and pull, and the reason one string works at both
ends is that a NodePort is bound on the node itself: containerd resolving `localhost` reaches the
registry the same way the build host does. Two different addresses would mean two names for one
image, and the digest pinned at push time would not resolve at pull time.

Behind an Ingress with TLS instead, set `registry_push_address` and `registry_pull_address` to that
hostname and `registry_insecure = false`.

### What "apply" rebuilds

`scripts/source-revision.sh` hashes `HEAD` together with any uncommitted change, and that revision is
the image tag and the trigger on every build. So a dirty tree produces a different tag from the commit
it sits on, and a rebuilt tree is genuinely rebuilt and pushed rather than assumed current. Deployments
reference the pushed **digest**, so a rollout happens exactly when the content changed.

To deploy an already-pushed revision without building, set `build_images = false` and
`image_revision = "<tag>"`.

## The bootstrap, and why it is Jobs

Four things have to happen to an instance before it is usable, and they run as Jobs whose names carry
the revision — so each is a fresh Job per deployment rather than a completed one Kubernetes would
refuse to re-run:

1. **`note-migrate-*`** — Drizzle migrations, once, rather than racing replicas against each other.
2. **`note-plugins-sync-*`** — installs the eleven first-party plugins and re-points every installed
   one at the build just pushed. **This is not optional on a redeploy.** A plugin build content-hashes
   its entry, so a rebuild without a sync leaves the registry asking for `index-<oldhash>.js`; the
   platform 404s and every container of that type breaks while the sidebar keeps working.
3. **`note-service-tokens-*`** — issues one scoped service token per plugin backend and writes them
   into a Secret. This cannot be an OpenTofu resource: the platform mints the token and returns it
   exactly once, keeping only a hash and a sealed copy. The job re-issues nothing that already has a
   key, so re-applying is a no-op; **rotating means deleting the key and applying again.**
4. **`note-seed-admin-*`** — the first account, since an installation is invitation-only.

The Secret in step 3 is created by OpenTofu but filled in by the job, so it carries
`ignore_changes = [data]`. Without that, the next apply would remove seven keys it did not write and
take every plugin backend down.

## Things that would otherwise be found the hard way

- **`HOST` and `RENDER_HEALTH_HOST` both default to `127.0.0.1`.** Set to `0.0.0.0` here. Left alone,
  the process is up, the logs are clean, and every probe the kubelet makes is refused.
- **A plugin service imports from its own `src/`** — the mail preview, the calendar model,
  RocketChat's outbound formatting — so the image carries `src/` as well as `service/`. Without it the
  service dies on its first import, and only in the cluster.
- **A plugin manifest bakes its backend's URL in at build time.** `MAIL_SERVICE_URL` and friends are
  Docker build arguments, not runtime environment, and they are in-cluster Service names. Changing
  `namespace` therefore rebuilds the plugin images.
- **rustfs answers 403 to an unauthenticated request**, so an httpGet probe reads a healthy server as
  a failure. Both probes ask whether the port answers at all.
- **The Postgres collation is ICU**, matching `infra/docker-compose.yaml`. Full-text search behaviour
  follows the collation, so a database initialised with the libc provider would sort and match
  differently from every database the tests ran against.
- **`/api/internal/` is restricted to the pod network** at the Ingress as well as by the server's own
  allowlist, which is what the server's comment asks for.

## Keeping logs bounded

Three different things write logs here, and they fail in different ways.

**Container logs on the node.** The kubelet rotates these — 10Mi across 5 files per container by
default, so a pod is capped around 50Mi and nothing is unbounded out of the box. Pin it anyway
rather than inherit a default a node image is free to change:

```
# creating the cluster
k3d cluster create note --servers 1 \
  --k3s-arg '--kubelet-arg=container-log-max-size=10Mi@server:*' \
  --k3s-arg '--kubelet-arg=container-log-max-files=3@server:*'

# an existing k3s node: /etc/rancher/k3s/config.yaml, then restart k3s
kubelet-arg:
  - container-log-max-size=10Mi
  - container-log-max-files=3
```

**The pods' own disk.** Every container in this configuration declares an `ephemeral-storage`
request and limit. Container logs, the writable layer and any `emptyDir` all count against it, so a
workload that starts writing in a loop is evicted on its own instead of filling the node. Without a
limit the node reaches `disk-pressure` and evicts by QoS class — which chooses victims by what they
requested, not by what actually filled the disk, so the offender is often the one that survives.
The trade-off is real and worth knowing: a container that legitimately needs more scratch space than
its limit will be evicted, so raise the limit for that workload rather than removing it everywhere.

**How much the application says.** `log_level` (default `info`) reaches the server, the render
service and all seven plugin backends. At `info` the server writes two lines per HTTP request, and
on anything busy that — not the application's own events — is most of the volume. `warn` is the
right setting for a long-running deployment.

For completeness, the one place with no rotation whatsoever is `docker compose`: the `json-file`
driver grows a single file forever, and nothing warns you. Both compose files under `infra/` now set
`max-size` and `max-file` explicitly. That is not a hypothetical — mongo's log reached 387 MB and the
containers directory 540 MB on the development box before anyone looked.

## Backups

Not here yet — PLAN.md Milestone 11 item 3. CloudNativePG can do continuous backup to object storage
with a `Backup`/`ScheduledBackup`, which is the natural place to start, and rustfs needs its own
answer alongside it.

## Testing it locally

k3d gives a real cluster from Docker alone, with no root:

```
k3d cluster create note-test --servers 1 \
  --port "30500:30500@server:0" --port "8088:80@loadbalancer" \
  --k3s-arg '--kubelet-arg=container-log-max-size=10Mi@server:*' \
  --k3s-arg '--kubelet-arg=container-log-max-files=3@server:*' \
  --registry-config registries.yaml
```

where `registries.yaml` holds the mirror block above. Then install CNPG, point `ingress_host` at
`note.localhost`, and apply. The shell comes up on `http://note.localhost:8088`.
