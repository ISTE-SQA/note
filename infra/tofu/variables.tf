# ---------------------------------------------------------------------------------------------
# Cluster
# ---------------------------------------------------------------------------------------------

variable "kubeconfig_path" {
  description = "Path to the kubeconfig OpenTofu talks to."
  type        = string
  default     = "~/.kube/config"
}

variable "kube_context" {
  description = "Context within that kubeconfig. Empty means whatever is current."
  type        = string
  default     = ""
}

variable "namespace" {
  description = "Namespace everything is created in. Also part of the in-cluster Service DNS baked into plugin manifests, so changing it rebuilds the plugin images."
  type        = string
  default     = "note"
}

variable "storage_class_name" {
  description = "StorageClass for every PersistentVolumeClaim. Empty means the cluster's default."
  type        = string
  default     = ""
}

# ---------------------------------------------------------------------------------------------
# Registry
#
# The images are built and published by `.gitlab-ci.yml`, into the container registry of the GitLab
# project this repository lives in. Nothing here builds anything: an apply deploys a release tag that
# a pipeline has already pushed, which is why every variable in this section is about *reaching* a
# registry rather than about running one.
# ---------------------------------------------------------------------------------------------

variable "gitlab_registry_host" {
  description = <<-EOT
    The registry's hostname — `registry.gitlab.com` for gitlab.com, and usually
    `registry.<gitlab host>` for a self-managed instance. It is the host in `CI_REGISTRY`; the
    pipeline prints it, and `docker login <host>` is the way to check it by hand.

    Not the GitLab host itself: the two are different names, and the token endpoint the digest
    lookup needs is discovered from the registry rather than assumed.
  EOT
  type        = string
  default     = "registry.gitlab.com"
}

variable "gitlab_project_path" {
  description = <<-EOT
    The project's path with its namespace — `group/subgroup/note`. Together with the host it is
    `CI_REGISTRY_IMAGE`, which is where the pipeline pushes: `<host>/<path>/server`,
    `<host>/<path>/plugin-mail`, and so on.
  EOT
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9._/-]*[a-z0-9]$", var.gitlab_project_path))
    error_message = "gitlab_project_path is a registry path: lowercase, no scheme, no leading or trailing slash — e.g. \"group/note\"."
  }
}

variable "image_path_prefix" {
  description = <<-EOT
    An extra path segment between the project and the image name, for a project whose registry holds
    more than this application. Empty by default, which is what the pipeline pushes to.

    It has to match what was pushed. A wrong value is a plan that fails naming the image it could not
    find, which is the good failure — the digest is resolved before anything is deployed.
  EOT
  type        = string
  default     = ""
}

variable "gitlab_registry_username" {
  description = <<-EOT
    Who pulls. A **deploy token** is the right thing here (Settings → Repository → Deploy tokens,
    scope `read_registry`): it is scoped to the registry, to one project, and can be given an expiry,
    where a personal token carries its owner's whole account into the cluster's pull secret.

    This is the token's *username*, which GitLab generates and shows once — not your account name,
    unless you really are using a personal access token.
  EOT
  type        = string
}

variable "gitlab_registry_token" {
  description = <<-EOT
    The token itself. `read_registry` is enough for everything this configuration does: the pods pull
    with it, and the plan resolves each tag to a digest with it.

    It is written into a `kubernetes.io/dockerconfigjson` Secret in the namespace, and it is in the
    OpenTofu state — treat the state as the credential store it is.
  EOT
  type        = string
  sensitive   = true
}

# ---------------------------------------------------------------------------------------------
# Images
# ---------------------------------------------------------------------------------------------

variable "image_tag" {
  description = <<-EOT
    The release to deploy: the tag a pipeline published, `v1.0.0`.

    There is no default and no "current tree" any more. An apply used to build the working tree and
    push it, which meant the answer to "what is running" was a hash of a diff; it is now the tag
    somebody chose to release, and the registry keeps the last two of them (`.gitlab-ci.yml`), so
    rolling back is naming the other one.

    A tag must never be re-pushed under the same name. This configuration survives it anyway —
    it deploys the resolved digest, so a moved tag is a changed pod template rather than a node
    quietly serving what it already had — but the two releases then have one name in the registry
    and no way to tell them apart.
  EOT
  type        = string

  validation {
    condition     = var.image_tag != ""
    error_message = "image_tag is the release to deploy — the tag the pipeline pushed, e.g. \"v1.0.0\"."
  }
}

