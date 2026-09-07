# ---------------------------------------------------------------------------------------------
# Backups (PLAN.md M11.3).
#
# Two stores hold everything an instance is, and they are backed up differently because they are
# different shapes:
#
#   - **Postgres** holds the rows *and the CRDT history*. `crdt_update.payload` and
#     `crdt_snapshot.payload` are `bytea` columns, so every document's oplog is inside the database
#     dump — there is no separate CRDT backup to take, and no way for the two to disagree.
#   - **rustfs** holds blob payloads: uploads, export results, avatars. Content-addressed by SHA-256,
#     referenced from `blob` rows, and never rewritten — which is what makes a plain copy of it a
#     correct backup at any moment, with no snapshot needed.
#
# Postgres is continuous (base backup on a schedule, WAL archived between them, so recovery is to
# any point in time). rustfs is a periodic sync, because an append-only content-addressed store does
# not need more.
#
# ## Where they go, and what that does and does not protect
#
# `backup_endpoint_url` defaults to the instance's **own rustfs**, in a second bucket. Say plainly
# what that is worth: it protects against everything that goes wrong *inside* the software — a bad
# migration, a delete nobody meant, a bug that eats a table — and against **nothing** that goes wrong
# under it. rustfs is a StatefulSet on the same node, on a PVC from the same StorageClass, and a node
# or a disk takes the database and its backups together.
#
# That is a real default rather than a placeholder, because the failure this repository has actually
# had is the first kind and because a backup nobody configured is worth nothing at all. For a
# deployment that matters, point `backup_endpoint_url`, `backup_bucket` and the two credentials at
# object storage somewhere else. Nothing else changes.
#
# ## The deprecation this is standing on
#
# `spec.backup.barmanObjectStore` is deprecated in CloudNativePG 1.26+ in favour of the barman-cloud
# **plugin** (CNPG-I), and is scheduled for removal. It is used here because it is what 1.27 — the
# version the README pins and the operator this was verified against — supports without a second
# cluster-wide component and its own cert-manager dependency. When the operator is upgraded past its
# removal, this becomes an `ObjectStore` resource plus a `plugins:` entry on the Cluster; the bucket,
# the credentials and the schedule below all survive that unchanged.
# ---------------------------------------------------------------------------------------------

locals {
  backup_endpoint = var.backup_endpoint_url != "" ? var.backup_endpoint_url : local.s3_endpoint

  # Which credentials the backup store takes. Its own when it has been given some — an external
  # bucket is a different account — and the instance's own rustfs credentials otherwise, since that
  # is the store being written to.
  backup_access_key_id = var.backup_access_key_id != "" ? var.backup_access_key_id : local.s3_access_key_id
  backup_secret_access_key = (
    var.backup_secret_access_key != "" ? var.backup_secret_access_key : local.s3_secret_access_key
  )

  # Spliced into the Cluster in data-services.tf. Empty when backups are off, so the Cluster is
  # exactly what it was before this file existed — and, importantly, so turning them off removes the
  # archiver from the plugin list rather than leaving Postgres archiving into nowhere.
  #
  # **The plugin, not `spec.backup.barmanObjectStore`.** The in-tree integration is deprecated from
  # CloudNativePG 1.26 and the operator says on every apply that it "will be completely removed in
  # CloudNativePG 1.28.0" — which is not a future problem: 1.28 shipped in 2025, 1.30 is current, and
  # 1.27's last patch was 1.27.4 in April 2026. Building on the in-tree field therefore pinned this
  # deployment to an operator line that is out of support and cannot be upgraded, which is a strange
  # place to put the one component whose job is to still work on the worst day.
  #
  # `isWALArchiver` is what makes this plugin the one that owns `archive_command`; exactly one plugin
  # may claim it.
  postgres_backup_spec = var.enable_backups ? {
    plugins = [{
      name          = "barman-cloud.cloudnative-pg.io"
      isWALArchiver = true
      parameters    = { barmanObjectName = kubectl_manifest.object_store[0].name }
    }]
  } : {}
}

# The credentials the archiver and the sync job present, in a Secret of their own rather than reusing
# `note-app`. An external backup store is a different account with different keys, and the day it is
# one, nothing should have to move.
resource "kubernetes_secret" "backup" {
  metadata {
    name      = "note-backup"
    namespace = local.namespace
    labels    = local.labels
  }

  data = {
    ACCESS_KEY_ID     = local.backup_access_key_id
    SECRET_ACCESS_KEY = local.backup_secret_access_key
  }
}

