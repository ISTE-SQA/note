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

  # Set, or generated. See the resources in secrets.tf for why generating is the default.
  s3_access_key_id     = var.s3_access_key_id != "" ? var.s3_access_key_id : random_password.s3_access_key_id.result
  s3_secret_access_key = var.s3_secret_access_key != "" ? var.s3_secret_access_key : random_password.s3_secret_access_key.result

  # Everything that needs a database: the server itself and the bootstrap jobs.
  data_env = {
    NODE_ENV     = "production"
    LOG_LEVEL    = var.log_level
    DATABASE_URL = local.database_url
    REDIS_URL    = local.redis_url
  }

  # The object store. Shared with the job that provisions the bucket, because a job pointed at a
  # different endpoint or naming a different bucket would report success and provision nothing.
  storage_env = {
    S3_ENDPOINT         = local.s3_endpoint
    S3_BUCKET           = var.s3_bucket
    S3_REGION           = "us-east-1"
    S3_FORCE_PATH_STYLE = "true"
  }

  server_env = merge(local.data_env, local.storage_env, {
    HOST          = "0.0.0.0"
    PORT          = "8080"
    PUBLIC_ORIGIN = local.public_origin

    # One hop, the gateway. Higher and a client could spoof its own address by adding
    # X-Forwarded-For entries, which is what the login rate limit is keyed on.
    TRUST_PROXY_HOPS = "1"

    RENDER_SERVICE_ALLOWED_IPS = var.pod_cidr

    # The ceiling on a single upload, and the only one there is: nothing in front of the server
    # limits a request body (see max_upload_bytes).
    MAX_UPLOAD_BYTES = tostring(var.max_upload_bytes)

    # LLM_PROVIDER is the one that decides whether any of the rest is consulted. Its own default is
    # `mock`, so leaving it out — which this did — meant a deployment with a gateway URL, a key and a
    # model answering every chat from the canned model instead.
    LLM_PROVIDER = var.llm_provider
    LLM_BASE_URL = var.llm_base_url
    LLM_MODEL    = var.llm_model

    # Deliberately not here: MEDIAWIKI_ALLOWED_HOSTS and ROCKETCHAT_ALLOWED_HOSTS. They read as
    # platform policy and are not platform variables — the server's config schema does not declare
    # them, and the process that makes the outbound call is the plugin's own service. They are set on
    # those Deployments instead (`local.plugin_service_env`).
    #
    # Deliberately unset: PLUGIN_BOOTSTRAP_URLS. Installing plugins on boot would make the server
    # trust a plugin origin every time it starts, which `plugins:sync` exists precisely to avoid
    # (see packages/server/src/cli/sync-plugins.ts). The sync job below does it once per revision.
  })

  llm_models_env = var.llm_models != "" ? { LLM_MODELS = var.llm_models } : {}

  # Names, not values — these come out of Secrets.
  #
  # SECRETS_KEY, not ENCRYPTION_KEY: `SecretBox` reads the former and the server reads the latter
  # nowhere at all, so the deployment that set ENCRYPTION_KEY was deriving the sealing key from
  # AUTH_SECRET while believing it had separated the two.
  app_secret_keys = concat(
    ["AUTH_SECRET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "RENDER_SERVICE_TOKEN"],
    var.secrets_key != "" ? ["SECRETS_KEY"] : [],
    var.llm_api_key != "" ? ["LLM_API_KEY"] : []
  )
}
