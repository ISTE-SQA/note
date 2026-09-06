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
    The release to deploy: the tag a pipeline published, `v0.4.1`.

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
    error_message = "image_tag is the release to deploy — the tag the pipeline pushed, e.g. \"v0.4.1\"."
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
  description = "Hostname the shell and the API are served on. They share one origin: the client's CSP is connect-src 'self' (D4), so the API cannot live anywhere else."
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

variable "server_resources" {
  description = "Requests and limits for the API server."
  type = object({
    requests = map(string)
    limits   = map(string)
  })
  default = {
    requests = { cpu = "200m", memory = "512Mi", "ephemeral-storage" = "256Mi" }
    limits   = { cpu = "2", memory = "2Gi", "ephemeral-storage" = "2Gi" }
  }
}

# ---------------------------------------------------------------------------------------------
# Data services
# ---------------------------------------------------------------------------------------------

variable "postgres_instances" {
  description = "CloudNativePG instances. One is a single point of failure; three is a real cluster."
  type        = number
  default     = 1
}

variable "postgres_storage_size" {
  type    = string
  default = "20Gi"
}

variable "postgres_image" {
  description = "CloudNativePG operand image. Must be a PostgreSQL 17 build with ICU available."
  type        = string
  default     = "ghcr.io/cloudnative-pg/postgresql:17.6"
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

# ---------------------------------------------------------------------------------------------
# The LLM gateway — external, not deployed here.
# ---------------------------------------------------------------------------------------------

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
  description = "The LiteLLM proxy the agent talks to. Reachable from the cluster; nothing in this configuration runs it."
  type        = string
  default     = "http://llm.example.org:4000"
}

variable "llm_api_key" {
  description = "Virtual key for that proxy."
  type        = string
  sensitive   = true
  default     = ""
}