variable "pin_digests" {
  description = <<-EOT
    Resolve every tag to a digest at plan time and deploy that. On, and worth leaving on.

    What it buys: the kubelet never has to decide whether its cached copy of a tag is current, and
    the plan fails naming an image that was not published rather than the cluster failing to pull it
    twenty minutes later. What it costs: a plan reaches the registry, so a plan without network
    access to it does not work.

    Off deploys `<image>:<image_tag>` and leaves the rest to the kubelet — which is the arrangement
    where pushing over a tag a node has already pulled changes nothing at all.
  EOT
  type        = bool
  default     = true
}

# ---------------------------------------------------------------------------------------------
# The application
# ---------------------------------------------------------------------------------------------

variable "public_host" {
  description = <<-EOT
    Hostname the shell and the API are served on. They share one origin: the client's CSP is
    connect-src 'self' (D4), so the API cannot live anywhere else.

    An IPv4 address is accepted, for an instance that has no DNS name yet. The Gateway API refuses an
    address as a listener or route `hostname`, so for one the listeners and routes carry no hostname
    and match any Host, and a certificate issued through `tls_cluster_issuer` names it as an IP SAN.
  EOT
  type        = string
  default     = "note.localhost"
}

variable "gateway_class_name" {
  description = "GatewayClass the Gateway asks for. k3s/k3d ship Traefik, which is a Gateway API implementation once its Gateway provider is switched on — see the README. `envoy-gateway`, `nginx` and `cilium` are the other common answers."
  type        = string
  default     = "traefik"
}

variable "create_gateway" {
  description = "Whether to create the Gateway. False attaches the HTTPRoutes to one somebody else owns — a shared cluster gateway, usually — which then has to allow routes from this namespace and to have a listener on the hostname below."
  type        = bool
  default     = true
}

variable "gateway_name" {
  description = "Name of the Gateway the routes attach to. Created here when create_gateway is true."
  type        = string
  default     = "note"
}

variable "gateway_namespace" {
  description = "Namespace of that Gateway. Empty means this deployment's own namespace, which is the only possibility when it is created here."
  type        = string
  default     = ""
}

variable "gateway_http_port" {
  description = <<-EOT
    Port of the Gateway's HTTP listener.

    80 is the answer everywhere except one place that matters: **k3s and k3d's bundled Traefik must
    be given 8000 and 8443.** Traefik matches a listener to an entryPoint by port, and its chart runs
    the entryPoints on 8000/8443 with the LoadBalancer publishing 80/443 in front of them — so a
    listener on 80 is refused with `PortUnavailable: no matching entryPoint for port 80`, the Gateway
    never reaches Accepted, and nothing is served. It says so in
    `kubectl -n note get gateway note -o yaml`, which is the first place to look when an apply
    succeeds and the host does not answer.
  EOT
  type        = number
  default     = 80
}

variable "gateway_https_port" {
  description = "Port of the Gateway's HTTPS listener; only created when tls_secret_name is set. See gateway_http_port — on k3s/k3d's Traefik this is 8443."
  type        = number
  default     = 443
}

variable "tls_secret_name" {
  description = "Existing TLS Secret for the host, in the Gateway's namespace. Empty serves plain HTTP, which is fine locally and not fine anywhere else — the refresh cookie is Secure-flagged over HTTPS. Setting it also adds a 308 from the HTTP listener."
  type        = string
  default     = ""
}

variable "tls_cluster_issuer" {
  description = "A cert-manager ClusterIssuer to issue tls_secret_name from. Empty means the Secret already exists and is somebody else's to renew. Set, a Certificate is created for public_host — a DNS name, or an IP SAN when public_host is an address."
  type        = string
  default     = ""
}

variable "tls_ca_secret_name" {
  description = <<-EOT
    A CA Secret (`tls.crt`/`tls.key`) in the Gateway's namespace to issue tls_secret_name from, through
    a namespaced cert-manager Issuer. Takes the place of tls_cluster_issuer.

    Made by `scripts/constrained-ca.sh`, which gives the CA a critical nameConstraints extension
    permitting only this instance's names. That is what makes it reasonable to ask people to trust it:
    a shared cluster CA, once trusted, can vouch for any site at all, where this one cannot vouch for
    anything but the instance, whoever holds its key.
  EOT
  type        = string
  default     = ""

  validation {
    condition     = var.tls_ca_secret_name == "" || var.tls_cluster_issuer == ""
    error_message = "Set tls_ca_secret_name or tls_cluster_issuer, not both: they are two answers to where the certificate comes from."
  }
}

