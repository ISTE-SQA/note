# Deploying Note

`infra/docker/Dockerfile` builds every deployable; [`.gitlab-ci.yml`](../../.gitlab-ci.yml) publishes
them to the GitLab project's container registry on a release tag; this directory deploys a release to
Kubernetes with OpenTofu.

**An apply deploys, and does not build.** It names a tag, resolves each image to a digest, and rolls
it out — a couple of minutes, and it needs neither Docker nor the source tree. Building is the
pipeline's job, or `scripts/publish-images.sh`'s when a change is being tried on a cluster and is not
worth tagging.

## What gets deployed

| Workload             | Image           | Notes                                          |
| -------------------- | --------------- | ---------------------------------------------- |
| `note-server`        | `server`        | Fastify API and the WebSocket gateway          |
| `note-client`        | `client`        | the shell, static files behind nginx           |
| `note-plugin-origin` | `plugin-origin` | every plugin bundle — **not published**, below |
| `note-svc-*`         | `plugin-<name>` | eight plugin backends, an image each           |
| `note-render`        | `render`        | export renderer; carries a Chromium, optional  |
| `note-pg`            | CloudNativePG   | a `Cluster`, not a StatefulSet of ours         |
| `note-redis`         | `redis:8`       | WS fan-out bus and the BullMQ queues           |
| `note-rustfs`        | `rustfs`        | S3-compatible object storage                   |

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

In the project's registry that is ~1.2 GB per release, and two releases are kept — so the pipeline's
cleanup job is the difference between about 2.5 GB of registry storage and a gigabyte more every time
somebody tags.

Twelve images, one per deployable. The eight plugin backends come from a single parameterised
Dockerfile stage (`--build-arg PLUGIN=<name>`), and each installs its dependencies with
`npm ci --omit=dev --workspace=@note/plugin-<name>`. That is what makes the spec's claim about a
plugin service — that it holds no database credential "because there is nothing here for one to
open" — true of the image and not only of its environment: the mail image has imapflow and nodemailer
in it, and has no fastify, no drizzle-orm, no AWS SDK, no Postgres driver and none of the platform's
compiled code.

It also has no vue, no reka-ui and no `@note/ui`. ADR 0004 made every package whose output is a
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

- OpenTofu ≥ 1.9, `kubectl`, `curl` and `jq` on the machine that applies. **No Docker** — it stopped
  being a prerequisite when the images stopped being built here. `scripts/publish-images.sh` needs
  one, and nothing else does.
- **On Windows, set `bash_program`.** A plan runs `scripts/image-digests.sh` through the `bash` it
  finds on PATH, and the first one there is `C:/windows/system32/bash.exe` — the WSL launcher, which
  has neither `jq` nor `curl` however well they work in Git Bash. The symptom is a plan that fails
  with `jq: command not found` while jq is installed and answering;
  `bash_program = "C:/Program Files/Git/bin/bash.exe"` in the tfvars is the fix.
