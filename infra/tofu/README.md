# Deploying Note

`infra/docker/Dockerfile` builds every deployable; this directory deploys them to Kubernetes with
OpenTofu, into a container registry that lives in the cluster. Nothing is published anywhere: the
images are built on the machine running `tofu apply` and pushed straight in.

## What gets deployed

| Workload             | Image           | Notes                                            |
| -------------------- | --------------- | ------------------------------------------------ |
| `note-server`        | `server`        | Fastify API and the WebSocket gateway            |
| `note-client`        | `client`        | the shell, static files behind nginx             |
| `note-plugin-origin` | `plugin-origin` | every plugin bundle — **not published**, below   |
| `note-svc-*`         | `plugin-<name>` | eight plugin backends, an image each             |
| `note-render`        | `render`        | export renderer; carries a Chromium, optional    |
| `note-registry`      | `registry:2`    | the registry the four images above are pushed to |
| `note-pg`            | CloudNativePG   | a `Cluster`, not a StatefulSet of ours           |
| `note-redis`         | `redis:8`       | WS fan-out bus and the BullMQ queues             |
| `note-rustfs`        | `rustfs`        | S3-compatible object storage                     |

**Thirteen** plugins are installed; eight of them have a backend that runs as a Deployment of
its own. Four of those mirror or fetch from an external system (`mail`, `rocketchat`, `mediawiki`,
`literature`) and do nothing until somebody configures an account; four are text-projection services
(`table`, `excalidraw`, `calendar`, `hylimo`) and are what makes `GET /api/containers/:id/text`
answer for their types — turn one off and the agent and the search index see a container of that type
as its title and nothing more (ADR 0036). `chat`, `workflow`, `directory`, `document` and `file` are
frontend-only: they draw a type the platform itself owns, or one that needs no server.

The origin **serves** two more, and the sync job does not install them: `probe` and `disposable` are
end-to-end fixtures. `probe` exists to be hostile — it reaches for an external origin and ships
`* { color: red !important }`, so that `connect-src 'self'` and the shadow root are proved against
something that fights back — and its manifest has always said it must never be installed on a real
instance. Until 2026-09-05 it was in the same list as the other thirteen and every deployed instance
installed it. The guard is `NODE_ENV` in `sync-plugins.ts`, so this configuration cannot reintroduce
it by forgetting a flag; `--fixtures` is the way back in for a test instance that wants them.

### What they cost

Measured, deduplicated, with `docker system df -v` — the twelve are 2.97 GB on disk together, against
a 6.1 GB sum of their individual sizes. The sharing is the reason: the API server, the eight plugin
backends and the renderer are all the same 328 MB Node base, the shell and the plugin origin the same
82 MB nginx one, so the marginal cost of a plugin backend is about 77 MB, not 405.

|                            | on disk | in the registry |
| -------------------------- | ------- | --------------- |
| `render`                   | 1.49 GB | 512 MB          |
| the other eleven, together | 1.49 GB | ~700 MB         |

The renderer is half of it on its own, and that is after being moved off Playwright's image (below).
It is `enable_render_service = false` if an instance does not export, and that halves the deployment's
image footprint.

Twelve images, one per deployable. The eight plugin backends come from a single parameterised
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

**The plugin origin is deliberately not published.** Plugin assets reach the browser through the
platform's own proxy at `/api/plugins/:id/assets/*`, because `connect-src 'self'` (D4) is what stops
a plugin phoning home. A hostname the browser could fetch bundles from directly would put back the
cross-origin path the proxy exists to remove.

**The shell and the API share one origin** for the same reason, so the HTTPRoute sends `/api` to the
server and everything else to the client.

## Prerequisites