variable "gateway_load_balancer_ip" {
  description = <<-EOT
    The address the Gateway's LoadBalancer Service asks MetalLB for. Empty lets the load balancer
    choose, which on a pool with `autoAssign: false` means an address from some other pool.

    **The plan refuses an address anything else already holds** — another Service's load balancer
    address, a `loadBalancerIPs` annotation, `spec.loadBalancerIP` or `externalIPs` — and refuses the
    host the kubeconfig reaches the API server at. On a cluster whose API server is itself published
    as a LoadBalancer Service from the same small pool, the two are one typo apart, and the typo takes
    the control plane off the network.
  EOT
  type        = string
  default     = ""

  validation {
    condition     = var.gateway_load_balancer_ip == "" || can(cidrhost("${var.gateway_load_balancer_ip}/32", 0))
    error_message = "gateway_load_balancer_ip must be a single IPv4 address, or empty."
  }
}

variable "gateway_address_pool" {
  description = "MetalLB IPAddressPool the Gateway's address comes from (`metallb.universe.tf/address-pool`). Empty leaves it to MetalLB."
  type        = string
  default     = ""
}

variable "gateway_data_plane_replicas" {
  description = "Replicas of the Gateway's own nginx data plane, when the class is NGINX Gateway Fabric. Two is the floor for surviving a node drain."
  type        = number
  default     = 2

  # One replica means the address goes away for as long as it takes to reschedule the pod, because
  # the Service has no endpoint in between — and `externalTrafficPolicy: Local` makes that literal:
  # MetalLB only announces the address from a node that holds a ready endpoint. A Kubernetes upgrade
  # drains every worker in turn, so a single data-plane pod is evicted at some point in every
  # upgrade. That is the outage of 2026-10-02, and it is minutes rather than seconds.
  #
  # The replicas are kept apart by a *required* anti-affinity, which is the half that makes the
  # number mean anything: two pods on one node are one pod as far as a drain is concerned. Required
  # rather than preferred has a ceiling — this cannot exceed the number of schedulable nodes, and a
  # rolling update needs one more node than replicas unless maxSurge is lowered, so on three workers
  # two is right and three would wedge its own rollout.
  #
  # No PodDisruptionBudget to go with it, deliberately. A budget of minAvailable 1 over a
  # single-replica Deployment allows zero disruptions and blocks the drain outright — which is
  # exactly how `note-pg` stopped cluster6's upgrade. A budget here would be safe at two and a trap
  # at one, and this is a variable.
}

variable "public_origin" {
  description = "PUBLIC_ORIGIN for the server: the absolute origin a browser uses. Empty derives it from public_host and whether TLS is configured."
  type        = string
  default     = ""
}

variable "auth_secret" {
  description = "AUTH_SECRET. Signs access tokens; the secret box's key is derived from it when secrets_key is left empty. Rotating it invalidates every session and, unless secrets_key is set, every sealed credential."
  type        = string
  sensitive   = true
}

variable "secrets_key" {
  description = <<-EOT
    SECRETS_KEY: the key the secret box seals plugin credentials with (D3, ADR 0010). Exactly 32
    bytes, base64 — `openssl rand -base64 32`. Empty derives one from AUTH_SECRET, which the server
    supports and which ties the two rotations together: rotate AUTH_SECRET then and every stored
    mailbox password becomes undecryptable.

    This was called `encryption_key` and set `ENCRYPTION_KEY`, which the server reads nowhere. The
    variable exists in its config schema and no code consults it, so every instance that set it was
    still deriving from AUTH_SECRET and had no way to find out.
  EOT
  type        = string
  sensitive   = true
  default     = ""

  # Checked as base64 text rather than by decoding it: 32 random bytes are almost never valid UTF-8,
  # and `base64decode` refuses anything that is not — so the obvious check rejects every correct key.
  # 32 bytes is 44 base64 characters, the last of them padding.
  validation {
    condition     = var.secrets_key == "" || can(regex("^[A-Za-z0-9+/]{43}=$", var.secrets_key))
    error_message = "secrets_key must be 32 bytes, base64-encoded (44 characters): openssl rand -base64 32"
  }
}

