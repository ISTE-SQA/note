# The renderer authenticates its internal callbacks with this, and the server verifies them with it —
# one value, two workloads. Generated rather than configured because nothing outside the cluster ever
# needs to know it (unlike the registry password, which the provider block needs at plan time).
resource "random_password" "render_service_token" {
  length  = 48
  special = false
}

resource "kubernetes_secret" "app" {
  metadata {
    name      = "note-app"
    namespace = local.namespace
    labels    = local.labels
  }

  data = merge(
    {
      AUTH_SECRET          = var.auth_secret
      S3_ACCESS_KEY_ID     = var.s3_access_key_id
      S3_SECRET_ACCESS_KEY = var.s3_secret_access_key
      RENDER_SERVICE_TOKEN = random_password.render_service_token.result
    },
    # Left out entirely rather than set empty: the server's own rule is that an absent ENCRYPTION_KEY
    # means "derive one from AUTH_SECRET", and an empty string would take the same path by accident
    # rather than by decision.
    var.encryption_key != "" ? { ENCRYPTION_KEY = var.encryption_key } : {},
    var.llm_api_key != "" ? { LLM_API_KEY = var.llm_api_key } : {},
    var.seed_admin_email != "" ? {
      SEED_ADMIN_EMAIL    = var.seed_admin_email
      SEED_ADMIN_PASSWORD = var.seed_admin_password
    } : {}
  )
}

# Filled in by the bootstrap job, not by OpenTofu — a service token is minted by the platform and
# shown once, so there is nothing here that could generate it (see infra/docker/bootstrap).
#
# `ignore_changes` is what makes that arrangement survive: without it, the next apply would see seven
# keys it did not put there, remove them, and take every plugin backend down.
resource "kubernetes_secret" "plugin_service_tokens" {
  metadata {
    name      = "note-plugin-service-tokens"
    namespace = local.namespace
    labels    = local.labels
  }

  data = {}

  lifecycle {
    ignore_changes = [data]
  }
}
