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
# ---------------------------------------------------------------------------------------------

variable "registry_push_address" {
  description = <<-EOT
    Where the machine running `tofu apply` reaches the registry to push.

    The k3d/k3s default works because a NodePort is bound on the node itself: `localhost:30500`
    resolves to the registry from the build host (through the mapped port) and from containerd on the
    node (through the NodePort) alike, so pushed and pulled references are the same string. On a
    cluster where the registry is behind an Ingress instead, set this and `registry_pull_address` to
    that hostname.
  EOT
  type        = string
  default     = "localhost:30500"
}

variable "registry_pull_address" {
  description = "Where the cluster's container runtime pulls from. Usually identical to registry_push_address."
  type        = string
  default     = "localhost:30500"
}

variable "registry_node_port" {
  description = "NodePort the registry is exposed on. Must match the port in registry_push_address for the k3d/k3s single-address arrangement."
  type        = number
  default     = 30500
}

variable "registry_expose" {
  description = "How the registry is reachable: \"nodeport\" (the default, and what the local k3d setup uses) or \"cluster-ip\" when something outside this configuration fronts it."
  type        = string
  default     = "nodeport"

  validation {
    condition     = contains(["nodeport", "cluster-ip"], var.registry_expose)
    error_message = "registry_expose must be \"nodeport\" or \"cluster-ip\"."
  }
}

variable "registry_username" {
  description = "Registry user. Used for the htpasswd file, for pushes, and for the pods' imagePullSecret."
  type        = string
  default     = "note"
}

variable "registry_password" {
  description = "Registry password. Set it in a tfvars file — it cannot be generated here, see the provider block in versions.tf."
  type        = string
  sensitive   = true
}

variable "registry_password_bcrypt" {
  description = <<-EOT
    The bcrypt hash of registry_password, for the registry's htpasswd file.

    OpenTofu has no bcrypt function, so this is computed once and pasted in:
        htpasswd -nbB note '<password>'
    or, without apache2-utils:
        docker run --rm httpd:2-alpine htpasswd -nbB note '<password>'
    Paste only the part after the colon.
  EOT
  type        = string
  sensitive   = true
}

variable "registry_insecure" {
  description = "True when the registry speaks plain HTTP. The cluster's container runtime must be configured to accept that (see README: registries.yaml)."
  type        = bool
  default     = true
}

variable "registry_storage_size" {
  description = "PVC size for the registry's blob store. Eleven images with shared layers, plus every previous revision until you garbage-collect."
  type        = string
  default     = "20Gi"
}

# ---------------------------------------------------------------------------------------------
# Images
# ---------------------------------------------------------------------------------------------

variable "repo_root" {
  description = "Path to the repository root, which is the Docker build context."
  type        = string
  default     = "../.."
}

variable "image_prefix" {
  description = "Repository prefix inside the registry."
  type        = string
  default     = "note"
}

variable "build_images" {
  description = "Whether `tofu apply` builds and pushes. Turn it off to deploy an already-pushed revision (image_revision must then name one)."
  type        = bool
  default     = true
}

variable "image_revision" {
  description = "Tag to deploy. Empty means the working tree's own revision, computed by scripts/source-revision.sh — which is what makes a rebuilt tree actually get pushed on apply."
  type        = string
  default     = ""
}

# ---------------------------------------------------------------------------------------------
# The application
# ---------------------------------------------------------------------------------------------

variable "ingress_host" {
  description = "Hostname the shell and the API are served on. They share one origin: the client's CSP is connect-src 'self' (D4), so the API cannot live anywhere else."
  type        = string
  default     = "note.localhost"
}

variable "ingress_class_name" {
  description = "IngressClass. k3s/k3d ship Traefik."
  type        = string
  default     = "traefik"
}

variable "ingress_tls_secret_name" {
  description = "Existing TLS Secret for the host. Empty serves plain HTTP, which is fine locally and not fine anywhere else — the refresh cookie is Secure-flagged over HTTPS."
  type        = string
  default     = ""
}

variable "public_origin" {
  description = "PUBLIC_ORIGIN for the server: the absolute origin a browser uses. Empty derives it from ingress_host and whether TLS is configured."
  type        = string
  default     = ""
}

variable "auth_secret" {
  description = "AUTH_SECRET. Signs access tokens; ENCRYPTION_KEY is derived from it when that is left empty. Rotating it invalidates every session and every sealed secret."
  type        = string
  sensitive   = true
}

variable "encryption_key" {
  description = "ENCRYPTION_KEY for the secret box that seals plugin credentials. Empty derives one from AUTH_SECRET, which the server supports and documents the cost of."
  type        = string
  sensitive   = true
  default     = ""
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
  description = "initdb locale provider. ICU with und-x-icu is what infra/docker-compose.yaml uses, so tsvector and GIN behaviour matches development."
  type        = string
  default     = "icu"
}

variable "postgres_icu_locale" {
  type    = string
  default = "und-x-icu"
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

variable "s3_access_key_id" {
  type      = string
  sensitive = true
  default   = "noteaccess"
}

variable "s3_secret_access_key" {
  type      = string
  sensitive = true
  default   = "notesecret"
}

# ---------------------------------------------------------------------------------------------
# The LLM gateway — external, not deployed here.
# ---------------------------------------------------------------------------------------------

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
  description = "Which plugin backends run. All seven by default; the ones that mirror an external system do nothing until a user configures an account."
  type        = list(string)
  default     = ["calendar", "excalidraw", "literature", "mail", "mediawiki", "rocketchat", "table"]
}

variable "mediawiki_allowed_hosts" {
  description = "MEDIAWIKI_ALLOWED_HOSTS — the wikis the server may reach. Empty allows none."
  type        = string
  default     = ""
}

variable "rocketchat_allowed_hosts" {
  description = "ROCKETCHAT_ALLOWED_HOSTS."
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

variable "max_upload_size" {
  description = "Ingress body-size limit. Every blob a user uploads goes through it."
  type        = string
  default     = "512m"
}

variable "block_internal_routes" {
  description = "Whether to add the reverse-proxy rule restricting /api/internal/ to the pod network. The server's IP allowlist already enforces it; the server's own comment asks for both."
  type        = bool
  default     = true
}