variable "seed_admin_email" {
  description = "Email of the first administrator. The seed job is skipped when this is empty."
  type        = string
  default     = ""
}

variable "seed_admin_password" {
  description = "Password for that account. Change it after the first login."
  type        = string
  sensitive   = true
  default     = ""
}

variable "server_replicas" {
  description = "API server replicas. More than one is supported — the WS gateway fans out through Redis — but every replica is also a Loro peer, so raise it deliberately."
  type        = number
  default     = 1
}

# A whole core requested, not 200m. The server is one Node event loop carrying every request, every
# WebSocket and every Loro document, and the request is what the scheduler guarantees under contention:
# at 200m a node that is busy elsewhere throttles that loop to a fifth of a core, and every stall on it
# — a CRDT snapshot, a large JSON reply — lasts five times as long for every connected user at once.
# The limit stays at 2 so libuv's threadpool (zstd, brotli, argon2) has headroom beside the loop.
variable "server_resources" {
  description = "Requests and limits for the API server."
  type = object({
    requests = map(string)
    limits   = map(string)
  })
  default = {
    requests = { cpu = "1000m", memory = "512Mi", "ephemeral-storage" = "256Mi" }
    limits   = { cpu = "2", memory = "2Gi", "ephemeral-storage" = "2Gi" }
  }
}

# ---------------------------------------------------------------------------------------------
# Data services
# ---------------------------------------------------------------------------------------------

variable "postgres_instances" {
  description = "CloudNativePG instances. One is a single point of failure; three is a real cluster."
  type        = number
  default     = 3

  # Three rather than one, and the deciding reason is not availability but **maintenance**. The
  # operator gives its cluster a PodDisruptionBudget, and with a single instance that budget can
  # never be satisfied: the node holding the primary cannot be drained, so a Kubernetes upgrade
  # stops at it and waits for a person. That is how it went on 2026-10-02 — cluster6's upgrade
  # needed the cluster scaled to three by hand before node 5 would drain, and the scaling was
  # operational, so the next `tofu apply` would have taken it back to one and re-armed the trap.
  #
  # Nothing else here has to change for it: the connection URL is read from the secret the operator
  # generates (`data.kubernetes_secret.postgres_app`), which points at the read-write Service, so a
  # failover that moves the primary moves nothing in this config. The cost is the storage, three
  # times `postgres_storage_size`.
}

variable "postgres_storage_size" {
  type    = string
  default = "20Gi"
}

variable "postgres_image" {
  description = "CloudNativePG operand image. Must be a PostgreSQL 17 build with ICU available."
  type        = string
  default     = "ghcr.io/cloudnative-pg/postgresql:17.11"
}

variable "postgres_locale_provider" {
  description = "initdb locale provider. ICU, so that tsvector and GIN behaviour matches development, which initialises its database the same way."
  type        = string
  default     = "icu"
}

variable "postgres_icu_locale" {
  description = <<-EOT
    The ICU locale initdb builds the default collation from. `und` is the root locale.

    Not `und-x-icu`, which is what `pg_database.datlocale` reports and what
    infra/docker-compose.yaml passes: `-x-icu` is the suffix PostgreSQL appends when it *names* an
    ICU collation (`en-US-x-icu`, `de-DE-x-icu`, `und-x-icu`), so passing it back in is a collation
    name where a locale belongs. Alpine's ICU tolerates it — development has run on it for months —
    and the ICU 67 in the CloudNativePG operand image does not:

        initdb: error: locale "x-icu" has unknown language "x-icu"

    which fails the initdb job, leaves the Cluster in "Setting up primary" forever, and makes every
    apply hang on the wait for Postgres rather than report anything. `und` and `und-x-icu` produce
    the same collation — measured, sorting a mixed Latin/accented/numeric set through both gives an
    identical order, where `C` gives a different one.
  EOT
  type        = string
  default     = "und"
}

variable "redis_storage_size" {
  type    = string
  default = "8Gi"
}

variable "rustfs_storage_size" {
  description = "Object storage. Every blob a user uploads lands here."
  type        = string
  default     = "50Gi"
}

variable "rustfs_image" {
  type    = string
  default = "rustfs/rustfs:latest"
}

variable "s3_bucket" {
  type    = string
  default = "note"
}

