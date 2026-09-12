# ---------------------------------------------------------------------------------------------
# PostgreSQL, through the CloudNativePG operator.
#
# The operator itself is not installed here — it is a cluster-wide component with its own CRDs and
# webhooks, and installing it per application is how you end up with two of them fighting. See the
# README for the one command that installs it.
#
# The ICU collation is not decoration. Development initialises its database with
# `--locale-provider=icu`, and full-text search behaviour — which tsvector produces, how GIN orders —
# follows the collation. A production database initialised with the libc provider would sort and
# match differently from every database the tests ever ran against. The locale itself is `und` and
# the reason it is not `und-x-icu` is on `postgres_icu_locale` in variables.tf.
# ---------------------------------------------------------------------------------------------

resource "kubectl_manifest" "postgres" {
  yaml_body = yamlencode({
    apiVersion = "postgresql.cnpg.io/v1"
    kind       = "Cluster"
    metadata = {
      name      = "note-pg"
      namespace = local.namespace
      labels    = local.labels
    }
    spec = merge({
      instances = var.postgres_instances
      imageName = var.postgres_image

      bootstrap = {
        initdb = {
          database       = "note"
          owner          = "note"
          encoding       = "UTF8"
          localeProvider = var.postgres_locale_provider
          icuLocale      = var.postgres_icu_locale
        }
      }

      storage = merge(
        { size = var.postgres_storage_size },
        var.storage_class_name != "" ? { storageClass = var.storage_class_name } : {}
      )

      postgresql = {
        parameters = {
          # The CRDT update log is append-heavy and read in bulk on document open.
          max_connections = "200"
        }
      }

      enableSuperuserAccess = false
    }, local.postgres_backup_spec)
  })

  wait_for_rollout = false

  # The bucket has to exist before Postgres starts archiving into it, or every WAL archive fails and
  # the segments pile up on the data volume until it is full — which is the standard way a database
  # with backups switched on dies of them. See backup.tf.
  depends_on = [kubernetes_job_v1.ensure_backup_bucket]
}

# The operator generates this: username, password, dbname, and a ready-made `uri` pointing at the
# read-write service. Reading it rather than composing a URL means a failover that moves the primary
# does not need anything here to change.
data "kubernetes_secret" "postgres_app" {
  metadata {
    name      = "note-pg-app"
    namespace = local.namespace
  }

  depends_on = [terraform_data.postgres_ready]
}

# CNPG creates the app secret partway through bootstrapping, so reading it immediately after applying
# the Cluster finds nothing. This waits for the operator to report the cluster healthy.
resource "terraform_data" "postgres_ready" {
  triggers_replace = {
    cluster = "note-pg"
  }

  provisioner "local-exec" {
    interpreter = ["bash", "-c"]
    command     = <<-EOT
      set -euo pipefail
      export KUBECONFIG="${pathexpand(var.kubeconfig_path)}"
      ctx=${var.kube_context != "" ? "--context=${var.kube_context}" : ""}

      echo "waiting for the CloudNativePG cluster to be ready..."
      for attempt in $(seq 1 120); do
        phase=$(kubectl $ctx -n ${local.namespace} get cluster.postgresql.cnpg.io note-pg \
          -o jsonpath='{.status.phase}' 2>/dev/null || true)
        if [ "$phase" = "Cluster in healthy state" ]; then
          echo "postgres ready"
          exit 0
        fi
        sleep 5
      done
      echo "postgres did not become ready within 10 minutes (last phase: $${phase:-unknown})" >&2
      exit 1
    EOT
  }

  depends_on = [kubectl_manifest.postgres]
}

# ---------------------------------------------------------------------------------------------
# Redis — the WebSocket fan-out bus and the BullMQ queues.
# ---------------------------------------------------------------------------------------------