# ---------------------------------------------------------------------------------------------
# The bucket, before anything archives into it.
#
# Not optional and not merely tidy: with `barmanObjectStore` set and the bucket missing, every WAL
# archive command fails, Postgres cannot recycle a segment it has not archived, and `pg_wal` grows on
# the data volume until the volume is full and the database stops. A missing backup bucket is
# therefore not "no backups", it is an outage on a timer — so this runs first and the Cluster depends
# on it.
# ---------------------------------------------------------------------------------------------

resource "kubernetes_job_v1" "ensure_backup_bucket" {
  count = var.enable_backups && var.backup_endpoint_url == "" ? 1 : 0

  metadata {
    name      = "note-ensure-backup-bucket-${local.job_suffix}"
    namespace = local.namespace
    labels    = local.bootstrap_labels
  }

  spec {
    backoff_limit              = 6
    ttl_seconds_after_finished = 3600

    template {
      metadata {
        labels = local.bootstrap_labels
      }

      spec {
        restart_policy = "OnFailure"


        container {
          name  = "ensure-backup-bucket"
          image = var.rclone_image

          # rclone/rclone is one of the two images here that runs as **root** by default — it declares
          # no USER at all — so `runAsNonRoot` needs a uid of its own rather than a restatement of
          # one the image already has. 65532 is the conventional `nonroot` uid and rclone needs no
          # account: with the remotes defined entirely by `RCLONE_CONFIG_*` variables it writes
          # nothing but a `Config file "/.rclone.conf" not found - using defaults` notice.
          #
          # Verified on 2026-09-07 by running `rclone mkdir` and `rclone lsd` against a throwaway
          # rustfs under `--read-only --tmpfs /tmp --user 65532 --cap-drop ALL --security-opt
          # no-new-privileges`: both succeeded.
          security_context {
            run_as_non_root            = true
            run_as_user                = 65532
            run_as_group               = 65532
            allow_privilege_escalation = false
            read_only_root_filesystem  = true
            capabilities { drop = ["ALL"] }
            seccomp_profile { type = "RuntimeDefault" }
          }

          # **Not** `ensure-bucket.js`, which is what the instance's own bucket uses. That CLI runs in
          # the server image and calls `loadConfig()`, which requires `DATABASE_URL` — a value that
          # comes from the secret CloudNativePG writes once the Cluster is healthy. The Cluster now
          # waits for this Job, so reading it here is a cycle, and OpenTofu says so rather than
          # deadlocking. Creating a bucket needs no database, and rclone is already an image this
          # file pulls.
          #
          # `mkdir` on an S3 remote creates the bucket and succeeds on one that is already there, so
          # this is the same no-op-the-second-time that the other bootstrap Jobs are.
          command = ["rclone", "mkdir", "store:$(BUCKET)"]

          env {
            name  = "BUCKET"
            value = var.backup_bucket
          }

          dynamic "env" {
            for_each = {
              RCLONE_CONFIG_STORE_TYPE             = "s3"
              RCLONE_CONFIG_STORE_PROVIDER         = "Other"
              RCLONE_CONFIG_STORE_ENDPOINT         = local.s3_endpoint
              RCLONE_CONFIG_STORE_FORCE_PATH_STYLE = "true"
            }
            content {
              name  = env.key
              value = env.value
            }
          }

          dynamic "env" {
            for_each = {
              RCLONE_CONFIG_STORE_ACCESS_KEY_ID     = "S3_ACCESS_KEY_ID"
              RCLONE_CONFIG_STORE_SECRET_ACCESS_KEY = "S3_SECRET_ACCESS_KEY"
            }
            content {
              name = env.key
              value_from {
                secret_key_ref {
                  name = kubernetes_secret.app.metadata[0].name
                  key  = env.value
                }
              }
            }
          }

          volume_mount {
            name       = "tmp"
            mount_path = "/tmp"
          }
        }

        volume {
          name = "tmp"
          empty_dir {
            size_limit = "64Mi"
          }
        }
      }
    }
  }

  wait_for_completion = true

  timeouts {
    create = "5m"
    update = "5m"
  }
}