# Empty generates one (secrets.tf). These used to default to `noteaccess` and `notesecret` — the
# development compose file's values, published in the repository — which is what an instance got
# unless somebody thought to override two variables nothing asked them for.
variable "s3_access_key_id" {
  description = "S3_ACCESS_KEY_ID, and rustfs's root access key. Empty generates one, which is right whenever this deployment hosts its own object storage. Set it to reach storage it does not host."
  type        = string
  sensitive   = true
  default     = ""

  validation {
    condition     = !contains(["noteaccess", "notesecret"], var.s3_access_key_id)
    error_message = "s3_access_key_id is the development value from infra/docker-compose.yaml, which is published in this repository. Leave it empty to generate one."
  }
}

variable "s3_credential_rotation" {
  description = <<-EOT
    Bump this to rotate the *generated* object-storage credentials — any string, "1" to "2" will do.

    It is the `keepers` value on both `random_password` resources and it is part of the checksum
    stamped on every pod that reads them, so one change regenerates the pair **and** restarts rustfs
    and the server together. Those two have to move at the same time: rustfs holds the pair as its
    root credentials and the server as its client credentials, and a Secret read through
    `secretKeyRef` reaches a pod only at start.

    Ignored when s3_access_key_id is set — then the values themselves are the trigger.
  EOT
  type        = string
  default     = "1"
}

variable "s3_secret_access_key" {
  description = "S3_SECRET_ACCESS_KEY, and rustfs's root secret key. Empty generates one. Set it only alongside s3_access_key_id."
  type        = string
  sensitive   = true
  default     = ""

  validation {
    condition     = !contains(["noteaccess", "notesecret"], var.s3_secret_access_key)
    error_message = "s3_secret_access_key is the development value from infra/docker-compose.yaml, which is published in this repository. Leave it empty to generate one."
  }
}

variable "redis_credential_rotation" {
  description = <<-EOT
    Bump this to rotate Redis's generated password — any string, "1" to "2" will do.

    Same arrangement as `s3_credential_rotation`, and for the same reason: it is the `keepers` value
    on `random_password.redis_password` and part of the checksum stamped on every pod that reads
    `note-app`, so one change regenerates the password **and** restarts Redis together with every
    client of it. They have to move together — Redis enforces the password it was started with, and
    a client reads `REDIS_URL` through `secretKeyRef`, which reaches a pod only at start.

    A rotation is a short outage rather than a rolling one: the queues and the fan-out bus are
    unreachable between Redis restarting and the last client having done so. Nothing is lost — the
    append-only file survives and the jobs are durable — but exports and live fan-out pause.
  EOT
  type        = string
  default     = "1"
}

# ---------------------------------------------------------------------------------------------
# The LLM gateway — external, not deployed here.
# ---------------------------------------------------------------------------------------------

variable "bash_program" {
  description = <<-EOT
    The shell that runs `scripts/image-digests.sh`, which every plan needs while `pin_digests` is on.

    `bash` is resolved out of PATH, and on Windows the first match is `C:/windows/system32/bash.exe`
    — the **WSL launcher**: a different machine, with neither `jq` nor `curl` installed, while both
    sit in Git Bash's PATH a metre away. So a plan from PowerShell failed with
    `jq: command not found` while jq was installed and answering (2026-11-25). Pin the interpreter
    here when the applying machine has more than one — on that workstation,
    `bash_program = "C:/Program Files/Git/bin/bash.exe"`.
  EOT
  type        = string
  default     = "bash"
}

variable "llm_provider" {
  description = <<-EOT
    LLM_PROVIDER — who answers the agent. `litellm` is every real deployment, and is the default
    here because this configuration is one.

    The server's own default is `mock`, for a laptop with no GPU and for the end-to-end suite, and
    this deployment never set it: an instance with `llm_base_url` and `llm_api_key` carefully filled
    in answered every chat from the canned mock model, with no error anywhere to say so.
  EOT
  type        = string
  default     = "litellm"

  validation {
    condition     = contains(["mock", "litellm"], var.llm_provider)
    error_message = "llm_provider must be \"mock\" or \"litellm\"."
  }
}