- **A GitLab project with its container registry enabled, and a release published from it.** See
  [Where the images come from](#where-the-images-come-from) — that is the section to read first.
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

## Deploying

```
cp terraform.tfvars.example terraform.tfvars   # and fill it in
tofu init
tofu apply
```

One apply rolls everything out in dependency order. A first one is a few minutes, most of it the
cluster pulling twelve images; a redeploy is faster.

## Where the images come from

The project's own registry — `registry.<gitlab host>/<group>/<project>/<image>` — which is
`CI_REGISTRY_IMAGE` in a job and `gitlab_registry_host` + `gitlab_project_path` here. Four variables
say all of it:

```hcl
gitlab_registry_host     = "registry.gitlab.example.edu"
gitlab_project_path      = "team/note"
gitlab_registry_username = "note-deploy"   # a deploy token's user
gitlab_registry_token    = "…"             # the token itself, read_registry
image_tag                = "v1.0.0"        # the release to deploy
```

**A deploy token, not a personal one.** Settings → Repository → Deploy tokens, scope `read_registry`:
it is scoped to the registry and to one project and can be given an expiry, where a personal access
token would put its owner's whole account into a Secret in the namespace. It goes into
`note-registry-pull`, which every pod template names in `imagePullSecrets`. The pipeline pushes with
`CI_REGISTRY_USER`/`CI_REGISTRY_PASSWORD`, which are the job's own and never leave GitLab — nothing
shares a credential with it.

The key in that Secret is the registry **hostname alone**, no scheme and no path. containerd matches
it as a string, so `https://registry.example.edu` or a key carrying the project path is an
`ImagePullBackOff` with `401 Unauthorized` on an image whose address is plainly right.

### What an apply deploys

`image_tag`, and nothing else. There is no "current tree" any more: an apply used to hash `HEAD`
together with any uncommitted change and build that, which made the answer to "what is running" a
hash of a diff. It is now the tag somebody chose to release.

**By digest, not by tag.** `scripts/image-digests.sh` resolves each of the twelve at plan time —
the registry's own token dance over `curl`, so nothing here needs a Docker daemon — and the
Deployments carry `image@sha256:…`. That is worth the plan-time network call for two reasons. The
kubelet defaults `imagePullPolicy` to `IfNotPresent` for any tag that is not `latest`, so a node
that has pulled `v1.0.0` once keeps serving that copy for ever; and a digest in the pod template
means the rollout happens exactly when the content changed. It also moves "that release was never
published" from a `ImagePullBackOff` twenty minutes in to a plan that fails naming the image.
`pin_digests = false` turns it off and deploys the tag, for a plan with no route to the registry.

**Rolling back is naming the other tag.** The registry keeps the two most recent releases of every
image, which is exactly what a rollback needs and no more.

### Publishing without a release

`scripts/publish-images.sh` builds the twelve with the local Docker daemon and pushes them under a
tag derived from the working tree (`source-revision.sh`, which hashes `HEAD` plus any uncommitted
change, so a dirty tree gets a tag of its own):

```
docker login registry.gitlab.example.edu     # a deploy token with write_registry
infra/tofu/scripts/publish-images.sh
tofu apply -var image_tag=<the tag it printed>
```

It reads the registry and project out of `terraform.tfvars`, takes a subset of image names, and
takes `--tag` for a name of your own. One thing to know before using it against a shared project:
the pipeline's cleanup keeps the two most recently pushed tags of each image **by date**, so a
hand-pushed tag counts as a release and pushing three of them sweeps one.

## The pipeline

[`.gitlab-ci.yml`](../../.gitlab-ci.yml) is the whole of it, and it runs **only on a release tag**
(`v1.2.3`) — a push to `main` publishes nothing, because a pipeline here produces what an operator
will deploy.

| Stage     | What happens                                                                      |
| --------- | --------------------------------------------------------------------------------- |
| `prepare` | one build of the shared stages, `--no-push`, to fill the layer cache              |
| `build`   | the four platform images and the eight plugin backends, in parallel, pushed twice |
| `verify`  | each image is _pulled back_ and asked whether the thing its CMD runs is in it     |
| `cleanup` | every image repository is cut back to its two most recent tags                    |

**kaniko, not docker-in-docker.** The runner's containers get no privileges and no `CAP_SYS_ADMIN`:
the dind service dies at startup, and buildah fails unpacking the base layer even with
`STORAGE_DRIVER=vfs` and `BUILDAH_ISOLATION=chroot`. kaniko extracts layers with plain file
operations and mounts nothing. It is the maintained `osscontainertools` fork — Google archived the
original in June 2025 — and it is also why `infra/docker/Dockerfile` uses no BuildKit syntax.

**The cache is what makes twelve builds affordable.** Every image starts from the same `npm ci` and
`npm run build`; without a shared cache repo that is the same eight minutes twelve times. The
`prepare` job builds those stages once and the twelve that follow hit them. The cache lives in the
same registry, at `<project>/ci-cache`.

**Verification is a pull.** Using a freshly pushed image as the job image means the runner has to
pull it before the script can run at all, and the script then asks the next question: `npm ci`
treats a workspace whose directory is absent as one that does not exist, so it succeeds, installs a
smaller tree, and produces an image that starts and throws on its first import. The server job
imports the four `@note/*` packages that reach the image only as symlinks; each plugin job runs its
service exactly as the CMD would, under a timeout, and fails only on a module that is not there.

**Two releases, kept.** The cleanup job lists each repository's tags, asks each for its creation
date, keeps the two newest and deletes the rest — then lists again and prints what is actually
there. By date rather than by version, so it needs to know nothing about the tag convention;
`latest` is an alias and is never counted or deleted. It uses per-tag deletes rather than GitLab's
bulk `keep_n` endpoint, which is asynchronous and rate-limited to one call per repository per hour
and so can be neither verified nor re-run. The `ci-cache` repository is cut differently, to exactly
the layers the release used: its tags are content hashes that say nothing about which step they
belong to, so every kaniko job hands the cleanup job the keys it used (as `cache-keys/` artifacts)
and every other cache tag is deleted. If no keys arrive the job fails rather than emptying the cache.

**It needs a token the job token cannot replace.** Deleting a registry tag wants `api` scope and
Maintainer: a project (or group) access token, in a **masked** CI/CD variable named
`REGISTRY_CLEANUP_TOKEN`. Mark it protected only if the release tags are protected tags — a protected
variable reaches protected refs alone, so on a project without a protected-tag rule it never reaches
this pipeline. Without it the cleanup job fails loudly rather than leaving the registry to grow by
1.2 GB a release in silence.

**What it does not do is run the tests.** The gate is run before the tag is cut; a whole-workspace
`npm test` is OOM-killed on the machines this is developed on, and re-running it here would make
cutting a release a forty-minute proposition.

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

### NGINX Gateway Fabric behind MetalLB (a kubespray cluster)

The production instance on cluster6 runs here, and none of the k3s advice above applies to it:
`gateway_class_name = "nginx"`, the listeners stay on 80 and 443, and `pod_cidr` is the
kubeadm `podSubnet` (`10.233.64.0/18` on kubespray, not `10.42.0.0/16`). NGF creates a data-plane
Deployment and a `LoadBalancer` Service **per Gateway** (`note-nginx`), so there is nothing shared to
collide with.

**The address.** `gateway_load_balancer_ip` and `gateway_address_pool` go onto that Service through
the Gateway's standard `infrastructure.annotations`, as `metallb.universe.tf/loadBalancerIPs` and
`metallb.universe.tf/address-pool` — measured to reach the Service on NGF 2.6.6. The annotation and
never `spec.loadBalancerIP` as well: MetalLB refuses a Service carrying both. A pool with
`autoAssign: false` still hands out an address that is asked for by name, which is the only way this
Service gets one from it.

**The mistake the plan now refuses.** cluster6 publishes its API server as a LoadBalancer Service from
the same two-address pool, so the Gateway's address and the control plane's are one digit apart, and
MetalLB will announce one address for two Services. `gateway.tf` reads every Service in every
namespace and fails the plan, naming the holder, if the address is held in any of the four places an
address can be — plus, separately, if it is the host the kubeconfig reaches the API server at. Both
checks were proved against the live cluster: `.213` fails twice (the kubeconfig, and
`kube-system/kube-apiserver-svc`), and `10.0.106.1` fails as held by `ingress-nginx/ingress-nginx`.
The first version of the scan passed that second case: `kubernetes_resources` with no namespace reads
`default` only, so it saw one Service and waved everything through. It is one read per namespace now.

**Two nginx defaults that would have broken the application, and one feature it lacks.**

- `client_max_body_size` is **1 MB**. Every upload above that would be a 413 from the gateway while
  `MAX_UPLOAD_BYTES` said 256 MiB, so a `ClientSettingsPolicy` on the route sets the body limit to
  the server's own, rounded up.
- `proxy_read_timeout` is 60 seconds. A `ProxySettingsPolicy` raises read and send to an hour.
- NGF does not implement HTTPRoute `timeouts`, so the `request = "0s"` above is left off the route on
  this class; the policy is what stands in for it. Both policies report `Accepted`, and the route
  reports `ClientSettingsPolicyAffected` and `ProxySettingsPolicyAffected`.

A rule with no backend (`/api/internal`) answers **500** on NGF — a refusal, like Traefik's 503.

### cluster6 is on a real name and a public certificate (2026-09-18, ADR 0198)

`https://note.example.org` on `192.0.2.51`, under a GÉANT/HARICA certificate valid
until **2027-04-03**. `tls_secret_name = "note-tls"` with **`tls_ca_secret_name` empty**: the Secret is
the operator's, so no Issuer and no Certificate are created, and the apply that made the move
destroyed the pair that used to issue the self-signed one. The Secret holds the leaf **followed by its
intermediate** — a leaf alone validates only where `GEANT TLS ECC 1` is already held.

Nothing renews it.

**In effect again since 2026-09-22, after eleven days of not being.** An apply from the other
workstation on 2026-09-18 had put cluster6 back on `192.0.2.12` and `note.cluster6.internal`,
because .251 did not route past the cluster; the section below — written as the answer for an
instance with no DNS name — was what cluster6 itself did for those days. The routing was fixed
upstream, measured with a throwaway nginx claiming .251 rather than by moving the instance to find
out (`docs/STATUS.md`, 2026-09-22), and the four values above were restored.

**Going back is kept cheap, deliberately.** `infra/tofu/rollback-212.tfvars` on the applying
workstation is a verbatim copy of the old block; it is four values and an apply. What makes that
work is worth knowing rather than rediscovering: `.212` is simply unclaimed in the `external` pool
again, the `note-ca` Secret is written by hand and no apply touches it, and `note-internal-tls` has
no ownerReferences — so destroying its cert-manager `Certificate` leaves the Secret in place and an
apply back re-issues under the **same** CA, which every machine that already trusts it still
accepts. Keep the `192.0.2.12 note.cluster6.internal` hosts entry for the same reason.

### Serving on an address, with a CA of the instance's own

`public_host` may be an IPv4 address, for an instance with no DNS name yet. The Gateway API's
`Hostname` type refuses an IP, so the listeners and routes then carry no hostname at all, and the
certificate carries the address as an IP SAN.

**Do not ask anybody to trust the cluster's CA.** A root in a laptop's trust store vouches for
whatever it signs, so trusting `cluster6-internal-ca` would let anyone who can read that CA's key —
any cluster administrator, any compromise of cert-manager's namespace — present a certificate for a
bank or a mail provider and have it accepted. The instance gets a CA of its own instead, carrying a
**critical `nameConstraints` extension** that permits only the instance's names:

```
infra/tofu/scripts/constrained-ca.sh --context cluster6 --namespace note --secret note-ca \
    --out ~/Downloads 192.0.2.12
```

and `tls_ca_secret_name = "note-ca"` issues the gateway's certificate from it through a namespaced
Issuer.

**Do not give the CA a permitted IP if the desktop app has to connect.** Electron's BoringSSL cannot
handle a permitted-IP name constraint, so an instance served on its address under an IP-constrained CA
works in a browser and not in the app. cluster6 therefore moved on 2026-09-13 from the bare
`192.0.2.12` to a name, `note.cluster6.internal` — which exists in no DNS, only in a hosts file —
under a CA permitting `DNS:note.cluster6.internal` and excluding all of IPv4 and IPv6. (That was the
last step before the real name above; both of them are history for cluster6 now.) The IP form
below is kept because the configuration still supports it; it is the browser-only form. The script closes off every name type it was not given a name of — with only an IP, DNS is
permitted under `invalid` alone and IPv6 is excluded — because a constraint on one type says nothing
about another. The key goes into the Secret and nowhere else.

cert-manager can write that extension itself, and does not here: `spec.nameConstraints` needs the
`NameConstraints` feature gate, and cluster6's v1.15.3 webhook refuses it
(`feature gate NameConstraints must be enabled`). Signing under a constrained CA needs no gate.

**The constraint is enforced by the client, so it holds whoever has the key.** Checked, not assumed:

- **Windows' chain engine** (what schannel, .NET and most Windows applications use), with the CA as
  the only root: a certificate for `192.0.2.12` validates; one for `10.9.9.9` and one for
  `example.com` from the same CA fail with `HasNotPermittedNameConstraint`. An unconstrained control
  CA validated, so the refusals are the constraint and not missing trust.
- **Chromium — Chrome, Edge, and the Electron desktop app** — builds every root it reads out of the
  Windows ROOT store with `CertificateTrust::ForTrustAnchorOrLeaf().WithEnforceAnchorConstraints()`
  (`net/cert/internal/trust_store_win.cc`). That is read from the source; an attempt to measure it in
  a Linux container was inconclusive, because Playwright's Chromium there ignored locally added roots
  altogether, the unconstrained control included.
- **OpenSSL** refuses both out-of-constraint certificates (`permitted subtree violation`).

**Adding a hostname later is a new CA.** The permitted names are part of the CA certificate, so it is
`constrained-ca.sh … --replace 192.0.2.12 note.example.edu`, and everyone removes the old
certificate and trusts the new one. The script will not overwrite the Secret without `--replace`.

What any private CA costs, all of it on the client side:

- **Browsers and the desktop app** need the CA in the user's trust store before the shell loads. On
  Windows, double-click `note-ca.crt` → _Install Certificate_ → _Current User_ → _Place all
  certificates in the following store_ → _Trusted Root Certification Authorities_, or
  `certutil -user -addstore Root note-ca.crt`. Firefox reads that store by default on Windows
  (`security.enterprise_roots.enabled`).
- **Windows `curl` fails even with `--cacert`**, as `CERT_TRUST_REVOCATION_STATUS_UNKNOWN`: schannel
  insists on a revocation check an internal CA has no CRL for. `--ssl-no-revoke` is the client-side
  answer; the server is fine.
- **Node** (`desktop:publish`) needs `NODE_EXTRA_CA_CERTS` pointing at the CA.
- **Exports need nothing from the CA.** They did not work: the renderer's Chromium loaded the shell
  through `public_origin`, which a pod could not resolve (a hosts-file name) and whose certificate it
  did not trust (`net::ERR_CERT_AUTHORITY_INVALID`). Since ADR 0006 the renderer loads the export page
  from a loopback origin of its own that joins `note-client` and `note-server` in-cluster
  (`RENDER_SHELL_ORIGIN`, set in `workloads.tf`), so neither the public name nor its certificate is
  on that path.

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

   **From 1.0.0 on, a schema change is a new file.** The baseline `drizzle/0000_init.sql` was folded
   and rewritten in place for as long as the only database that had run the schema was the
   development one; 1.0.0 is where that stops. It is wrong the moment this Job has succeeded
   somewhere you cannot drop: the migrator compares the journal's `when` against the last applied
   `created_at` and never compares the recorded hash, so an edited baseline under an unchanged `when`
   is a migration the database believes it has already run. The Job goes green, the schema does not
   move, and the first query naming the new column is the symptom. `0001_*.sql` with a later `when`
   is the only form that runs. See CLAUDE.md.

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
  `crictl images --digests` on the node. This configuration is immune while `pin_digests` is on,
  because what reaches the pod template is the digest the tag resolved to: re-cut the tag and the
  plan shows a changed image. A `kubectl set image`, a hand-pushed tag during debugging, or
  `pin_digests = false` are not. Clear it with `crictl rmi <image>` on the node, or push a tag
  nothing has seen.

- **A release tag has to be immutable in practice, whatever the registry enforces.** Deleting a bad
  `v1.0.0` and re-tagging the same commit is the tempting fix, and it leaves two builds with one
  name: the digest tells them apart, the registry listing does not, and nobody reading a deployment
  a month later can say which one ran. Cut `v0.4.2`.

- **The cleanup keeps two tags per image, by date.** That is the rollback and no more. A release you
  intend to keep reachable — one an instance is still on, one you want to compare against — is a
  third tag, and the third-newest tag is the one the next pipeline deletes.

- **`HOST` and `RENDER_HEALTH_HOST` both default to `127.0.0.1`.** Set to `0.0.0.0` here. Left alone,
  the process is up, the logs are clean, and every probe the kubelet makes is refused.
- **A plugin service imports from its own `src/`** — the mail preview, the calendar model,
  RocketChat's outbound formatting — so the image carries `src/` as well as `service/`. Without it the
  service dies on its first import, and only in the cluster.
- **A plugin manifest bakes its backend's URL in at build time.** `MAIL_SERVICE_URL` and friends are
  Docker build arguments, not runtime environment. They are now left at the Dockerfile's defaults,
  which are **short** Service names (`http://note-svc-mail:4311`) — the image is built by a pipeline
  that knows nothing about the namespace it will be deployed into, and a short name resolves through
  the pod's own search domain in all of them. This configuration used to pass fully-qualified names
  as build arguments, which meant one namespace was right and every other one silently had no text
  projection for those types. Changing `namespace` now rebuilds nothing.
- **rustfs answers 403 to an unauthenticated request**, so an httpGet probe reads a healthy server as
  a failure. Both probes ask whether the port answers at all.
- **rustfs runs as uid 10001 and cannot write a root-owned volume.** k3s's local-path provisioner hands
  out world-writable directories, so it never showed; on vSphere CSI the first pod died at start with
  `[FATAL] Server runtime failed: Io error: Permission denied (os error 13)`, and the apply sat waiting
  for its rollout. The pod's `fs_group = 10001` is what fixes it.
- **Applying from Windows: a native `jq.exe` writes CRLF.** `image-digests.sh` took the carriage return
  into every variable and into the bearer token, and the registry answered 401 — indistinguishable
  from a credential without access. The script strips `\r` after every `jq -r` now.
- **A registry token that authenticates can still have no access.** Decode the JWT from
  `/jwt/auth?service=container_registry&scope=repository:<project>/server:pull`: `"access": []` means
  the token's _account_ cannot read the project — Guest is not enough, Reporter is the minimum —
  whatever username was sent. `docker login` succeeds with such a token, and the pull is `denied`.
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
     imageName: ghcr.io/cloudnative-pg/postgresql:17.11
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
   and the `pg_trgm` indexes ADR 0066's typo tolerance rests on are exactly the objects affected, and
   the symptom is a search that quietly misses rows rather than an error. After any restore:

   ```
   psql -c "select datcollversion from pg_database where datname='note'"
   psql -c "\dx"                                    # pg_trgm must be there; ADR 0066 needs it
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
  --port "8088:80@loadbalancer" \
  --k3s-arg '--kubelet-arg=container-log-max-size=10Mi@server:*' \
  --k3s-arg '--kubelet-arg=container-log-max-files=3@server:*'
```

No `--registry-config` and no mapped registry port: the images come from GitLab over TLS like any
other image, so there is nothing for the node to be told. Then apply the `HelmChartConfig` from
[Publishing it](#publishing-it), install CNPG, and apply with:

```hcl
public_host        = "note.localhost"
gateway_http_port  = 8000   # k3s's Traefik entryPoint; a listener on 80 is never programmed
```

The shell comes up on `http://note.localhost:8088`. `kubectl -n note get gateway note` should show an
address and `PROGRAMMED=True` before anything else is worth debugging.

**Give even a scratch cluster a certificate** — a self-signed one is enough — or the shell will not
boot at all. The reason is below, and it is not specific to k3d.

### Disk, which used to be the thing that ran out

It was three copies of everything: the build cache on the host (7.5 GB, the largest single item), the
built images, the compressed blobs in the in-cluster registry's PVC, and then containerd's own copy
inside the node. On a box with 15 GB free the kubelet crossed `nodefs.available<10%`, tainted the
node `DiskPressure` and evicted — the registry among them, which was the one pod that could not go,
since the images being pulled lived in it. It looked like a plan that applied cleanly and a `Pending`
pod with `untolerated taint`.

**Two of those three copies are gone.** An apply builds nothing and pushes nothing, so the only copy
on the machine that runs it is none at all, and the only copy near the cluster is containerd's — 2.97
GB, or 1.5 GB with `enable_render_service = false`. What is left worth knowing:

- containerd keeps every image it has ever pulled. Two releases live is four releases of layers on
  the node before long. `crictl rmi --prune` on the node, or `k3d cluster delete` for a scratch one.
- `scripts/publish-images.sh` brings the old problem back on the machine that runs it, because it is
  the old arrangement: `docker builder prune -af` afterwards.