# ---------------------------------------------------------------------------------------------
# Where the archive lives, as its own resource.
#
# A direct translation of what `spec.backup.barmanObjectStore` used to hold, with one thing moved:
# **retention belongs to the store now**, not to the Cluster. That is the single non-mechanical part
# of the migration, and leaving it behind on the Cluster is how an archive ends up with no retention
# at all while the configuration still appears to name one.
# ---------------------------------------------------------------------------------------------

resource "kubectl_manifest" "object_store" {
  count = var.enable_backups ? 1 : 0

  yaml_body = yamlencode({
    apiVersion = "barmancloud.cnpg.io/v1"
    kind       = "ObjectStore"
    metadata = {
      name      = "note-backups"
      namespace = local.namespace
      labels    = local.labels
    }
    spec = {
      retentionPolicy = var.backup_retention

      configuration = {
        destinationPath = "s3://${var.backup_bucket}/postgres"
        endpointURL     = local.backup_endpoint

        s3Credentials = {
          accessKeyId = {
            name = kubernetes_secret.backup.metadata[0].name
            key  = "ACCESS_KEY_ID"
          }
          secretAccessKey = {
            name = kubernetes_secret.backup.metadata[0].name
            key  = "SECRET_ACCESS_KEY"
          }
        }

        # gzip rather than the faster snappy: this archive is written once and read on the worst day
        # anybody has, so the axis to optimise is how much of it fits, not how quickly it is made.
        wal  = { compression = "gzip", maxParallel = 2 }
        data = { compression = "gzip", jobs = 1 }
      }
    }
  })

  depends_on = [kubernetes_job_v1.ensure_backup_bucket]
}

# ---------------------------------------------------------------------------------------------
# The base backup, on a schedule. WAL is archived continuously by the Cluster spec above; this is
# what gives that WAL something to replay onto.
# ---------------------------------------------------------------------------------------------

resource "kubectl_manifest" "postgres_scheduled_backup" {
  count = var.enable_backups ? 1 : 0

  yaml_body = yamlencode({
    apiVersion = "postgresql.cnpg.io/v1"
    kind       = "ScheduledBackup"
    metadata = {
      name      = "note-pg-nightly"
      namespace = local.namespace
      labels    = local.labels
    }
    spec = {
      # Six fields, not five. CNPG's schedule is a Kubernetes *robfig* cron expression, which begins
      # with seconds — a five-field expression is accepted by the API and means something an hour
      # away from what whoever wrote it meant.
      schedule = var.backup_schedule

      # A base backup as soon as this exists, rather than at the first scheduled hour. Until one has
      # been taken there is nothing for the archived WAL to replay onto, so the window between
      # switching backups on and the first night is a window with no recovery at all.
      immediate = true

      backupOwnerReference = "self"
      cluster              = { name = "note-pg" }

      # Without these two a ScheduledBackup still defaults to the in-tree method, which no longer
      # exists on this Cluster — the backup fails rather than falling back, and the failure is on the
      # Backup object rather than anywhere anybody watches.
      method              = "plugin"
      pluginConfiguration = { name = "barman-cloud.cloudnative-pg.io" }
    }
  })

  depends_on = [kubectl_manifest.postgres, terraform_data.postgres_ready]
}

# ---------------------------------------------------------------------------------------------
# rustfs, to the same place.
#
# A plain mirror rather than a snapshot, because the store it copies is content-addressed and
# append-only: a blob's key is the SHA-256 of its bytes, so a key that exists has the content it has
# always had, and a copy taken while an upload is in flight is missing that object rather than
# holding half of it. `--delete` is deliberately **not** passed, for the reason in the ADR: a delete
# that reaches the backup is the one thing a backup exists to survive.
# ---------------------------------------------------------------------------------------------

