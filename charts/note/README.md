# Note Helm chart

Deploys [Note](https://github.com/iste-sqa/note) to Kubernetes: the API server, the shell, the plugin
origin, the export renderer and eight plugin backends, with PostgreSQL (CloudNativePG), Redis and
RustFS beside them, published through the Gateway API. It replaces the OpenTofu configuration that
lived in Note's `infra/tofu` until 2026-12-02 and keeps its resource names, behaviour and safeguards.

```
Chart.yaml               version and appVersion: written from the tag by the release workflow
values.yaml              every input, documented inline
values.schema.json       types, enums and the checks that used to be tofu validations
files/wait-for.mjs       the init-container script that orders the bootstrap
templates/               one file per concern (server.yaml, plugin-services.yaml, jobs.yaml, …)
ci/*-values.yaml         CI-only values: everything on, and the alternative branches
```

The chart is released with Note: a release tag `v1.2.3` publishes the images and this chart, as
`oci://ghcr.io/iste-sqa/note/charts/note` version `1.2.3` with `appVersion` `v1.2.3`, so the published
chart deploys exactly the images published beside it (`.github/workflows/release.yml`). The published
chart pins them by digest: the release writes the sixteen digests it pushed into the packaged
`values.yaml` (`image.digests`), so a tag moved in the registry later changes nothing a cluster runs.
The images and the chart carry a build provenance attestation:

```sh
gh attestation verify oci://ghcr.io/iste-sqa/note/server:v1.2.3 -R iste-sqa/note
```

A checkout of this repository has `image.digests` empty and deploys by tag.

| Workload             | Image                   | Notes                                    |
| -------------------- | ----------------------- | ---------------------------------------- |
| `note-server`        | `server`                | Fastify API and WebSocket gateway        |
| `note-client`        | `client`                | the shell, static files behind nginx     |
| `note-svc-<name>`    | `plugin-<name>`         | eight plugin backends, ports 4311–4318   |
| `note-plugin-<name>` | `plugin-<name>`         | five frontend-only plugins; never routed |
| `note-render`        | `render`                | export renderer with Chromium; optional  |
| `note-pg`            | CloudNativePG `Cluster` | or an external database                  |
| `note-redis`         | `redis:8-alpine`        | WS fan-out bus and BullMQ queues         |
| `note-rustfs`        | `rustfs/rustfs:1.1.0`   | S3-compatible object storage, pinned     |

Each plugin serves its own bundle (ADR 0233): a plugin with a backend from that backend, the five
without one (chat, directory, document, file, workflow) from an nginx image each. The `plugins-sync`
Job installs each from its in-cluster URL, and the server keeps a copy of every bundle in object
storage, so a backend that is restarting costs nobody a screen.

Every bundle in a Note release is signed with Note's release key, and `plugins-sync` pins each
installation to the key in `pluginPublisherKey`. From then on the server adopts only builds signed by
that key and not older than the one it holds, and serves only bytes the signature covers. A plugin
backend that is compromised can therefore not change the code users run. A fork that builds its own
images signs them with its own key (`PLUGIN_SIGNING_KEY` for `scripts/release-images.sh`) and sets its
public half here; images built without a key carry unsigned plugins, which `plugins-sync` refuses.

Names are fixed, not derived from the release name, so a cluster migrated from OpenTofu keeps every
name it had. **One release per namespace.**

## Prerequisites

The chart creates resources for these operators and never installs them. Each is cluster-wide and
installed once, by whoever owns the cluster.

| Needed for                                | Operator                                              |
| ----------------------------------------- | ----------------------------------------------------- |
| `postgres.enabled` (default)              | CloudNativePG ≥ 1.26 (the tofu setup ran 1.30)        |
| `backup.enabled` (default) with CNPG      | Barman Cloud plugin (v0.14.0) **and** cert-manager    |
| or `backup.method: barmanObjectStore`     | CloudNativePG ≤ 1.31, no plugin ([Backups](#backups)) |
| `gateway.enabled` (default)               | Gateway API CRDs and an implementation                |
| `gateway.className: nginx`                | NGINX Gateway Fabric ≥ 2.4 (`ProxySettingsPolicy`)    |
| `tls.clusterIssuer` or `tls.caSecretName` | cert-manager                                          |
| `networkPolicy.enabled`                   | a CNI that enforces NetworkPolicy (Calico, Cilium)    |

**The commands below are for a cluster of Note's own.** On a shared cluster the cluster's own
configuration installs these operators and CRDs and pins their versions, and Note only uses them:
do not run these there. `kubectl apply` of a release manifest replaces whatever version is
installed, so running them can upgrade (or downgrade) CloudNativePG, cert-manager or the Gateway API
under every other app on the cluster. See [Shared cluster](#shared-cluster).

```sh
# CloudNativePG
kubectl apply --server-side -f \
  https://raw.githubusercontent.com/cloudnative-pg/cloudnative-pg/release-1.30/releases/cnpg-1.30.0.yaml
kubectl -n cnpg-system rollout status deploy/cnpg-controller-manager

# cert-manager, then the Barman Cloud plugin (must live in cnpg-system)
kubectl apply -f https://github.com/cert-manager/cert-manager/releases/download/v1.21.1/cert-manager.yaml
kubectl -n cert-manager rollout status deploy/cert-manager-webhook
kubectl apply -f https://github.com/cloudnative-pg/plugin-barman-cloud/releases/download/v0.14.0/manifest.yaml
kubectl -n cnpg-system rollout status deploy/barman-cloud

# Gateway API CRDs (recent k3s ships them already)
kubectl get crd gateways.gateway.networking.k8s.io ||
  kubectl apply -f https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.3.0/standard-install.yaml
```

CRDs are not an implementation. **k3s ships Traefik with its Gateway provider off**; turn it on (and
keep client addresses, without which the login rate limit is one bucket for the whole world):

```yaml
apiVersion: helm.cattle.io/v1
kind: HelmChartConfig
metadata: { name: traefik, namespace: kube-system }
spec:
  valuesContent: |-
    providers:
      kubernetesGateway:
        enabled: true
    gateway:
      enabled: false          # the chart creates its own
    service:
      spec:
        externalTrafficPolicy: Local
```

On k3s/k3d also set `gateway.httpPort=8000` and `gateway.httpsPort=8443` (Traefik matches listeners
to its entryPoints by port; on 80 the Gateway is never Accepted). Elsewhere 80/443 are right.

## Installing

1. **A pull secret, unless the GHCR packages are public.** They are created private on the first
   release. Use a GitHub token with only `read:packages` (a fine-grained or classic PAT of a machine
   account), either as an existing Secret:

   ```sh
   kubectl create namespace note
   kubectl -n note create secret docker-registry ghcr-pull \
     --docker-server=ghcr.io --docker-username=<github user> --docker-password=<token>
   ```

   and `--set imagePullSecrets[0]=ghcr-pull`, or let the chart create one
   (`registryCredentials.create=true`, `.username`, `.password`). The key is the host alone,
   `ghcr.io`: containerd matches it as a string, so a scheme or a path is a 401 on a correct image.

2. **Values.** A minimal production file:

   ```yaml
   config:
     publicHost: note.example.org
     podCIDR: 10.42.0.0/16 # your cluster's pod network
   tls:
     secretName: note-tls # effectively required: the shell needs a secure context
   seedAdmin:
     email: admin@example.org # password empty: generated, printed once in the Job's log
   llm:
     baseUrl: https://llm.example.org
     apiKey: "…"
   imagePullSecrets: [ghcr-pull]
   ```

3. **Install**, from the published chart or a checkout:

   ```sh
   helm install note oci://ghcr.io/iste-sqa/note/charts/note --version 1.2.3 -n note -f values.yaml
   # or: helm install note charts/note -n note -f values.yaml
   kubectl -n note get jobs,pods -w
   ```

   `--wait` works (nothing waits on a hook). A first install is a few minutes, mostly image pulls
   and the database's initdb.

Secrets nobody needs to know are generated on the first install and kept (below). Put real
credentials (LLM key, FCM service account via `--set-file fcm.serviceAccount=…`, seed password) in a
values file you keep out of version control, or in `secrets.existingSecret`.

## Shared cluster

On a cluster that runs more than Note, the cluster-wide parts belong to the cluster's own
configuration, not to this chart: the Gateway and its data plane (for NGINX Gateway Fabric, the
NginxProxy and its logging), the load balancer (MetalLB), the operators and CRDs, and the namespaces
with their default-deny NetworkPolicies. Note keeps what is its own, all of it in its namespace:

- its **routes**, attached to one listener of the shared Gateway (`gateway.create: false`,
  `gateway.sectionName`);
- the **NGF policies** on those routes (`gateway.className: nginx`), which a Gateway it does not create
  still needs — without them every upload over 1 MB fails with 413 and the sync socket is cut after
  60 s. `helm install` prints which way it went;
- its **TLS Secret**, in its own namespace, with a **ReferenceGrant** that lets Gateways of
  `gateway.namespace` read exactly that Secret. The certificate can be one nobody here issues (no
  `tls.clusterIssuer` needed); with an issuer, the Certificate is made in Note's namespace too;
- its **NetworkPolicies** (`networkPolicy.enabled`), below.

What the shared Gateway must offer: a listener for `config.publicHost` that admits routes from Note's
namespace and terminates TLS with `<tls.secretName>` from that namespace. Plain HTTP and its redirect
are the Gateway's: the chart attaches nothing to them.

For example, a kubespray cluster whose NGINX Gateway Fabric Gateway `public`, in namespace `gateway`,
has a listener `http` (port 80, routes from `gateway` only, redirecting every host to https) and a
listener `note-https` (port 443, `note.example.org`, routes from `note` only, certificate `note-tls`
from `note`). A complete values file for Note there:

```yaml
config:
  publicHost: note.example.org
  # The cluster's pod network. Still TRUSTED_PROXIES and RENDER_SERVICE_ALLOWED_IPS; the
  # NetworkPolicies are what narrow it to the Gateway and Note's own pods.
  podCIDR: 10.233.64.0/18
gateway:
  create: false
  name: public
  namespace: gateway
  sectionName: note-https
  className: nginx # NGF: the body-size and timeout policies
tls:
  # A certificate issued elsewhere, a Secret in namespace note kept by hand. No issuer.
  secretName: note-tls
networkPolicy:
  enabled: true
  # gatewayNamespace defaults to gateway.namespace, where NGF runs the Gateway's data plane.
  gatewayPodSelector:
    gateway.networking.k8s.io/gateway-name: public
  cnpgOperatorNamespace: cnpg-system
  # The Service network, which the plugin backends may not reach (kubespray's default).
  serviceCIDR: 10.233.0.0/18
  # pluginEgress.deniedCIDRs: add the nodes' network here.
rustfs:
  image: rustfs/rustfs:1.1.0 # never lower than what runs: see "Pinning RustFS"
seedAdmin:
  email: admin@example.org
llm:
  baseUrl: https://llm.example.org
  apiKey: "…"
imagePullSecrets: [ghcr-pull]
```

`podCIDR` and `serviceCIDR` above are kubespray's defaults: use the cluster's. `gateway.loadBalancerIP`, `addressPool`,
`httpPort`, `httpsPort` and `dataPlaneReplicas` do nothing here; the address is the shared Gateway's.
`ci/shared-gateway-values.yaml` is the same setup, rendered and validated in CI.

### On an implementation that is not NGINX Gateway Fabric

Three values change, and nothing else does (`ci/envoy-gateway-values.yaml`, Envoy Gateway's shape):

```yaml
gateway:
  className: eg # the implementation's GatewayClass, and NOT nginx
  namespace: envoy-gateway-system # wherever it runs the Gateway's data plane
networkPolicy:
  gatewayNamespace: envoy-gateway-system
  gatewayPodSelector: # its own labels, not gateway.networking.k8s.io/gateway-name
    app.kubernetes.io/name: envoy
    app.kubernetes.io/component: proxy
```

`className` is the only switch for the NGF policies, so a class that is not `nginx` renders neither of
them and puts `timeouts.request: 0s` on the API route instead. **Most implementations need nothing in
their place**, which is why that is the default and `nginx` the exception: the policies exist because
nginx refuses a request body over 1 MB and closes a proxied connection after 60 s regardless of
traffic, where Envoy has no body limit and resets its idle timer on the sync socket's 30-second pings.
Check both before deciding an implementation needs no policy of its own — an upload over
`config.maxUploadBytes` and a socket left open for more than a minute are the two tests.

A WebSocket rides its own HTTP/1.1 connection wherever the listener advertises h2, because no Gateway
API implementation speaks WebSocket over HTTP/2; nothing has to be configured for that.

**Moving an install from its own Gateway to the shared one** (`create: true` → `false`): the upgrade
deletes the chart's Gateway `note`, its NginxProxy `note-proxy` and the route `note-https-redirect`,
and with them the Service that holds the public address. The shared Gateway can take the address
only once that Service is gone (MetalLB will not announce one address for two), so plan it as one
short outage: upgrade Note, then let the cluster configuration claim the address. The TLS Secret
already lives in Note's namespace and stays where it is.

## NetworkPolicies

**Off by default, and turn them on.** Without them nothing separates the pods: any pod on the
cluster, a compromised plugin backend included, can open Postgres, Redis and RustFS directly (only
their credentials stand in the way), call `/api/internal` (only the renderer's token protects it) and
set `X-Forwarded-For`, because `config.podCIDR`, trusted for both, is every pod; and a plugin backend
that dials a user-supplied IMAP, wiki or chat host reaches whatever the cluster network does. They
stay off by default only because both ways of getting them wrong are bad and invisible to the chart:
a CNI that does not enforce NetworkPolicy (flannel alone) renders them and enforces nothing, and a
wrong `gatewayNamespace` takes the site down. `helm install` says so while they are off.

`networkPolicy.enabled` renders one policy per component. Ingress is admitted only from the pods
with a reason to connect, read from what each workload is given:

| Policy               | Selects                                | Admits                                                                                                     |
| -------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `note-default-deny`  | every pod of the release               | nothing, unless a policy below does (the renderer, the Jobs and the backup CronJob accept nothing)         |
| `note-server`        | `note-server`                          | the Gateway's data plane, the renderer and the plugin backends, on 8080                                    |
| `note-client`        | `note-client`                          | the Gateway's data plane and the renderer, on 8080                                                         |
| `note-plugins`       | `note-svc-*`, `note-plugin-*`          | `note-server` and the bootstrap Jobs (plugins-sync installs from them)                                     |
| `note-redis`         | `note-redis`                           | `note-server`, the renderer (its job queue) and the bootstrap Jobs, on 6379                                |
| `note-rustfs`        | `note-rustfs`                          | `note-server`, the bootstrap Jobs, the blob backup CronJob, the Postgres instances (WAL archive) — on 9000 |
| `note-pg`            | the CNPG instances (`cnpg.io/cluster`) | `note-server` and the bootstrap Jobs on 5432; each other; the operator's namespace on 8000 and 5432        |
| `note-plugin-egress` | `note-svc-*`, egress                   | DNS (port 53, any address), `note-server` on 8080, and IPv4 outside the cluster                            |

The Postgres instances reach RustFS only while the WAL archive is this RustFS (`backup.endpointURL`
empty). Kubelet probes come from the node, which is always admitted.

**The plugin backends' egress** is what keeps a user-supplied upstream from being an address inside
the cluster. It admits `0.0.0.0/0` except `config.podCIDR`, `networkPolicy.serviceCIDR`,
`169.254.0.0/16` (cloud metadata) and `networkPolicy.pluginEgress.deniedCIDRs`. Both CIDRs must be
the cluster's: **`serviceCIDR` defaults to k3s's `10.43.0.0/16`** (kubespray `10.233.0.0/18`,
kubeadm `10.96.0.0/12`), and with the wrong pod CIDR a backend can reach every pod that has no policy
of its own. Put the nodes' network and any internal network that is not the internet into
`deniedCIDRs`; a mail, wiki or chat server inside one is then refused, and is admitted again by an
explicit rule in `networkPolicy.pluginEgress.extraRules`. IPv6 is not admitted (a backend falls back
to IPv4). A ClusterIP is translated to its pod before the policy applies on every common CNI, which
is why the server is admitted by its pods and not by its Service address.

Set `networkPolicy.gatewayNamespace` when the data plane does not run beside the Gateway (k3s's
Traefik runs in `kube-system`), and narrow it with `gatewayPodSelector`. Something else that must
reach Note from another namespace — a metrics scraper, an ACME HTTP-01 solver's challenge through
the Gateway — needs a policy of its own. **Turning them on for an existing install**: check the
Gateway namespace first (`kubectl get pods -A -l gateway.networking.k8s.io/gateway-name=<name>` for
NGF), then upgrade and load the site; a wrong one shows as the Gateway answering 502/504 at once,
and `--set networkPolicy.enabled=false` undoes it.

## Placement and pod annotations

`nodeSelector`, `tolerations` and `podAnnotations` apply to every pod the chart creates and to the
Postgres instances, which are the operator's pods: the chart gives CloudNativePG the first two as the
Cluster's `affinity` and the annotations as its `inheritedMetadata` (which the operator also puts on
the other objects it makes for the Cluster, its Services among them). `postgres.affinity` is the rest
of CloudNativePG's `affinity` (anti-affinity, `nodeAffinity`, `topologyKey`, …), and its own
`nodeSelector` or `tolerations` replace the chart's for Postgres alone. `postgres`, `redis` and
`rustfs` take `podAnnotations` of their own on top of the common ones, for annotations that name a
pod's volumes (Velero's `backup.velero.io/backup-volumes`: `data` for Redis and RustFS, `pgdata` for
Postgres).

Changing them on an existing install restarts the chart's pods concerned (their pod template
changes); the operator rolls the Postgres instances for a new `affinity` one at a time, the primary
last, and updates their annotations in place. On node-local storage an instance whose volume is on a
node the new selector excludes cannot start again, so check which nodes the volumes are bound to
first (the PersistentVolumes' `nodeAffinity`).

## Pod Security

Every container the chart renders runs as a fixed non-root uid with no capabilities, no privilege
escalation, the `RuntimeDefault` seccomp profile and a read-only root filesystem: the Note images,
nginx, rclone, Redis (999) and RustFS (10001). So the chart's own pods meet the `restricted` Pod
Security level, and Note's namespace can enforce it:

```sh
kubectl label namespace note pod-security.kubernetes.io/enforce=restricted
```

Pods made by operators are theirs to make conform: the CloudNativePG instances (with the Barman Cloud
sidecar under `backup.method: plugin`), and with `gateway.create` and `className: nginx` the NGINX
Gateway Fabric data plane, which runs in this namespace. Check them with `--dry-run=server` before enforcing:
`kubectl label --dry-run=server --overwrite namespace note pod-security.kubernetes.io/enforce=restricted`
lists every running pod that would be refused.

**Upgrading Redis from a release that ran it as root.** Redis's files on its volume were written by
root. The kubelet hands them to uid 999 on the first start (it applies `fsGroup` recursively, making
every file group-writable), which works on every volume type that supports `fsGroup` — all CSI
block and most file storage. A volume that ignores it (`hostPath`, k3s's `local-path`) leaves Redis
unable to open its append-only file, and `note-redis-0` crash-loops with `Permission denied`. Fix the
ownership once, as root, on the node or from a debug pod that mounts the claim
(`chown -R 999:999` on the volume's directory), and Redis starts. RustFS always ran as 10001; its
volume needs nothing. RustFS's own log now goes to the pod's stdout (`kubectl logs note-rustfs-0`)
instead of a file inside the container.

## Pinning RustFS

`rustfs.image` is `rustfs/rustfs:1.1.0`, the build Note's development stack runs (same digest), and
the schema refuses `latest` or no tag at all. An instance installed with `latest` runs whatever it
pulled at its last restart, possibly newer. **Before the first upgrade to a chart that pins it**,
check which build is running and never set a lower version:

```sh
kubectl -n note get pod note-rustfs-0 -o jsonpath='{.status.containerStatuses[0].imageID}'
kubectl -n note exec note-rustfs-0 -- rustfs --version
```

`1.1.0` is `sha256:2b7ab5b97481d4670de29826b09999ec809ad94e1825cec39642023477742620`. If it runs
something newer, set `rustfs.image` to that release's tag. Changing the image restarts `note-rustfs`
once (uploads pause for its restart). To raise it later: read RustFS's release notes for on-disk
format changes, move `infra/docker-compose.yaml` to the new tag and run the blob tests against it,
then set the same tag here.

## Upgrading Note

The chart's `appVersion` is the Note release it deploys by default; `image.tag` overrides it for
every image at once:

```sh
helm upgrade note oci://ghcr.io/iste-sqa/note/charts/note --version 1.2.4 -n note --reuse-values \
  --set image.tag=v1.2.4
```

or take the chart of the new release (`--version 1.2.4`), which carries the new `appVersion` and
that release's digests. Prefer the second: `image.tag` naming another release deploys by tag, since
the digests in `image.digests` belong to the chart's own release and are dropped for an image that
runs any other. Tags are exactly the git tag, leading `v` included. Rolling back is
`helm rollback note`, or naming the previous tag. One image can be pinned on its own, by tag or
digest: `--set images.server.digest=sha256:…`; `--set image.digests=null` deploys every image by tag.

A tag must never be re-pushed: with `IfNotPresent` a node that already pulled it keeps serving the old
copy. The published chart's digests make a re-pushed tag harmless; anything deployed by tag, pin.
`:latest` moves only with a release proper (`v1.2.3`), never with a pre-release or a trial
(`v1.2.3-rc.1`, `v0.0.0-try`); nothing here deploys it.

### From a release with `note-plugin-origin`

Releases before ADR 0233 served every plugin bundle from one `note-plugin-origin`. The upgrade removes
it and needs nothing by hand: `plugins-sync` moves each installed plugin to the URL that serves it now
(`moved dev.note.mail from … to …` in its log), and the server copies every bundle into object storage
as it adopts it. Values that set `pluginOrigin` are ignored now; the same settings are `pluginStatic`.

Rolling back past that release needs the plugin rows pointed back at the origin first, because the
older server has no copy and reads every file from the URL a row names. Before `helm rollback`:

```sh
kubectl -n note exec note-pg-1 -- psql -U postgres -d note -c \
  "update plugin set url = 'http://note-plugin-origin.note.svc.cluster.local/' || substr(id, 10)
   where id like 'dev.note.%'"
```

The older release's `plugins-sync` then re-reads every manifest from the origin.

### Upgrading PostgreSQL

New installs get PostgreSQL 19. An existing `note-pg` stays on the version it has: a chart whose
`postgres.imageName` names another major version refuses to render and says what to set. To stay, set
`postgres.imageName` to the image the Cluster runs:

```sh
kubectl -n note get cluster note-pg -o jsonpath='{.spec.imageName}'
```

(`helm template` and other renderers that cannot see the cluster cannot check this. Set the image
yourself there.)

To move from 17 to 19, plan for an outage and do it in two steps. The old `17.x` images without a
suffix are built on Debian 11, and CloudNativePG upgrades only between images on the same Debian
release, so the first step changes the system under PostgreSQL 17 and the second PostgreSQL itself.

1. **Take a backup and wait for it to complete** (`kubectl cnpg backup note-pg`). The second step cannot
   be undone once the new version has started: from then on the way back is this backup.
2. **Stop Note** so that nothing writes: `kubectl -n note scale deployment note-server --replicas 0`.
3. **Move to Debian 13**: `postgres.imageName: ghcr.io/cloudnative-pg/postgresql:17.12-standard-trixie`
   (`-system-trixie` with `backup.method: barmanObjectStore`), and wait until the Cluster is healthy.
   Its ICU library is a different version, which can sort text differently, so every index on
   text has to be rebuilt before anything uses it:

   ```sh
   kubectl cnpg psql note-pg -n note -- note \
     -c 'REINDEX DATABASE note' -c 'ALTER DATABASE note REFRESH COLLATION VERSION'
   ```

   Then the same for the databases `postgres` and `template1`.

4. **Upgrade to 19** in one change: `postgres.imageName: ghcr.io/cloudnative-pg/postgresql:19.0-standard-trixie`,
   `postgres.majorUpgrade: "19"` and `backup.serverName: note-pg-19`. The operator stops every instance,
   runs `pg_upgrade`, and makes the replicas again from the upgraded primary. The new archive name
   matters: the upgraded database starts its log from the beginning, and under the old name would write
   over the backups of the old one. If the upgrade Job fails, set the 17.12 image again and the Cluster
   comes back as it was.
5. **Afterwards**: `kubectl cnpg psql note-pg -n note -- note -c 'ANALYZE'`, take a new backup at once
   (nothing before the upgrade can be replayed onto it), and scale `note-server` up again. Keep
   `backup.serverName` from now on. A later restore names that server, not `note-pg`.

Steps 3 and 4 were rehearsed on 2026-12-30 with the operand images and a copy of a development database
(`pg_upgrade --link`, every table with the same number of rows, no invalid index), outside Kubernetes:
a database of production size was not. The whole path, the operator's part included, was then run on a
three-instance Cluster with a 312 MB database: about nine minutes down.

### How the bootstrap is ordered

Five steps run as ordinary Jobs, named `note-<step>-<tag>-<hash>`: a new release or a changed spec is
a new Job, which Helm creates and the previous one pruned; an unchanged one is left alone. Each is
idempotent. Ordering is by init containers (`files/wait-for.mjs`, run from the server image), not by
Helm hooks, so it holds on a fresh install, an upgrade, a rollback and with `--wait`:

| Step                   | Waits for                                                                              |
| ---------------------- | -------------------------------------------------------------------------------------- |
| `ensure-bucket`        | rustfs answering on 9000                                                               |
| `ensure-backup-bucket` | rustfs (only with backups to the instance's own rustfs)                                |
| `migrate`              | Postgres answering (and CNPG's `note-pg-app` Secret)                                   |
| `plugins-sync`         | every migration applied; `ensure-bucket` succeeded; every plugin Deployment rolled out |
| `service-tokens`       | the `plugins-sync` Job of the same release succeeded                                   |
| `seed-admin`           | every migration applied                                                                |
| **`note-server` pods** | every migration in their image applied                                                 |
| `note-svc-*` pods      | nothing: they serve their bundle until their key appears                               |

So the migration always runs before the server rolls: new server pods sit in `Init` (old ones keep
serving) until `drizzle.__drizzle_migrations` holds the newest migration their image ships. The
service-token Job only mints tokens for keys missing from the Secret; re-issuing would invalidate the
tokens running backends hold. A backend reads its token from the Secret mounted as a file, and serves
its plugin's bundle and nothing else until the key is there: `plugins-sync` installs the plugin from
it, the token Job mints the key, and the running pod picks it up without a restart. Hooks were not used
because those three steps have to interleave with the workloads' own rollout.

`kubectl -n note logs <pod> -c wait-migrations` (or `wait-postgres`, `wait-plugins`, …) says
what a waiting pod is waiting for. Jobs are deleted `bootstrap.ttlSecondsAfterFinished` (1 h) after
finishing; the next upgrade re-creates and re-runs them, which is harmless.

## Secrets

`note-app` holds `AUTH_SECRET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `RENDER_SERVICE_TOKEN`,
`REDIS_PASSWORD` and `REDIS_URL`, and when configured `SECRETS_KEY`, `LLM_API_KEY`,
`FCM_SERVICE_ACCOUNT` and `SEED_ADMIN_*`.

- **Generated once and kept.** Each render reads the live Secret (`lookup`) and reuses what is there;
  a value in values.yaml wins. `helm template` and client-side `--dry-run` cannot read the cluster and
  show fresh random values; `--dry-run=server` shows the real ones.
- **Rotation** of the generated S3 pair or Redis password: change `secrets.s3CredentialRotation` or
  `secrets.redisCredentialRotation` to any other string. The Secret records the lever it was made
  under; a changed lever regenerates, and the `note/secrets` checksum on every pod that holds the
  values restarts both sides in the same upgrade (a Secret reaches a pod only at start).
- **`SECRETS_KEY` is never generated.** Empty means the server derives it from `AUTH_SECRET`. Setting
  it later makes every credential sealed under the derived key unreadable; decide before the first
  install.
- `secrets.existingSecret` replaces `note-app` with your own Secret (keys listed in values.yaml).
- `note-app`, `note-plugin-service-tokens` and the CNPG `Cluster` carry
  `helm.sh/resource-policy: keep`: `helm uninstall` leaves them, because the database without its
  `AUTH_SECRET` cannot decrypt what it stores. Delete them by hand when you mean it.
- **Service tokens** are written by the `service-tokens` Job, not by Helm. Helm's three-way merge
  leaves the keys alone; `helm upgrade --force` (which replaces objects) or deleting the Secret loses
  them. To rotate one: `kubectl -n note patch secret note-plugin-service-tokens --type=json -p
'[{"op":"remove","path":"/data/mail"}]'`, run `helm upgrade` (the Job re-runs once its TTL has
  removed the old one, or delete the Job), then `kubectl -n note rollout restart deploy/note-svc-mail`.

## Backups

On by default. Postgres is continuous through barman-cloud (a WAL archive, and
`ScheduledBackup note-pg-nightly` at `backup.schedule`, **six** cron fields, seconds first); blobs by
`CronJob note-rustfs-backup` running `rclone copy` (never `sync`). The default destination is the
instance's own rustfs, bucket `note-backups`: it covers mistakes in the software and **nothing that
happens to the node or disk**. Point `backup.endpointURL` and credentials elsewhere for an instance
that matters.

`backup.method` says who runs barman-cloud:

- `plugin` (default): the Barman Cloud plugin, through `ObjectStore note-backups`, which the Cluster
  names as its WAL archiver. Needs the plugin and cert-manager ([Prerequisites](#prerequisites)).
- `barmanObjectStore`: the operator itself, through the Cluster's own `spec.backup.barmanObjectStore`;
  no ObjectStore is rendered and the ScheduledBackup uses that method. This is for a cluster that runs
  CloudNativePG without the plugin, where `plugin` would leave the WAL archive unconfigured.
  CloudNativePG deprecated it in 1.26 and **removes it in 1.32** (1.31 is the last release with it),
  so it is a way to have a restorable database there now, not a place to stay: install the plugin
  and switch to `plugin` before the operator goes to 1.32.

Both write the same archive to the same place (`s3://<backup.bucket>/postgres`, server name
`note-pg`) with the same retention and settings. Moving an install from `barmanObjectStore` to
`plugin` is therefore the plugin's own documented migration ("Migrating from Built-in CloudNativePG
Backup": an ObjectStore with the same configuration, the Cluster switched in one change, the
ScheduledBackup set to the plugin), and one `helm upgrade` with the plugin installed does all of it.

A file-system copy of the Postgres volume (Velero's `backup.velero.io/backup-volumes: pgdata`, which
`postgres.podAnnotations` can set) copies a running database's files one after another, not at one
instant, and Postgres cannot be relied on to start from such a copy. It is no substitute for either
method.

```sh
kubectl -n note get scheduledbackup,backup
kubectl -n note get cluster note-pg -o jsonpath='{.status.conditions}' | tr ',' '\n' | grep -i archiv
kubectl -n note get cronjob note-rustfs-backup
```

`ContinuousArchiving` is the condition to watch: if archiving fails, `pg_wal` grows until the
database stops. Restoring is a new CNPG Cluster bootstrapped from the archive (`bootstrap.recovery`
with `database: note`, `owner: note`, and an `externalClusters` entry with `serverName: note-pg`, or
`backup.serverName` where it is set:
`plugin` naming `note-backups`, or with `barmanObjectStore` the same `barmanObjectStore` block as the
Cluster's); read Note's ADR 0122 first, since connected clients heal the server forward.

## Migrating a cluster that OpenTofu manages

Read this whole section first. **The CNPG `Cluster note-pg`, its PVCs, and the PVCs of `note-redis`
and `note-rustfs` hold all the data. Nothing below deletes them, and nothing you improvise should.**
Deleting the `Cluster` object deletes its PVCs; `tofu destroy` would delete the Cluster and the
namespace. Take a backup and know where it is before starting.

1. **Write values that reproduce the tofu variables**: `config.publicHost`, `publicOrigin`,
   `podCIDR`, `gateway.*` (class, ports, address, pool), `tls.*`, `postgres.instances`/`storageSize`/
   `imageName`, storage sizes and `storageClassName`, `backup.*`, the plugin selection and allowlists,
   `llm.*`. Set `image.tag` to the release that is running.

   **Four values are not optional, and leaving them out is silent, unrecoverable data loss.**
   The chart keeps `AUTH_SECRET`, the S3 pair, `RENDER_SERVICE_TOKEN` and the Redis password from
   the existing `note-app` by itself (a `lookup`, and a tofu Secret has no rotation annotation, so
   nothing rotates). But `secrets.secretsKey`, `llm.apiKey`, `fcm.serviceAccount` and
   `seedAdmin.email`/`password` are only ever taken from values: with them empty the rendered
   `note-app` does not contain `SECRETS_KEY`, `LLM_API_KEY`, `FCM_SERVICE_ACCOUNT` or
   `SEED_ADMIN_*`, and the patch **deletes** them. `SECRETS_KEY` is the key that seals stored
   credentials, so losing it makes every configured mirror account unreadable while the database is
   perfectly intact and nothing anywhere reports an error. Read the four out of the live Secret and
   put them in a values file that is not in a repository, then diff the rendered `note-app` against
   the live one before installing: a server-side dry run can `lookup`, so
   `helm install --dry-run=server` renders the real thing.

   `secrets.authSecret` and the S3 pair may be carried too, and are worth carrying for exactly that
   diff — with them set, every key of the rendered Secret can be compared, not just the four.

2. **Compare before touching anything**: `helm template note charts/note -n note -f values.yaml`
   against `kubectl -n note get <kind> <name> -o yaml`, especially the Cluster spec, the StatefulSets'
   `volumeClaimTemplates`, Service ports and the Gateway. Selectors are identical by design.

3. **Hand the objects to Helm.** Helm adopts an existing object only if it carries the release's
   ownership metadata. For every object the chart renders (`helm template … | grep -E '^kind|^  name'`
   lists them):

   ```sh
   for r in secret/note-app secret/note-plugin-service-tokens secret/note-backup \
            deploy/note-server deploy/note-client deploy/note-render \
            sts/note-redis sts/note-rustfs svc/note-server svc/note-client \
            svc/note-redis svc/note-rustfs cronjob/note-rustfs-backup \
            sa/note-bootstrap role/note-bootstrap rolebinding/note-bootstrap \
            cluster.postgresql.cnpg.io/note-pg objectstore.barmancloud.cnpg.io/note-backups \
            scheduledbackup.postgresql.cnpg.io/note-pg-nightly \
            gateway.gateway.networking.k8s.io/note httproute.gateway.networking.k8s.io/note \
            httproute.gateway.networking.k8s.io/note-internal; do   # + note-svc-*, certificates, …
     kubectl -n note label "$r" app.kubernetes.io/managed-by=Helm --overwrite
     kubectl -n note annotate "$r" meta.helm.sh/release-name=note meta.helm.sh/release-namespace=note --overwrite
   done
   ```

   (Helm ≥ 3.17 can do this itself with `helm install --take-ownership`; 3.16 cannot.) An object the
   chart renders that exists without these is refused with "invalid ownership metadata", and nothing is
   changed — that is the safe failure.

4. `helm install note charts/note -n note -f values.yaml --force-conflicts`. Pods roll once (their
   labels change).

   **`--force-conflicts` is required from Helm 4 on.** Helm 3 sent a client-side merge patch; Helm 4
   applies server-side, and every field the old tool ever set is still owned by its field manager —
   `HashiCorp` for OpenTofu's `kubernetes` and `kubectl` providers. Without the flag the install
   fails with a list of `conflict with "HashiCorp" using apps/v1: .spec.template…`: the bootstrap
   Role's rules, every Deployment's image and `secretKeyRef`s, the HTTPRoutes' rules. It is a
   different mechanism from step 3 — those annotations are Helm's own metadata and say nothing about
   SSA field managers — so **both are needed**, and an install with only one of them half-applies.

   A half-applied install is worth knowing the shape of, because it bites twice. The objects without
   conflicts are created, the bootstrap Jobs among them, and a Job whose init container needs a
   permission from the Role that _did_ conflict fails with a 403 that `wait-for.mjs` treats as fatal.
   With `restartPolicy: OnFailure` the container restarts count against `backoffLimit`, so it is
   `BackoffLimitExceeded` within about ninety seconds and the pod is gone before its log can be read.
   A Job's name is a hash of its pod spec, so applying the same spec over a failed one is a no-op:
   the only way to retry is `kubectl -n note delete job <name>` and apply again. Every step is
   idempotent, and service tokens are only minted for keys missing from the Secret, so retrying is
   safe.
   If a StatefulSet is refused with "updates to statefulset spec for fields other than … are
   forbidden", its `volumeClaimTemplates` differ from what tofu wrote: delete **only the StatefulSet
   object**, keeping its pods and PVCs, and upgrade again — the new StatefulSet finds `data-note-redis-0`
   / `data-note-rustfs-0` by name:

   ```sh
   kubectl -n note delete sts note-rustfs --cascade=orphan
   ```

   Never `kubectl delete pvc`, and never delete `cluster/note-pg` (no `--cascade=orphan` makes that
   safe: CNPG owns its PVCs).

5. **Detach OpenTofu without destroying anything**: `tofu state rm` every resource (or remove the
   state file), so no later `apply` or `destroy` acts on objects Helm now owns. Do not run
   `tofu destroy`. **Every** state in the directory, found by listing it rather than by name: a
   working directory that has been used for a while can hold a second one (`terraform-*.tfstate`,
   a `-state=` run from months ago) that still lists the Cluster, and `tofu destroy -state=` that
   one would delete the database. The old `note-*-<tag>` Jobs and `note-registry-pull` (GitLab credentials) are
   tofu leftovers the chart does not render; delete them once Helm is working.

## What changed from the OpenTofu configuration

- **Images** come from GHCR (`ghcr.io/iste-sqa/note/<image>`); no digest resolution at deploy time
  (Helm cannot query a registry). Instead the release resolves them: a published chart carries the
  digests it was published with (`image.digests`), which is what tofu's `pin_digests` did at plan
  time.
- **Ordering** is init containers instead of `depends_on`; the server additionally gates itself on
  the migrations. `DATABASE_URL` is now a `secretKeyRef` to `note-pg-app` everywhere instead of a
  literal in the pod templates (the gap tofu's comments admitted).
- **Generated secrets** are kept by `lookup` instead of tofu state; `AUTH_SECRET` is generated when
  not given (tofu required it). The rotation levers work the same way.
- **The address check** on `gateway.loadBalancerIP` still scans every Service (via `lookup`, needs
  cluster-wide list on Services; `gateway.checkLoadBalancerIP=false` turns it off). The check that the
  address is not the kubeconfig's API server cannot be ported: Helm does not see the kubeconfig.
- **Backup bucket**: tofu created it before the Cluster existed. Here the Cluster and the bucket Job
  start together; until the Job has run (seconds after rustfs is up) a few WAL archive attempts fail
  and are retried, and the first `immediate` base backup can fail and is retaken on schedule. Nothing
  is lost.
- **New knobs**: an external database (`postgres.enabled=false`), `gateway.enabled=false`,
  `secrets.existingSecret`, `backup.existingSecret`, per-workload resources, `extraEnv`,
  `nodeSelector`/`tolerations`, `commonLabels`.
- **Dropped**: `kubeconfig_path`, `kube_context`, `namespace` (use `-n`), the GitLab registry
  variables, `pin_digests` (the published chart pins instead), `image_path_prefix`, `fcm_service_account_file` (use `--set-file`).
  The constrained-CA script stays in Note (`scripts/constrained-ca.sh`).

## Development

`.github/workflows/check.yml` lints and renders the chart on every push and pull request, with the
default values and with every file in `ci/`, checks the rendered image references and the
`note-svc-*` Services against `infra/docker/Dockerfile`, and validates the output with kubeconform.
The same by hand, from the repository root:

```sh
docker run --rm -v "$PWD":/apps -w /apps alpine/helm:4.3.3 lint --strict charts/note
docker run --rm -v "$PWD":/apps -w /apps alpine/helm:4.3.3 template note charts/note -n note \
  -f charts/note/ci/all-features-values.yaml
```

Releasing it needs nothing of its own, and **nothing in `Chart.yaml` is edited for a release**: the
workflow rewrites `version` and `appVersion` from the tag in the copy it packages, and refuses to
publish if that did not take. The committed `0.0.0` is a placeholder, so a checkout installed without
`image.tag` asks for `:v0.0.0` and fails to pull — which is the honest answer for a tree that is not a
release. Name the release to deploy one from a checkout (`--set image.tag=v1.2.3`).