resource "kubernetes_stateful_set" "redis" {
  metadata {
    name      = "note-redis"
    namespace = local.namespace
    labels    = merge(local.labels, { "app.kubernetes.io/name" = "redis" })
  }

  spec {
    service_name = "note-redis"
    replicas     = 1

    selector {
      match_labels = { "app.kubernetes.io/name" = "redis" }
    }

    template {
      metadata {
        labels = merge(local.labels, { "app.kubernetes.io/name" = "redis" })
        # Redis enforces the password it was *started* with, and every client reads REDIS_URL through
        # a `secretKeyRef`, which reaches a pod only at start. So a rotation has to restart both
        # sides, and this is what restarts this side. Same annotation and same reasoning as rustfs
        # below; see secrets.tf. Not `note/revision` — this is a published image, not one built from
        # this tree.
        annotations = { "note/secrets" = local.app_secret_checksum }
      }

      spec {
        security_context {
          fs_group = 999
        }

        container {
          name  = "redis"
          image = "redis:8-alpine"

          # `sh -c` rather than a plain argv, because `--requirepass` has to name the password and
          # the password must not be a literal in the pod template. The shell expands the variable
          # the kubelet put in the environment out of `note-app`, and `exec` keeps redis as PID 1 so
          # it still receives SIGTERM directly.
          #
          # It does not end up in `/proc/1/cmdline` either: redis-server rewrites its own argv to
          # `redis-server *:6379` at startup, which was checked on redis:8-alpine on 2026-09-07
          # rather than assumed.
          #
          # `--appendonly yes` is the same flag development uses. The queues are durable work, not a
          # cache: a render job lost to a restart is an export that never arrives and never reports a
          # failure either.
          command = [
            "sh",
            "-c",
            "exec redis-server --appendonly yes --dir /data --requirepass \"$REDIS_PASSWORD\""
          ]

          env {
            name = "REDIS_PASSWORD"
            value_from {
              secret_key_ref {
                name = kubernetes_secret.app.metadata[0].name
                key  = "REDIS_PASSWORD"
              }
            }
          }

          # The probes below are `redis-cli ping`, and an authenticated Redis answers an
          # unauthenticated PING with `NOAUTH Authentication required.` — a non-zero exit, so the pod
          # would never become ready and the StatefulSet rollout would simply never finish. This is
          # what stops that, and it is deliberately `REDISCLI_AUTH` rather than `redis-cli -a`: the
          # environment variable is the one form that puts nothing on a command line and raises no
          # "using a password on the command line may not be safe" warning. An exec probe runs with
          # the container's environment, so the probe commands themselves need no change.
          env {
            name = "REDISCLI_AUTH"
            value_from {
              secret_key_ref {
                name = kubernetes_secret.app.metadata[0].name
                key  = "REDIS_PASSWORD"
              }
            }
          }

          port {
            name           = "redis"
            container_port = 6379
          }

          volume_mount {
            name       = "data"
            mount_path = "/data"
          }

          liveness_probe {
            exec { command = ["redis-cli", "ping"] }
            initial_delay_seconds = 10
            period_seconds        = 20
          }
          readiness_probe {
            exec { command = ["redis-cli", "ping"] }
            initial_delay_seconds = 2
            period_seconds        = 5
          }

          resources {
            requests = { cpu = "50m", memory = "128Mi", "ephemeral-storage" = "64Mi" }
            limits   = { cpu = "1", memory = "1Gi", "ephemeral-storage" = "512Mi" }
          }
        }
      }
    }

    volume_claim_template {
      metadata {
        name = "data"
      }
      spec {
        access_modes       = ["ReadWriteOnce"]
        storage_class_name = var.storage_class_name != "" ? var.storage_class_name : null
        resources {
          requests = { storage = var.redis_storage_size }
        }
      }
    }
  }

  wait_for_rollout = true
}

resource "kubernetes_service" "redis" {
  metadata {
    name      = "note-redis"
    namespace = local.namespace
    labels    = merge(local.labels, { "app.kubernetes.io/name" = "redis" })
  }

  spec {
    selector   = { "app.kubernetes.io/name" = "redis" }
    cluster_ip = "None"

    port {
      name        = "redis"
      port        = 6379
      target_port = 6379
    }
  }
}