- OpenTofu ≥ 1.8, Docker, and `kubectl` on the machine that applies.
- A cluster, and a kubeconfig for it.
- **The Gateway API CRDs and an implementation**, installed once per cluster — see
  [Publishing it](#publishing-it) below, which is the section to read before the first apply.
- **The CloudNativePG operator**, installed once per cluster, not by this configuration:

  ```
  kubectl apply --server-side -f \
    https://raw.githubusercontent.com/cloudnative-pg/cloudnative-pg/release-1.30/releases/cnpg-1.30.0.yaml
  kubectl -n cnpg-system rollout status deploy/cnpg-controller-manager
  ```

- **cert-manager and the Barman Cloud plugin**, also once per cluster, because backups go through the
  plugin rather than the operator's in-tree Barman support (below, and ADR 0122). cert-manager is not
  optional decoration — the plugin's `Certificate` and `Issuer` are how the operator and the plugin
  authenticate to each other over CNPG-I:

  ```
  kubectl apply -f https://github.com/cert-manager/cert-manager/releases/download/v1.21.1/cert-manager.yaml
  kubectl -n cert-manager rollout status deploy/cert-manager-webhook

  kubectl apply -f https://github.com/cloudnative-pg/plugin-barman-cloud/releases/download/v0.14.0/manifest.yaml
  kubectl -n cnpg-system rollout status deploy/barman-cloud
  ```

  The plugin **must** live in the operator's namespace (`cnpg-system`) and needs CloudNativePG 1.26
  or newer. `v0.14.0` rather than the newest: the plugin is pre-1.0 and releases roughly monthly, and
  this is the component whose job is to still work on the worst day — the same reasoning as
  `.npmrc`'s cooldown, applied to a cluster component.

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

## Publishing it

The shell and the API are published with the **Gateway API** — a `Gateway` and three `HTTPRoute`s in
`gateway.tf` — rather than an Ingress. Ingress had no vocabulary for anything this deployment needs,
so every part of it was an annotation: a read timeout for the sync socket, a body size, a
Traefik-specific middleware reference with a namespace prefix and an `@kubernetescrd` suffix that
nothing validates. An annotation is a string on an object of a different shape, and a wrong one is
not an error but a rule that silently does not apply. Two of the three were wrong.

What is published:

| Path            | Goes to            | Why                                                        |
| --------------- | ------------------ | ---------------------------------------------------------- |
| `/api/internal` | nothing — refused  | the renderer calls the server in-cluster, not through here |
| `/api`          | `note-server:8080` | REST and the WebSocket upgrade, no request timeout         |
| `/`             | `note-client:80`   | the shell; every unknown path is a client route            |

Longest prefix wins, and that is specified rather than implementation-defined: the Gateway API ranks
matches and puts the longest path prefix first, so the order in the file decides nothing.

### What the cluster needs first

The CRDs are cluster-wide, like the CNPG operator. Recent k3s already ships them — check before
installing:

```
kubectl get crd gateways.gateway.networking.k8s.io ||
  kubectl apply -f https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.3.0/standard-install.yaml
```

CRDs are not an implementation. **k3s ships Traefik with its Gateway provider switched off**, so
`kubectl get gatewayclass` answers "No resources found" and a `Gateway` created against it is never
programmed. One `HelmChartConfig` fixes that, and a second setting in the same file is worth having
for a reason of its own:

```yaml
# kubectl apply -f - <<'EOF'
apiVersion: helm.cattle.io/v1
kind: HelmChartConfig
metadata:
  name: traefik
  namespace: kube-system
spec:
  valuesContent: |-
    providers:
      kubernetesGateway:
        enabled: true
    gateway:
      enabled: false # this configuration creates its own
    service:
      spec:
        # Without this, k3s's ServiceLB hands Traefik the node's own CNI address as the client's, so
        # every request in the world arrives from 10.42.0.1. The login rate limit is keyed per
        # address (`LOGIN_RATE_LIMIT`), which then makes it one bucket for everybody, and
        # no `TRUSTED_PROXIES` list can recover an address the proxy never saw.
        externalTrafficPolicy: Local

# EOF
```

Traefik takes about half a minute to redeploy; `kubectl get gatewayclass` showing `traefik` as
`ACCEPTED=True` is the signal.

### The listener ports, on k3s

**`gateway_http_port = 8000` and `gateway_https_port = 8443` on k3s and k3d.** Traefik matches a
Gateway listener to an entryPoint _by port_, and its chart runs the entryPoints on 8000 and 8443 with
the LoadBalancer publishing 80 and 443 in front. A listener on 80 is refused:

```
$ kubectl -n note get gateway note -o yaml
    message: 'Cannot find entryPoint for Gateway: no matching entryPoint for port 80 and protocol "HTTP"'
    reason: PortUnavailable
```

The apply succeeds and the host does not answer, so that is the first place to look. The defaults
here are 80 and 443, which is what every other implementation wants.

### Another implementation, or somebody else's gateway

`gateway_class_name` is the only knob for the first — nothing in `gateway.tf` is Traefik-specific any
more. For the second, set `create_gateway = false` and point `gateway_name` and `gateway_namespace`
at a Gateway that already exists; the routes attach by reference, and whether that is allowed is the
Gateway owner's decision (`allowedRoutes`), which is the whole point of the split. The HTTP→HTTPS
redirect is then theirs to make too, and this configuration does not add one.

### Why `/api/internal` is refused rather than allowlisted

It used to be a Traefik `Middleware` with `ipAllowList: { sourceRange: [pod_cidr] }`, on the argument
that only the cluster's own pods should reach the renderer's callbacks. **On k3s that allowed
everyone.** klipper-lb does not preserve the client address, so Traefik saw every external request as
coming from `10.42.0.1` — inside `10.42.0.0/16`, so the allowlist matched. Pointing the same rule at
an impossible range did return 403, which is how it was confirmed that the middleware was wired
correctly and answering the wrong question.

The render service reaches those routes on the in-cluster Service address (`API_ORIGIN` in
`workloads.tf`), never through the gateway, so the prefix has no external caller to preserve. The
route that matches it now names no backend at all, which the Gateway API answers with a 404 and
Traefik with a 503 — either way a refusal that no proxy can rewrite its way past, and one that needs
nothing from the implementation. `RENDER_SERVICE_ALLOWED_IPS` and the shared secret are unchanged and
are what guards a caller that really is inside the cluster.

## The bootstrap, and why it is Jobs

Five things have to happen to an instance before it is usable, and they run as Jobs whose names carry
the revision — so each is a fresh Job per deployment rather than a completed one Kubernetes would
refuse to re-run:

0. **`note-ensure-bucket-*`** — creates the object storage bucket. The server creates one only in
   development, on the reasoning that a production bucket carries lifecycle and access rules the
   application should not be inventing — which is right, and left nothing creating it here. An
   instance without one is _completely healthy_: every probe green, every workload Running, the shell
   and the API answering. It fails on the first byte anybody stores — an upload, an export's result,
   an avatar — as a 500 whose cause (`NoSuchBucket: The specified bucket does not exist`) appears only
   in the server's log.
1. **`note-migrate-*`** — Drizzle migrations, once, rather than racing replicas against each other.

   **From the first real deployment onward, a schema change is a new file.** This repository's
   practice has been to fold every change into `drizzle/0000_init.sql` and rewrite the ledger, which
   is right while the only database that has run the schema is the development one. It is wrong the
   moment this Job has succeeded somewhere you cannot drop: the migrator compares the journal's
   `when` against the last applied `created_at` and never compares the recorded hash, so an edited
   baseline under an unchanged `when` is a migration the database believes it has already run. The
   Job goes green, the schema does not move, and the first query naming the new column is the
   symptom. `0001_*.sql` with a later `when` is the only form that runs. See CLAUDE.md.

2. **`note-plugins-sync-*`** — installs the thirteen first-party plugins and re-points every
   installed one at the build just pushed. **This is not optional on a redeploy.** A plugin build content-hashes
   its entry, so a rebuild without a sync leaves the registry asking for `index-<oldhash>.js`; the
   platform 404s and every container of that type breaks while the sidebar keeps working.
3. **`note-service-tokens-*`** — issues one scoped service token per plugin backend and writes them
   into a Secret. This cannot be an OpenTofu resource: the platform mints the token and returns it
   exactly once, keeping only a hash and a sealed copy. The job re-issues nothing that already has a
   key, so re-applying is a no-op; **rotating means deleting the key and applying again.**
4. **`note-seed-admin-*`** — the first account, since an installation is invitation-only.

The Secret in step 3 is created by OpenTofu but filled in by the job, so it carries
`ignore_changes = [data]`. Without that, the next apply would remove the keys it did not write and
take every plugin backend down. Which backends need a key is passed to the job as `PLUGIN_BACKENDS`,
from the same map in `main.tf` that decides which Deployments exist — the job used to carry a list of
its own, and the two drifted the moment a backend was added.

## Things that would otherwise be found the hard way

- **Serve it over TLS or it does not work — not "is less private", does not work.** `crypto.randomUUID`
  exists only in a [secure context](https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts),
  and the shell calls it in a class-field initialiser (`packages/client/src/lib/connection.ts`) while
  constructing the sync connection, so on a plain-HTTP origin the bundle throws before the
  application mounts. Measured in the renderer's own Chromium against the deployed instance:

  |                             | `isSecureContext` | `crypto.randomUUID` | page errors                           |
  | --------------------------- | ----------------- | ------------------- | ------------------------------------- |
  | `http://note.localtest.me`  | `false`           | `undefined`         | `crypto.randomUUID is not a function` |
  | `https://note.localtest.me` | `true`            | `function`          | none, title `Note`                    |

  `http://localhost` is a secure context, which is why development never sees this and why the first
  symptom is an export that times out waiting for `[data-export-ready]` rather than anything that
  names the cause. `tls_secret_name` is therefore effectively required for any host that is not
  `localhost`, and a self-signed certificate is enough to get the shell running.

- **The renderer loads the shell through `public_origin`, so that name has to resolve _inside_ the
  cluster** and reach the gateway. It is a browser being driven, not an API client: `API_ORIGIN` is
  the in-cluster Service and is used for the callbacks, but the page itself is fetched from the
  public origin so that cookies and CSP match what a real browser gets. Split-horizon DNS that
  answers only outside the cluster gives `net::ERR_CONNECTION_REFUSED` on every export and nothing
  else at all. A self-signed certificate also fails here, and only here —
  `net::ERR_CERT_AUTHORITY_INVALID` — because Chromium checks the chain where `curl -k` does not.

- **Pushing over a tag that a node has already pulled changes nothing.** Kubernetes defaults
  `imagePullPolicy` to `IfNotPresent` for any tag that is not `latest`, so the node keeps serving the
  image it cached and the new one is never fetched — the deployment runs old code that looks new, and
  the only way to see it is to compare the registry's `Docker-Content-Digest` against
  `crictl images --digests` on the node. This configuration is immune, because it deploys the
  **digest** rather than the tag and a changed working tree produces a new revision anyway; a
  `kubectl set image` or a hand-pushed tag during debugging is not. Clear it with
  `crictl rmi <image>` on the node, or push a tag nothing has seen.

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
- **A `RUN rm` cannot shrink an image.** Deleting what an earlier `COPY` brought in writes a whiteout
  and leaves the bytes in the layer underneath — measured, the server did not lose a byte until the
  same `rm` moved up into the stage that builds the tree.
- **The build cache is bigger than every image put together**: 7.5 GB against 2.97 GB, and it is what
  a machine with no room actually runs out of. `docker builder prune` before blaming the images.
- **The Postgres collation is ICU**, matching `infra/docker-compose.yaml`. Full-text search behaviour
  follows the collation, so a database initialised with the libc provider would sort and match
  differently from every database the tests ran against.
- **`/api/internal/` is not published at all**, and the pod-network allowlist that used to guard it
  never worked on k3s. See [Publishing it](#publishing-it).
- **`TRUST_PROXY_HOPS` was the unsafe mode, not the safe one.** It replaced `trustProxy: true` on the
  argument that skipping a known number of hops reads the `X-Forwarded-For` entry the gateway itself
  appended. It does not: a hop count never validates the immediate peer, so anything that reaches the
  server pod without going through the gateway — which, on Kubernetes' flat pod network, is every
  other pod — could send its own `X-Forwarded-For` and have it skipped back through identically.
  fastify disabled the mode in 5.12.1 (GHSA-3m5p-2c4r-xxw2). The variable is `TRUSTED_PROXIES` now,
  a list of addresses or CIDR blocks, and this configuration sets it to `pod_cidr`; the server
  refuses to start if the old name is still present, because dropping it silently would key every
  limit on the gateway's own address and give the whole world one bucket.
- **A rotated credential does not reach a running pod, and one workload would not have been told.**
  A Secret read through `secretKeyRef` is copied into the environment at pod start, so updating it
  changes nothing already running and Kubernetes restarts nothing for you. Every pod template here was
  annotated with `note/revision` — the image revision — which is a sufficient trigger only while
  credentials never move, and generating the object-storage pair made them move. `note/secrets`, a
  checksum of the credential material, is now stamped on the three workloads that read `note-app`
  (server, render, rustfs), and `s3_credential_rotation` is the lever: change it and the pair is
  regenerated and those workloads restart in the same apply.

  It is hashed from the **configuration** rather than from `kubernetes_secret.app.data`, which is the
  obvious spelling and quietly does not work: a generated password is unknown until apply, and
  `kubernetes_stateful_set` answers an unknown `spec.template.metadata.annotations` with **no diff at
  all** — where the Deployments beside it show `-> (known after apply)` and update correctly. So the
  one workload that most needed restarting, rustfs, would have been the only one that did not, and
  the plan would not have mentioned it. Measured: the same annotation with a literal value diffs.

- **The in-tree `barmanObjectStore` was a dead end, and pinned the operator.** Backups were first
  built on `spec.backup.barmanObjectStore`, which CloudNativePG deprecated in 1.26 and removed in
  **1.28.0** — and 1.28 is not the future: 1.30 is current and 1.27's last patch was 1.27.4 in April 2026. So the deployment was standing on an API that no supported operator has, which meant it could
  not take an operator upgrade at all: the component whose entire job is to still work on the worst
  day was the one holding the cluster on an unsupported control plane. It is the Barman Cloud
  **plugin** now (ADR 0122), and the operator is 1.30.
- **The object store's credentials defaulted to the development pair.** `s3_access_key_id` and
  `s3_secret_access_key` were `noteaccess` and `notesecret` — `infra/docker-compose.yaml`'s values,
  published in this repository — and `terraform.tfvars.example` said "everything without a default is
  required" and did not list them, so nothing ever asked. They are generated now, like the render
  service token, and the old values fail the plan by name. `tofu output -json s3_credentials` reads
  them back.
- **The hostile fixture was installed on every instance.** `probe` reaches for an external origin and
  ships `* { color: red !important }` on purpose, and its manifest says it must never be installed on
  a real instance — but it was in `sync-plugins.ts`'s one list of first-party plugins, which the
  `note-plugins-sync-*` Job runs. Nothing looked wrong, because the CSP and the shadow root are
  exactly what it exists to fail against. It is behind `NODE_ENV` now, and this configuration's Jobs
  run as `production`.
- **`ENCRYPTION_KEY` was never a variable the server read.** `SecretBox` reads `SECRETS_KEY`; the
  config schema declared `ENCRYPTION_KEY` and no code consulted it, so an instance that set it was
  still deriving the sealing key from `AUTH_SECRET` and had no way to find out. The dead declaration
  is gone as of 2026-09-05. The variable here is `secrets_key`, it must be 32 bytes base64, and the
  old name fails the plan by name.

  **What that key covers, since the old description overstated it.** `SecretBox` seals the values the
  platform has to _produce_ again — a mailbox password handed to an IMAP server, its own copy of a
  service token — and nothing else. CRDT blobs, uploaded blob payloads and the search index are
  stored as they are. D3's "at rest" is therefore column-level here and **volume-level in the
  cluster**: encrypting the CloudNativePG and rustfs PVCs is the StorageClass's job and this
  configuration does not do it for you. `storage_class_name` is where that decision goes.

- **`LLM_PROVIDER` defaults to `mock`.** A deployment with `llm_base_url`, `llm_api_key` and
  `llm_model` all filled in still answered every chat from the canned model until this set
  `LLM_PROVIDER = litellm`, which `llm_provider` now does by default.
- **`MEDIAWIKI_ALLOWED_HOSTS` and `ROCKETCHAT_ALLOWED_HOSTS` are read by the plugin services**, not
  by the server, and they were set on the server. Empty means _any host_, so an operator who named
  their wiki got an instance that would still reach any wiki at all.
- **Nothing in front of the server limits a request body.** Traefik does not, so the old
  `max_upload_size` annotation decided nothing wherever it was pointed. `max_upload_bytes` sets the
  server's own `MAX_UPLOAD_BYTES`, which is the number that has always applied.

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
service and every plugin backend. At `info` the server writes two lines per HTTP request, and
on anything busy that — not the application's own events — is most of the volume. `warn` is the
right setting for a long-running deployment.

For completeness, the one place with no rotation whatsoever is `docker compose`: the `json-file`
driver grows a single file forever, and nothing warns you. Both compose files under `infra/` now set
`max-size` and `max-file` explicitly. That is not a hypothetical — mongo's log reached 387 MB and the
containers directory 540 MB on the development box before anyone looked.

## Backups

On by default (`enable_backups`), and `backup.tf` is the whole of it. ADR 0122 has the reasoning; this
is what an operator needs.

**Postgres is continuous, through the Barman Cloud plugin.** An `ObjectStore` resource says where the
archive lives and how long it is kept; the `Cluster` names that store in its `plugins` list with
`isWALArchiver: true`, which is what makes the plugin own `archive_command`. A base backup runs on
`backup_schedule` (02:30 daily) with WAL archived between them, so recovery is to any point in time
within `backup_retention` (30 days). **Retention is the `ObjectStore`'s**, not the Cluster's — that is
the one non-mechanical difference from the in-tree configuration, and leaving it behind on the Cluster
gives an archive with no retention while the configuration still appears to name one. It carries the CRDT
history too — `crdt_update.payload` and `crdt_snapshot.payload` are `bytea` columns, so there is no
separate CRDT backup and no way for rows and documents to be restored to different moments.

**Blobs are a periodic copy**, on `rustfs_backup_schedule` (03:30 daily), by an `rclone copy` CronJob.
`copy`, never `sync`: the blob store is content-addressed and append-only, so a mirror that propagated
deletions would propagate exactly the mistake a backup exists to survive.

**Where they go, and what that is worth.** `backup_endpoint_url` defaults to the instance's own
rustfs, in `note-backups`. That protects against everything that goes wrong inside the software — a
bad migration, a delete nobody meant — and against **nothing** that goes wrong under it: rustfs is a
StatefulSet on the same node with a PVC from the same StorageClass, and a disk takes the database and
its backups together. Point `backup_endpoint_url`, `backup_bucket` and the two `backup_*` credentials
at storage somewhere else for a deployment where that matters. Nothing else changes.

**`backup_schedule` has six fields.** CloudNativePG's `ScheduledBackup` uses robfig cron, whose
leading field is seconds; a five-field expression is accepted by the API and runs an hour away from
where it looks. `rustfs_backup_schedule` is an ordinary Kubernetes CronJob and takes five. A
validation on each refuses the other one's shape, because nothing else would.

### Checking that it works

```
kubectl -n note get scheduledbackup note-pg-nightly
kubectl -n note get backup                     # phase should reach `completed`
kubectl -n note get cluster note-pg -o jsonpath='{.status.conditions}' | tr ',' '\n' | grep -i archiv
kubectl -n note get cronjob note-rustfs-backup
```

`ContinuousArchiving` is the condition to watch, and it is the one that fails quietly: if the bucket
is missing or the credentials are wrong, every archive command fails, Postgres may not recycle a
segment it has not archived, and `pg_wal` grows on the data volume until the database stops. A missing
backup bucket is not "no backups", it is an outage on a timer — which is why the bucket is a Job the
Cluster depends on.

### Restoring

**Read ADR 0122 first, because the mental model is wrong by default.** A restore is not a rollback.
Every open tab and every desktop app is a Loro peer holding its own copy; on reconnect they send the
server everything it is missing and the CRDT merges it, so they _heal the server forward_. Content
edited by somebody whose tab is still open largely comes back on its own — and, the same property
seen from the other side, **a deletion between the backup and the restore does not stay deleted** if
any peer still holds the document, and the desktop outbox will replay mutations whose
`idempotency_record` the restore rewound.

So the first step is not a command:

0. **Take it down and tell people.** `kubectl -n note scale deploy/note-server --replicas=0` drops
   every sync socket. Restoring underneath live peers is what turns a known loss into an
   unpredictable merge.

1. **Restore Postgres by bootstrapping a new Cluster from the archive**, which is how CNPG does it —
   it never writes into an existing one. Same `barmanObjectStore` block, a new name, and either
   `recoveryTarget` for a point in time or nothing for the latest:

   ```yaml
   apiVersion: postgresql.cnpg.io/v1
   kind: Cluster
   metadata: { name: note-pg-restored, namespace: note }
   spec:
     instances: 1
     imageName: ghcr.io/cloudnative-pg/postgresql:17.6
     bootstrap:
       recovery:
         source: note-pg
         # Both of these, and neither is optional. `database` defaults to `app` and `owner`
         # defaults to `database`. Measured on 2026-09-05 by restoring without them: CNPG
         # brings up a cluster that reports `Cluster in healthy state`, creates an **empty**
         # `app` database beside the restored `note` one, and writes an `-app` secret whose
         # connection string works — 0 tables, against 33 in `note` right next to it. So it
         # does not point at nothing, which would at least fail; it points at a real, empty
         # database, and a migrate Job aimed at it would build the schema there and bring the
         # instance up blank with all the data present and unreferenced.
         database: note
         owner: note
         # recoveryTarget: { targetTime: "2026-09-05 14:00:00.00000+02" }
     externalClusters:
       - name: note-pg
         # The plugin form. Under the in-tree integration this was an inline `barmanObjectStore:`
         # block repeating the destination and the credentials; it now points at the ObjectStore
         # that already describes them, and `serverName` moves in beside it.
         plugin:
           name: barman-cloud.cloudnative-pg.io
           parameters:
             barmanObjectName: note-backups
             serverName: note-pg
   ```

   The same manifest with a throwaway name is also how the restore is **rehearsed**, which is the
   thing that actually has to be practised: CNPG reports a `Backup` as `completed` on the basis of its
   own upload, which says nothing about whether Postgres can start from it.

   **Done twice on 2026-09-05 against this configuration** — once on the in-tree implementation, and
   again after the migration to the plugin, which is what proved the migration rather than assuming
   it. Each run restored the archive written by `note-pg` into `note-pg-restored`, checked it, and
   deleted it. What they proved, in the order the checks matter: a row written _after_ the base
   backup came back (so WAL is replayed, not just the tarball unpacked — and on the second run that
   row was written after the switch, so the WAL in question was archived by the plugin);
   `container` had the same six rows as the live database; `datcollversion` was identical at
   `153.14` and `pg_trgm 1.6` was present; and connecting **as the application**, with the generated
   `-app` secret, reached `note` as `note` and answered a real trigram query. Repeat it after
   anything that touches `backup.tf`, the plugin, the operator, the operand image or the object
   store.

   **Check the collation version before trusting a restored database.** A recovery bootstrap does not
   run `initdb` — the collation comes out of the base backup, and this database records the ICU
   version it was built against (`select datcollversion from pg_database where datname='note'` answers
   `153.14` today). Restore it under an operand image carrying a different ICU and PostgreSQL says so
   once, as a `WARNING` at connection time, and then carries on serving **text indexes built to the
   old collation's ordering**. For this schema that is not cosmetic: `search_document`'s GIN indexes
   and the `pg_trgm` indexes ADR 0067's typo tolerance rests on are exactly the objects affected, and
   the symptom is a search that quietly misses rows rather than an error. After any restore:

   ```
   psql -c "select datcollversion from pg_database where datname='note'"
   psql -c "\dx"                                    # pg_trgm must be there; ADR 0067 needs it
   psql -c "REINDEX DATABASE note"                   # if the version moved
   psql -c "ALTER DATABASE note REFRESH COLLATION VERSION"
   ```

   Pinning `postgres_image` to an exact patch, which this configuration already does, is what keeps
   that from happening by surprise — and is a reason not to bump it casually.

2. **Then the blobs**, in that order. A `blob` row without its bytes is a download that fails; bytes
   without a row are invisible and cost only storage, so the gap is spent on the harmless side.
   Reverse the two remotes in the CronJob's command to copy back.

3. **Point the instance at the restored database and bring it up.** `note-pg-restored` produces its
   own `-app` secret; either repoint `local.database_url` at it or promote it by renaming, then scale
   `note-server` back up.

The one number worth knowing before the day: the development instance's database is about 10 MB with
92,593 containers in it, so a base backup is seconds and the archive is small. What takes the time is
deciding, not copying.

## Testing it locally

k3d gives a real cluster from Docker alone, with no root:

```
k3d cluster create note-test --servers 1 \
  --port "30500:30500@server:0" --port "8088:80@loadbalancer" \
  --k3s-arg '--kubelet-arg=container-log-max-size=10Mi@server:*' \
  --k3s-arg '--kubelet-arg=container-log-max-files=3@server:*' \
  --registry-config registries.yaml
```

where `registries.yaml` holds the mirror block above. Then apply the `HelmChartConfig` from
[Publishing it](#publishing-it), install CNPG, and apply with:

```hcl
public_host        = "note.localhost"
gateway_http_port  = 8000   # k3s's Traefik entryPoint; a listener on 80 is never programmed
```

The shell comes up on `http://note.localhost:8088`. `kubectl -n note get gateway note` should show an
address and `PROGRAMMED=True` before anything else is worth debugging.

**Give even a scratch cluster a certificate** — a self-signed one is enough — or the shell will not
boot at all. The reason is below, and it is not specific to k3d.

### What a first apply on a 48 GB disk runs out of

Not memory. The images are 2.97 GB, but an apply holds **three copies of them**: the build cache on
the host (7.5 GB, and the largest single item), the images themselves, the compressed blobs in the
registry's PVC, and then containerd's own copy inside the node. On a box with 15 GB free the kubelet
crosses `nodefs.available<10%`, taints the node `DiskPressure`, and evicts — the registry among them,
which is the one pod that must not go, since the images being pulled live in it. What that looks like
is a plan that applied cleanly and a `Pending` pod with `untolerated taint`.

`docker builder prune -af` between the build and the rollout is the whole fix, and the local images
can go too once they are pushed (`build_images = false` then deploys the pushed revision without
them). The node clears the taint about five minutes after the space comes back, not immediately —
that delay is the kubelet's eviction transition period, not something still being wrong.

**A working tree that changes under you rebuilds everything.** `local.revision` hashes uncommitted
changes, so if anything else is editing the repository — another session, a watch task — each apply
computes a new tag and rebuilds and re-pushes all twelve images. Pin it with `build_images = false`
and `image_revision` when applying against a tree you are not the only writer of.
