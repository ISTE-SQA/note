# The environment every workload shares, and the pieces each one adds.
#
# Two values here are the ones a Kubernetes deployment gets wrong by default, and both fail in a way
# that looks like something else: the server's HOST and the renderer's RENDER_HEALTH_HOST both
# default to 127.0.0.1, which means the process is up, the logs are clean, and every probe the
# kubelet makes is refused.

locals {
  database_url = data.kubernetes_secret.postgres_app.data["uri"]
  redis_url    = "redis://note-redis.${local.namespace}.svc.cluster.local:6379"
  s3_endpoint  = "http://note-rustfs.${local.namespace}.svc.cluster.local:9000"

  # Everything that needs a database: the server itself and the bootstrap jobs.
  data_env = {
    NODE_ENV     = "production"
    LOG_LEVEL    = var.log_level
    DATABASE_URL = local.database_url
    REDIS_URL    = local.redis_url
  }

  server_env = merge(local.data_env, {
    HOST          = "0.0.0.0"
    PORT          = "8080"
    PUBLIC_ORIGIN = local.public_origin

    S3_ENDPOINT         = local.s3_endpoint
    S3_BUCKET           = var.s3_bucket
    S3_REGION           = "us-east-1"
    S3_FORCE_PATH_STYLE = "true"

    # One hop, the Ingress controller. Higher and a client could spoof its own address by adding
    # X-Forwarded-For entries, which is what the login rate limit is keyed on.
    TRUST_PROXY_HOPS = "1"

    RENDER_SERVICE_ALLOWED_IPS = var.pod_cidr

    LLM_BASE_URL = var.llm_base_url
    LLM_MODEL    = var.llm_model

    MEDIAWIKI_ALLOWED_HOSTS  = var.mediawiki_allowed_hosts
    ROCKETCHAT_ALLOWED_HOSTS = var.rocketchat_allowed_hosts

    # Deliberately unset: PLUGIN_BOOTSTRAP_URLS. Installing plugins on boot would make the server
    # trust a plugin origin every time it starts, which `plugins:sync` exists precisely to avoid
    # (see packages/server/src/cli/sync-plugins.ts). The sync job below does it once per revision.
  })

  llm_models_env = var.llm_models != "" ? { LLM_MODELS = var.llm_models } : {}

  # Names, not values — these come out of Secrets.
  app_secret_keys = concat(
    ["AUTH_SECRET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "RENDER_SERVICE_TOKEN"],
    var.encryption_key != "" ? ["ENCRYPTION_KEY"] : [],
    var.llm_api_key != "" ? ["LLM_API_KEY"] : []
  )
}