# ---------------------------------------------------------------------------------------------
# rustfs — S3-compatible object storage (D). The platform is its only client; no browser ever holds
# these credentials, it gets presigned URLs issued after an ACL check (ADR 0007).
# ---------------------------------------------------------------------------------------------

resource "kubernetes_stateful_set" "rustfs" {
  metadata {
    name      = "note-rustfs"
    namespace = local.namespace
    labels    = merge(local.labels, { "app.kubernetes.io/name" = "rustfs" })
  }

  spec {
    service_name = "note-rustfs"
    replicas     = 1

    selector {
      match_labels = { "app.kubernetes.io/name" = "rustfs" }
    }

    template {
      metadata {
        labels = merge(local.labels, { "app.kubernetes.io/name" = "rustfs" })
        # rustfs takes this pair as its *root* credentials, out of note-app, into its environment at
        # start. Without this annotation a rotation left it enforcing the old pair for ever while
        # everything else moved on. See secrets.tf.
        # Deliberately *not* `note/revision` like the Deployments beside it: rustfs runs a published
        # image rather than one built from this tree, so keying it on the source revision would bounce
        # the object store on every code change for no reason. Credentials are the only thing here
        # that should restart it.
        annotations = { "note/secrets" = local.app_secret_checksum }
      }

      spec {
        # The image runs as `rustfs`, uid/gid 10001 (read off `rustfs/rustfs@sha256:97171b3d…` with
        # `id`), and a freshly provisioned volume is root-owned on any StorageClass that does not hand
        # out world-writable directories. k3s's local-path does, which is why this never showed there;
        # on vSphere CSI the pod died at start with `Io error: Permission denied (os error 13)` and
        # every upload behind it would have been a 500.
        security_context {
          fs_group = 10001
        }

        container {
          name  = "rustfs"
          image = var.rustfs_image

          port {
            name           = "s3"
            container_port = 9000
          }

          env {
            name  = "RUSTFS_ADDRESS"
            value = ":9000"
          }
          env {
            name = "RUSTFS_ACCESS_KEY"
            value_from {
              secret_key_ref {
                name = kubernetes_secret.app.metadata[0].name
                key  = "S3_ACCESS_KEY_ID"
              }
            }
          }
          env {
            name = "RUSTFS_SECRET_KEY"
            value_from {
              secret_key_ref {
                name = kubernetes_secret.app.metadata[0].name
                key  = "S3_SECRET_ACCESS_KEY"
              }
            }
          }

          volume_mount {
            name       = "data"
            mount_path = "/data"
          }

          # An unauthenticated request to the S3 API answers 403, which `curl -f` and an httpGet probe
          # both read as a failure — a mistake that had this container reporting unhealthy for three
          # milestones while working perfectly (infra/docker-compose.yaml says so). Ask whether the
          # port answers instead.
          liveness_probe {
            tcp_socket { port = 9000 }
            initial_delay_seconds = 15
            period_seconds        = 20
          }
          readiness_probe {
            tcp_socket { port = 9000 }
            initial_delay_seconds = 5
            period_seconds        = 5
          }

          resources {
            requests = { cpu = "100m", memory = "256Mi", "ephemeral-storage" = "64Mi" }
            limits   = { cpu = "2", memory = "2Gi", "ephemeral-storage" = "1Gi" }
          }
        }
      }
    }

    volume_claim_template {
      metadata {
        name = "data"
      }
      spec {
        access_modes       = ["ReadWriteOnce"]
        storage_class_name = var.storage_class_name != "" ? var.storage_class_name : null
        resources {
          requests = { storage = var.rustfs_storage_size }
        }
      }
    }
  }

  wait_for_rollout = true
}

resource "kubernetes_service" "rustfs" {
  metadata {
    name      = "note-rustfs"
    namespace = local.namespace
    labels    = merge(local.labels, { "app.kubernetes.io/name" = "rustfs" })
  }

  spec {
    selector = { "app.kubernetes.io/name" = "rustfs" }

    port {
      name        = "s3"
      port        = 9000
      target_port = 9000
    }
  }
}