variable "llm_model" {
  description = "Default model. `qwen-35-122B` and `ollama_chat/gpt-oss:20b` are the two that were measured to do multi-round tool calling (litellm-dgx-findings.md)."
  type        = string
  default     = "qwen-35-122B"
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
# Variables that were renamed. Kept, and only so that an out-of-date tfvars file fails loudly:
# OpenTofu answers an assignment to a variable that does not exist with a warning, then applies the
# defaults — which for `ingress_host` would mean quietly serving an instance on `note.localhost`.
# Delete this block once no tfvars file in use still mentions them.
# ---------------------------------------------------------------------------------------------

variable "ingress_host" {
  description = "Removed — renamed to public_host."
  type        = string
  default     = ""

  validation {
    condition     = var.ingress_host == ""
    error_message = "ingress_host is now public_host (the Ingress became a Gateway; see infra/tofu/gateway.tf)."
  }
}

variable "ingress_class_name" {
  description = "Removed — renamed to gateway_class_name."
  type        = string
  default     = ""

  validation {
    condition     = var.ingress_class_name == ""
    error_message = "ingress_class_name is now gateway_class_name, and names a GatewayClass rather than an IngressClass."
  }
}

variable "ingress_tls_secret_name" {
  description = "Removed — renamed to tls_secret_name."
  type        = string
  default     = ""

  validation {
    condition     = var.ingress_tls_secret_name == ""
    error_message = "ingress_tls_secret_name is now tls_secret_name."
  }
}

# ---------------------------------------------------------------------------------------------
# Removed
#
# The registry used to be a Deployment in the cluster that an apply pushed to, and every one of
# these described some part of running it. They are declared so that a `terraform.tfvars` written
# for that arrangement fails by name: a value for an undeclared variable is a *warning*, and the
# apply that follows it would quietly deploy something else entirely.
# ---------------------------------------------------------------------------------------------

variable "registry_push_address" {
  description = "Removed — images are pulled from the GitLab project's registry, which nothing here pushes to. See gitlab_registry_host."
  type        = string
  default     = ""

  validation {
    condition     = var.registry_push_address == ""
    error_message = "registry_push_address is gone: the images are built and pushed by .gitlab-ci.yml. Set gitlab_registry_host and gitlab_project_path."
  }
}

variable "registry_pull_address" {
  description = "Removed — see gitlab_registry_host and gitlab_project_path."
  type        = string
  default     = ""

  validation {
    condition     = var.registry_pull_address == ""
    error_message = "registry_pull_address is now gitlab_registry_host plus gitlab_project_path, which together are CI_REGISTRY_IMAGE."
  }
}

variable "registry_node_port" {
  description = "Removed — there is no registry in the cluster to expose."
  type        = number
  default     = 0

  validation {
    condition     = var.registry_node_port == 0
    error_message = "registry_node_port is gone with the in-cluster registry."
  }
}

variable "registry_expose" {
  description = "Removed — there is no registry in the cluster to expose."
  type        = string
  default     = ""

  validation {
    condition     = var.registry_expose == ""
    error_message = "registry_expose is gone with the in-cluster registry."
  }
}

variable "registry_username" {
  description = "Removed — renamed to gitlab_registry_username, and it means a deploy token's user rather than an htpasswd entry."
  type        = string
  default     = ""

  validation {
    condition     = var.registry_username == ""
    error_message = "registry_username is now gitlab_registry_username: the username of a deploy token with read_registry, not the htpasswd user this configuration used to invent."
  }
}

variable "registry_password" {
  description = "Removed — renamed to gitlab_registry_token."
  type        = string
  sensitive   = true
  default     = ""

  validation {
    condition     = var.registry_password == ""
    error_message = "registry_password is now gitlab_registry_token, which is a GitLab deploy token rather than a password this configuration chose."
  }
}

variable "registry_password_bcrypt" {
  description = "Removed — nothing here runs a registry, so nothing needs an htpasswd file."
  type        = string
  sensitive   = true
  default     = ""

  validation {
    condition     = var.registry_password_bcrypt == ""
    error_message = "registry_password_bcrypt is gone with the in-cluster registry's htpasswd file."
  }
}

variable "registry_insecure" {
  description = "Removed — the GitLab registry speaks TLS, and the plain-HTTP arrangement this allowed is gone."
  type        = bool
  default     = false

  validation {
    condition     = var.registry_insecure == false
    error_message = "registry_insecure is gone: the registry is GitLab's and speaks HTTPS, so no registries.yaml mirror block is needed on the nodes either."
  }
}

variable "registry_storage_size" {
  description = "Removed — the blob store is GitLab's."
  type        = string
  default     = ""

  validation {
    condition     = var.registry_storage_size == ""
    error_message = "registry_storage_size is gone with the in-cluster registry's PVC. What bounds the registry now is .gitlab-ci.yml's cleanup job, which keeps the two latest releases."
  }
}

variable "image_prefix" {
  description = "Removed — the repository prefix is the GitLab project's path. See image_path_prefix for an extra segment under it."
  type        = string
  default     = ""

  validation {
    condition     = var.image_prefix == ""
    error_message = "image_prefix is gone: images live at <gitlab_registry_host>/<gitlab_project_path>/<name>. image_path_prefix adds a segment between the two if a project holds more than this application."
  }
}

variable "build_images" {
  description = "Removed — an apply no longer builds. The pipeline does, or infra/tofu/scripts/publish-images.sh does by hand."
  type        = bool
  default     = false

  validation {
    condition     = var.build_images == false
    error_message = "build_images is gone. Images come from a release pipeline; to publish one by hand, run infra/tofu/scripts/publish-images.sh and deploy the tag it prints."
  }
}

variable "image_revision" {
  description = "Removed — renamed to image_tag, which is a release tag rather than a hash of the working tree."
  type        = string
  default     = ""

  validation {
    condition     = var.image_revision == ""
    error_message = "image_revision is now image_tag, and it names a release the pipeline published (e.g. \"v0.4.1\") rather than a revision of a working tree nothing builds any more."
  }
}

variable "repo_root" {
  description = "Removed — an apply has no build context, because it does no build."
  type        = string
  default     = ""

  validation {
    condition     = var.repo_root == ""
    error_message = "repo_root is gone: nothing here builds, so there is no Docker build context. publish-images.sh takes the repository root as an argument instead."
  }
}

variable "max_upload_size" {
  description = "Removed — replaced by max_upload_bytes, a number, enforced by the server."
  type        = string
  default     = ""

  validation {
    condition     = var.max_upload_size == ""
    error_message = "max_upload_size is now max_upload_bytes, a number of bytes: the proxy annotation it set never reached Traefik, the server's own limit is what applies."
  }
}

variable "encryption_key" {
  description = "Removed — renamed to secrets_key, and it now sets the variable the server actually reads."
  type        = string
  sensitive   = true
  default     = ""

  validation {
    condition     = var.encryption_key == ""
    error_message = "encryption_key is now secrets_key, and sets SECRETS_KEY rather than ENCRYPTION_KEY, which nothing in the server reads. It must be 32 bytes base64: openssl rand -base64 32."
  }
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
  default     = "rclone/rclone:1.75.0"
}
