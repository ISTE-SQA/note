# The renderer authenticates its internal callbacks with this, and the server verifies them with it —
# one value, two workloads. Generated rather than configured because nothing outside the cluster ever
# needs to know it (unlike the registry deploy token, which GitLab issues and only an operator has).
resource "random_password" "render_service_token" {
  length  = 48
  special = false
}

# rustfs's root credentials, and the server's credentials for it — one pair, read from the same
# Secret by both, and by nothing outside the cluster. Generated for the same reason as the token
# above, and for one more: these two carried `noteaccess` / `notesecret` as their **defaults**, the
# values in `infra/docker-compose.yaml`, while `terraform.tfvars.example` said "everything without a
# default is required" and did not mention them. Nothing prompted for them and nothing complained, so
# the natural path through this configuration was a deployment whose object storage had the
# credentials that are published in the repository.
#
# `s3_access_key_id` and `s3_secret_access_key` are still there and still win when set — an instance
# pointed at object storage it does not host has credentials rather than generating them.
resource "random_password" "s3_access_key_id" {
  length  = 24
  special = false
  keepers = { rotation = var.s3_credential_rotation }
}

resource "random_password" "s3_secret_access_key" {
  length  = 48
  special = false
  keepers = { rotation = var.s3_credential_rotation }
}

locals {
  # A fingerprint of the credential material in `note-app`, stamped onto every pod template that
  # reads it, so that changing a credential actually restarts the things holding it.
  #
  # **This did not matter until the credentials could change.** Every pod template was annotated with
  # `note/revision` alone — the image revision — which is the right trigger while a secret's contents
  # come from `terraform.tfvars` and a hard-coded default and therefore never move. Generating the
  # object-storage credentials (below) made them able to move, and a secret referenced by
  # `secretKeyRef` is read **into the environment at pod start**: updating it changes nothing that is
  # already running, and Kubernetes restarts nothing on your behalf.
  #
  # What that would have looked like is worth spelling out, because it is silent in the direction
  # that hurts. rustfs holds this pair as its *root* credentials and the server holds it as its
  # client credentials, so both would keep working on the old value indefinitely — while
  # `kubernetes_secret.backup` is a different Secret, mounted fresh by CloudNativePG's archiver, which
  # would therefore present the **new** credentials to a rustfs still enforcing the old ones. Every
  # WAL archive fails, Postgres may not recycle a segment it has not archived, and `pg_wal` fills the
  # data volume until the database stops. Switching backups on and rotating a credential in one apply
  # is the ordinary thing to do, and it was an outage on a timer.
  #
  # **Hashed from the configuration, not from `kubernetes_secret.app.data`**, which is the obvious
  # spelling and does not work. A generated password is unknown until apply, so a checksum over the
  # Secret is unknown at plan time — and `kubernetes_stateful_set` answers an unknown
  # `spec.template.metadata.annotations` with **no diff at all**, silently, where the Deployments
  # beside it show `-> (known after apply)` and update correctly. So rustfs, the one workload that
  # most needs to restart, would have been the one workload that did not. Measured on 2026-09-05: the
  # same annotation with a literal value diffs; with an unknown it vanishes from the plan.
  #
  # Everything below is a variable, so the value is known while planning. The generated credentials
  # are covered by `s3_credential_rotation`, which is what `random_password` keys its `keepers` on —
  # so the rotation lever and the restart trigger are the same lever, and cannot disagree.
  app_secret_checksum = nonsensitive(sha256(jsonencode({
    auth_secret            = var.auth_secret
    secrets_key            = var.secrets_key
    llm_api_key            = var.llm_api_key
    seed_admin_email       = var.seed_admin_email
    seed_admin_password    = var.seed_admin_password
    s3_access_key_id       = var.s3_access_key_id
    s3_secret_access_key   = var.s3_secret_access_key
    s3_credential_rotation = var.s3_credential_rotation
  })))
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
      S3_ACCESS_KEY_ID     = local.s3_access_key_id
      S3_SECRET_ACCESS_KEY = local.s3_secret_access_key
      RENDER_SERVICE_TOKEN = random_password.render_service_token.result
    },
    # Left out entirely rather than set empty: the server's own rule is that an absent SECRETS_KEY
    # means "derive one from AUTH_SECRET", and an empty string would take the same path by accident
    # rather than by decision.
    var.secrets_key != "" ? { SECRETS_KEY = var.secrets_key } : {},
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
# `ignore_changes` is what makes that arrangement survive: without it, the next apply would see the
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