variable "llm_base_url" {
  description = <<-EOT
    The LiteLLM proxy the agent talks to. Reachable from the cluster; nothing in this configuration
    runs it.

    **No default, on purpose** (2026-11-25). There was one, `https://llm.example.org`, and it is
    what the production instance ran on for over a month: `terraform.tfvars` never set this
    variable, so every apply handed `note-server` a hostname that does not exist, and every agent
    turn died at the transport with `getaddrinfo ENOTFOUND` while the gateway itself was healthy and
    the model selector — answered from `LLM_MODELS` without calling the gateway — looked fine.
    Committed configuration here names hosts as `example.org` placeholders, so the default could only
    ever be one, and a placeholder default is indistinguishable from a configured value once it is in
    a Deployment. The address is per-instance: it belongs in the gitignored tfvars beside this
    configuration, and an unset variable now fails the plan rather than the turn.

    **HTTPS on 443, and not `:4000`** (2026-10-20): the institute moved the gateway and the old port
    refuses connections outright. The `:4000` in `.env.example`, in the server's own default and in
    `docker-compose.yaml` is a different gateway — the one the dev stack runs locally, with a `mock`
    model and no GPU. Leave those alone.
  EOT
  type        = string

  validation {
    condition     = can(regex("^https?://[^/]+", var.llm_base_url))
    error_message = "llm_base_url must be a URL with a scheme and a host, e.g. \"https://llm.internal\"."
  }

  # The placeholder ban, and the reason this variable has a second validation at all: a reserved
  # documentation domain resolves nowhere, so deploying one is a guaranteed outage that no health
  # check sees. Only `litellm` consults the URL, so a `mock` deployment may still name anything.
  validation {
    condition     = var.llm_provider != "litellm" || !can(regex("(^|[.])example[.](org|com|net)(:[0-9]+)?/?$", var.llm_base_url))
    error_message = "llm_base_url is the documentation placeholder; set the real gateway in terraform.tfvars."
  }
}

variable "llm_api_key" {
  description = "Virtual key for that proxy."
  type        = string
  sensitive   = true
  default     = ""
}

# ---------------------------------------------------------------------------------------------
# Push notifications to phones (ADR 0211).
# ---------------------------------------------------------------------------------------------

variable "fcm_service_account_file" {
  description = <<-EOT
    Path to the Firebase service account JSON the server sends pushes with, read at plan time and
    put into the `note-app` Secret as FCM_SERVICE_ACCOUNT. Relative to this directory. Wins over
    fcm_service_account when both are set.

    Keep the file out of the repository — `infra/tofu/fcm-service-account.json` is gitignored for
    this. Firebase console → Project settings → Service accounts → Generate new private key. Without
    it the server still accepts device registrations and Settings → Notifications says pushes are
    not available, which is a working instance and not a broken one.
  EOT
  type        = string
  default     = ""
}

variable "fcm_service_account" {
  description = "The same JSON inline (or base64), for a workflow that would rather not have the file on disk. Ignored when fcm_service_account_file is set."
  type        = string
  sensitive   = true
  default     = ""
}

variable "llm_model" {
  description = <<-EOT
    Default model. It has to be one that calls tools — everything the agent does is a tool call, and
    a group that ignores the `tools` array gives a chat that talks and does nothing.

    `qwen-38-27B` is what this deployment runs and what was last measured doing it (2026-10-20).
    `ollama_chat/gpt-oss:20b`, named here until then, is no longer on the gateway at all.
  EOT
  type        = string
  default     = "qwen-38-27B"
}

variable "llm_models" {
  description = "Models offered in the selector, comma-separated. Empty means whatever the server defaults to."
  type        = string
  default     = ""
}

# ---------------------------------------------------------------------------------------------
# Optional workloads
# ---------------------------------------------------------------------------------------------

variable "enable_render_service" {
  description = "The export renderer. It carries a Chromium, so it is the largest image by a wide margin — turn it off if nothing exports."
  type        = bool
  default     = true
}

variable "enabled_plugin_services" {
  description = <<-EOT
    Which plugin backends run. All of them by default: the four that mirror or fetch from an external
    system (mail, rocketchat, mediawiki, literature) do nothing at all until somebody configures an
    account, and the four projection services (table, excalidraw, calendar, hylimo) are what makes
    `GET /api/containers/:id/text` answer for their types — turn one of those off and the agent and
    the search index see a container of that type as its title and nothing else (ADR 0036).

    A name here that is not a key of `local.plugin_services` in main.tf is simply ignored.
  EOT
  type        = list(string)
  default     = ["calendar", "excalidraw", "hylimo", "literature", "mail", "mediawiki", "rocketchat", "table"]

  validation {
    condition = length(setsubtract(
      var.enabled_plugin_services,
      ["calendar", "excalidraw", "hylimo", "literature", "mail", "mediawiki", "rocketchat", "table"]
    )) == 0
    error_message = "enabled_plugin_services may only name backends that exist: calendar, excalidraw, hylimo, literature, mail, mediawiki, rocketchat, table."
  }
}