resource "kubernetes_cron_job_v1" "rustfs_backup" {
  count = var.enable_backups ? 1 : 0

  metadata {
    name      = "note-rustfs-backup"
    namespace = local.namespace
    labels    = local.labels
  }

  spec {
    schedule                      = var.rustfs_backup_schedule
    concurrency_policy            = "Forbid"
    successful_jobs_history_limit = 3
    failed_jobs_history_limit     = 3
    # A sync that has not finished in six hours is a sync that is not going to; letting it run means
    # `Forbid` silently skips every later one and the backup quietly stops.
    starting_deadline_seconds = 3600

    job_template {
      metadata {
        labels = local.labels
      }

      spec {
        backoff_limit = 2
        template {
          metadata {
            labels = local.labels
          }

          spec {
            restart_policy = "OnFailure"

            container {
              name  = "sync"
              image = var.rclone_image

              # Same image, same reasoning as the bucket job above.
              security_context {
                run_as_non_root            = true
                run_as_user                = 65532
                run_as_group               = 65532
                allow_privilege_escalation = false
                read_only_root_filesystem  = true
                capabilities { drop = ["ALL"] }
                seccomp_profile { type = "RuntimeDefault" }
              }

              # rclone rather than the AWS CLI: one static binary, an image a tenth the size, and
              # `copy` (as against `sync`) is non-deleting by default, which is the semantics wanted
              # here rather than a flag somebody can drop.
              # Two remotes defined entirely by `RCLONE_CONFIG_<NAME>_<KEY>` environment variables,
              # so no config file is written or mounted and the credentials arrive from Secrets.
              #
              # **Not a connection string**, which is the obvious spelling and does not work here.
              # `:s3,endpoint=http://host:9000,...:bucket` is parsed by splitting on `:`, so the one
              # in `http://` ends the string and rclone reports `Custom endpoint 'http' was not a
              # valid URI` — and, worse, echoes the whole string including `secret_access_key=` into
              # its own error message and into the pod log. Both were observed on 2026-09-05 before
              # this was env vars.
              command = ["rclone", "copy", "src:$(SRC_BUCKET)", "dst:$(DST_BUCKET)/blobs"]
              args    = ["--stats-one-line", "--stats", "1m", "--transfers", "8", "--checkers", "16"]

              env {
                name  = "SRC_BUCKET"
                value = var.s3_bucket
              }
              env {
                name  = "DST_BUCKET"
                value = var.backup_bucket
              }

              dynamic "env" {
                for_each = {
                  RCLONE_CONFIG_SRC_TYPE             = "s3"
                  RCLONE_CONFIG_SRC_PROVIDER         = "Other"
                  RCLONE_CONFIG_SRC_ENDPOINT         = local.s3_endpoint
                  RCLONE_CONFIG_SRC_FORCE_PATH_STYLE = "true"
                  RCLONE_CONFIG_DST_TYPE             = "s3"
                  RCLONE_CONFIG_DST_PROVIDER         = "Other"
                  RCLONE_CONFIG_DST_ENDPOINT         = local.backup_endpoint
                  RCLONE_CONFIG_DST_FORCE_PATH_STYLE = "true"
                }
                content {
                  name  = env.key
                  value = env.value
                }
              }

              env {
                name = "RCLONE_CONFIG_SRC_ACCESS_KEY_ID"
                value_from {
                  secret_key_ref {
                    name = kubernetes_secret.app.metadata[0].name
                    key  = "S3_ACCESS_KEY_ID"
                  }
                }
              }
              env {
                name = "RCLONE_CONFIG_SRC_SECRET_ACCESS_KEY"
                value_from {
                  secret_key_ref {
                    name = kubernetes_secret.app.metadata[0].name
                    key  = "S3_SECRET_ACCESS_KEY"
                  }
                }
              }
              env {
                name = "RCLONE_CONFIG_DST_ACCESS_KEY_ID"
                value_from {
                  secret_key_ref {
                    name = kubernetes_secret.backup.metadata[0].name
                    key  = "ACCESS_KEY_ID"
                  }
                }
              }
              env {
                name = "RCLONE_CONFIG_DST_SECRET_ACCESS_KEY"
                value_from {
                  secret_key_ref {
                    name = kubernetes_secret.backup.metadata[0].name
                    key  = "SECRET_ACCESS_KEY"
                  }
                }
              }

              resources {
                requests = {
                  cpu               = "50m"
                  memory            = "128Mi"
                  ephemeral-storage = "256Mi"
                }
                limits = {
                  memory            = "512Mi"
                  ephemeral-storage = "1Gi"
                }
              }

              # `rclone copy` streams object to object and buffers in memory, but it writes its
              # transfer state under the temp directory, and the root filesystem is read-only.
              volume_mount {
                name       = "tmp"
                mount_path = "/tmp"
              }
            }

            volume {
              name = "tmp"
              empty_dir {
                size_limit = "256Mi"
              }
            }
          }
        }
      }
    }
  }
}