variable "mediawiki_allowed_hosts" {
  description = <<-EOT
    MEDIAWIKI_ALLOWED_HOSTS — the wikis the mediawiki backend may reach, comma-separated, a leading
    `.` meaning "and its subdomains".

    **Empty allows any host**, which is the service's own default and the opposite of what the
    description here used to claim. The address comes from a container's configuration, so anyone who
    may create a wiki mirror chooses it; naming the wikis is how an instance stops being a fetcher
    for arbitrary URLs.
  EOT
  type        = string
  default     = ""
}

variable "rocketchat_allowed_hosts" {
  description = "ROCKETCHAT_ALLOWED_HOSTS — the chat servers the rocketchat backend may reach, same syntax and the same caveat: empty allows any host."
  type        = string
  default     = ""
}

variable "pod_cidr" {
  description = "RENDER_SERVICE_ALLOWED_IPS — the network the renderer's callbacks may come from (ADR 0006). k3s and k3d use 10.42.0.0/16. The shared secret is the credential; this is the blast radius."
  type        = string
  default     = "10.42.0.0/16"
}

variable "log_level" {
  type    = string
  default = "info"
}

variable "calendar_timezone" {
  description = "CALENDAR_TIMEZONE for the calendar plugin's service."
  type        = string
  default     = "Europe/Berlin"
}

variable "calendar_locale" {
  type    = string
  default = "de-DE"
}

variable "literature_contact" {
  description = "LITERATURE_CONTACT — the mail address the literature service identifies itself with to Crossref and friends, which is what keeps it out of their rate-limited pool."
  type        = string
  default     = ""
}

variable "max_upload_bytes" {
  description = <<-EOT
    MAX_UPLOAD_BYTES — the largest single upload the platform accepts, refused before a ticket is
    issued and counted again while the bytes stream past.

    This replaces `max_upload_size`, which was an nginx-Ingress body-size annotation. Traefik places
    no limit on a request body, so on the cluster this actually runs on that annotation had no effect
    whatever it said; the number that has always decided is the server's own, and now it is set here.
  EOT
  type        = number
  default     = 268435456 # 256 MiB, the server's own default
}

variable "blob_compaction_enabled" {
  description = <<-EOT
    BLOB_COMPACTION_ENABLED — whether this instance stores a file compressed when that is at least
    1% smaller (ADR 0005), both the background sweep and the platform's own writes.

    **Off by default, and the reason is a rolling deploy.** A server built before ADR 0005 reads
    `storage_key` and has never heard of the `encoding` column, so handed a compacted row it answers
    a zstd frame as though it were the PDF — a corrupt download with a 200 on it. A deploy runs both
    versions at once, and `server_replicas = 1` does not avoid it: the new pod starts before the old
    one is retired, and a new pod that never passes its readiness probe leaves the old one serving
    every request while the new one's sweep works through the bucket.

    So the release that introduces this leaves it off, reads the column everywhere, and writes
    nothing compressed. Turn it on in a second apply, once every replica is running that release.
    `docs/runbooks/enable-blob-compression.md` is the procedure, including the one-shot Job that
    compresses what the instance already holds — which the background sweep would otherwise work
    through at 200 blobs every five minutes.

    Turning it off again stops new compaction and undoes none: a compacted row is still served from
    its compressed object, because the read path does not consult this at all. Going back to a
    release that predates the column needs the CLI's `--undo`, not this.
  EOT
  type        = bool
  default     = false
}

variable "trash_retention_days" {
  description = <<-EOT
    TRASH_RETENTION_DAYS — how long a deleted container stays in the trash before the sweep deletes
    it for good (ADR 0123).

    Seven days by default. There is deliberately no "keep it forever": `container.deleted_at` is the
    only soft delete in the schema, and a trash that never empties is a table that grows without
    limit and a set of rows every query has to remember to exclude. The minimum the server accepts is
    one day.

    It is worth choosing rather than inheriting on a deployment where people share folders: a restore
    is available to anyone who could read what was deleted, so the window is also how long a
    collaborator has to undo somebody else's tidying.
  EOT
  type        = number
  default     = 7

  validation {
    condition     = var.trash_retention_days >= 1 && var.trash_retention_days <= 3650
    error_message = "trash_retention_days must be between 1 and 3650. There is no 'never'."
  }
}

variable "block_internal_routes" {
  description = <<-EOT
    Whether the gateway refuses `/api/internal/` outright. It should: the render service reaches
    those routes on the in-cluster Service address, so nothing legitimate arrives through the
    gateway, and the server's own IP allowlist and shared secret are then the backstop rather than
    the only guard.

    It is a route with no backend, which is core Gateway API and needs nothing from the
    implementation — unlike the Traefik ipAllowList it replaces, which on k3s let every external
    request through because klipper-lb hands Traefik the node's own address as the client's.
  EOT
  type        = bool
  default     = true
}

# ---------------------------------------------------------------------------------------------
# Backups (backup.tf)
# ---------------------------------------------------------------------------------------------

variable "enable_backups" {
  description = <<-EOT
    Continuous backup of Postgres (base backups plus archived WAL) and a periodic copy of the blob
    store. On by default: an instance whose backups nobody switched on is the one failure in this
    configuration that is invisible until the day it is not recoverable.

    Turning it off removes the archive destination from the Cluster as well as the schedules, which
    is the only safe way to turn it off — a Postgres left archiving to a bucket nothing maintains
    fills its data volume with WAL it is not allowed to recycle.
  EOT
  type        = bool
  default     = true
}

variable "backup_endpoint_url" {
  description = <<-EOT
    S3 endpoint the backups are written to. Empty means the instance's own rustfs, in `backup_bucket`.

    **What that default is worth, stated plainly:** it protects against everything that goes wrong
    inside the software — a bad migration, a delete nobody meant, a bug that eats a table — and
    against nothing that goes wrong under it, because rustfs is a StatefulSet on the same node with a
    PVC from the same StorageClass. A disk takes the database and its backups together. Point this at
    object storage somewhere else for a deployment where that matters.
  EOT
  type        = string
  default     = ""
}

variable "backup_bucket" {
  description = "Bucket the backups go in. Created automatically only when backup_endpoint_url is empty (this deployment does not own an external store)."
  type        = string
  default     = "note-backups"
}

variable "backup_access_key_id" {
  description = "Credentials for backup_endpoint_url. Empty reuses the instance's own object-storage credentials, which is right only while the destination is its own rustfs."
  type        = string
  sensitive   = true
  default     = ""
}

variable "backup_secret_access_key" {
  description = "See backup_access_key_id."
  type        = string
  sensitive   = true
  default     = ""
}

variable "backup_schedule" {
  description = <<-EOT
    When the Postgres base backup runs. **Six fields, not five** — CloudNativePG uses robfig cron,
    whose leading field is seconds, and a five-field expression is accepted and means something an
    hour away from what it looks like. The default is 02:30 daily.
  EOT
  type        = string
  default     = "0 30 2 * * *"

  validation {
    condition     = length(split(" ", trimspace(var.backup_schedule))) == 6
    error_message = "backup_schedule needs six fields (seconds first): CloudNativePG uses robfig cron, and a five-field expression silently means a different time."
  }
}

variable "rustfs_backup_schedule" {
  description = "When the blob store is copied. Ordinary five-field Kubernetes CronJob syntax — this one is a CronJob, not a CNPG ScheduledBackup. Default 03:30 daily, after the base backup."
  type        = string
  default     = "30 3 * * *"

  validation {
    condition     = length(split(" ", trimspace(var.rustfs_backup_schedule))) == 5
    error_message = "rustfs_backup_schedule is a Kubernetes CronJob schedule and takes five fields, unlike backup_schedule."
  }
}

variable "backup_retention" {
  description = "How long CloudNativePG keeps base backups and the WAL belonging to them. One knob for both, so the archive can never hold a base backup whose WAL has been swept."
  type        = string
  default     = "30d"
}

variable "rclone_image" {
  description = "The image the blob-store copy runs in."
  type        = string
  default     = "rclone/rclone:1.75.2"
}
