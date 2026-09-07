# The five things that have to happen to a Note instance before it is usable, as Jobs.
#
# Job names carry the revision, so each one is a new Job per deployed revision rather than a
# completed Job that Kubernetes would refuse to re-run. That matters most for the plugin sync: a
# plugin bundle content-hashes its entry, so a rebuild that is not followed by a sync leaves the
# registry pointing at `index-<oldhash>.js` — the platform 404s, and every container of that type is
# broken while the sidebar keeps working, which is what makes the symptom so confusing.

locals {
  # A Job name is a DNS-1123 label. The revision is already hex and dashes, but a tag someone passes
  # in by hand need not be.
  job_suffix = substr(replace(lower(local.revision), "/[^a-z0-9]+/", "-"), 0, 24)

  bootstrap_labels = merge(local.labels, { "app.kubernetes.io/component" = "bootstrap" })
}

# ---------------------------------------------------------------------------------------------
# 0. The bucket. The server creates one only in development — a production bucket is provisioned
#    with lifecycle and access rules the application has no business expressing, which is the right
#    call and left nothing provisioning it here. The instance then comes up entirely healthy, every
#    probe green, and fails on the first byte anybody stores:
#
#      NoSuchBucket: The specified bucket does not exist
#
#    as a 500 from inside the S3 SDK, on an upload, an export's result or an avatar — visible in the
#    server's log and nowhere a user or an operator would look. So it happens here, once, first.
# ---------------------------------------------------------------------------------------------

resource "kubernetes_job_v1" "ensure_bucket" {
  metadata {
    name      = "note-ensure-bucket-${local.job_suffix}"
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

        image_pull_secrets {
          name = kubernetes_secret.registry_pull.metadata[0].name
        }

        container {
          name    = "ensure-bucket"
          image   = local.image.server
          command = ["node", "packages/server/dist/cli/ensure-bucket.js"]

          # Every container in this file is the server image, whose `USER node` is uid 1000 — by name,
          # which the kubelet cannot resolve, so `runAsNonRoot` needs the number restated or the pod
          # refuses to start. The long form of the reasoning is on the server Deployment in
          # workloads.tf; the read-only root filesystem was verified for this image on 2026-09-07 by
          # running the migrate CLI under `--read-only --tmpfs /tmp --user 1000 --cap-drop ALL
          # --security-opt no-new-privileges` against a throwaway Postgres.
          security_context {
            run_as_non_root            = true
            run_as_user                = 1000
            run_as_group               = 1000
            allow_privilege_escalation = false
            read_only_root_filesystem  = true
            capabilities { drop = ["ALL"] }
            seccomp_profile { type = "RuntimeDefault" }
          }

          dynamic "env" {
            for_each = merge(local.data_env, local.storage_env)
            content {
              name  = env.key
              value = env.value
            }
          }

          # The CLI loads the whole config, which insists on these whether or not it uses them.
          # REDIS_URL is in the list for exactly that reason and because it carries a password now,
          # so it is no longer part of `local.data_env` above.
          dynamic "env" {
            for_each = toset(["AUTH_SECRET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "REDIS_URL"])
            content {
              name = env.value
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
            size_limit = "128Mi"
          }
        }
      }
    }
  }

  wait_for_completion = true

  timeouts {
    create = "10m"
  }

  # The backoff is what waits for rustfs: a bucket cannot be created before the store answers, and
  # `OnFailure` with six attempts outlasts a StatefulSet's first start.
  depends_on = [kubernetes_stateful_set.rustfs]
}

# ---------------------------------------------------------------------------------------------
# 1. Migrations. Separate from the server so a deployment can run them once rather than racing
#    replicas against each other (packages/server/src/cli/migrate.ts says as much).
# ---------------------------------------------------------------------------------------------

resource "kubernetes_job_v1" "migrate" {
  metadata {
    name      = "note-migrate-${local.job_suffix}"
    namespace = local.namespace
    labels    = local.bootstrap_labels
  }

  spec {
    backoff_limit              = 4
    ttl_seconds_after_finished = 3600

    template {
      metadata {
        labels = local.bootstrap_labels
      }

      spec {
        restart_policy = "OnFailure"

        image_pull_secrets {
          name = kubernetes_secret.registry_pull.metadata[0].name
        }

        container {
          name    = "migrate"
          image   = local.image.server
          command = ["node", "packages/server/dist/cli/migrate.js"]

          # As above: uid 1000 by number, nothing writable but /tmp.
          security_context {
            run_as_non_root            = true
            run_as_user                = 1000
            run_as_group               = 1000
            allow_privilege_escalation = false
            read_only_root_filesystem  = true
            capabilities { drop = ["ALL"] }
            seccomp_profile { type = "RuntimeDefault" }
          }

          dynamic "env" {
            for_each = local.data_env
            content {
              name  = env.key
              value = env.value
            }
          }

          # The migrate CLI loads the full config, which insists on an AUTH_SECRET even though it
          # never signs anything here — and on a REDIS_URL, which carries a password now and so comes
          # from the Secret rather than from `local.data_env`.
          dynamic "env" {
            for_each = toset(["AUTH_SECRET", "REDIS_URL"])
            content {
              name = env.value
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
            size_limit = "128Mi"
          }
        }
      }
    }
  }

  wait_for_completion = true

  timeouts {
    create = "10m"
  }

  depends_on = [terraform_data.postgres_ready]
}

# ---------------------------------------------------------------------------------------------
# 2. The plugin sync. Installs the first-party plugins on a fresh instance and re-points every
#    already-installed one at the build that was just pushed. It writes to the database from a process
#    of its own and then publishes `plugin.changed` on the Redis bus, which is how a *running* server
#    learns to drop its container-type cache.
# ---------------------------------------------------------------------------------------------

resource "kubernetes_job_v1" "plugins_sync" {
  metadata {
    name      = "note-plugins-sync-${local.job_suffix}"
    namespace = local.namespace
    labels    = local.bootstrap_labels
  }

  spec {
    backoff_limit              = 4
    ttl_seconds_after_finished = 3600

    template {
      metadata {
        labels = local.bootstrap_labels
      }

      spec {
        restart_policy = "OnFailure"

        image_pull_secrets {
          name = kubernetes_secret.registry_pull.metadata[0].name
        }

        container {
          name    = "sync"
          image   = local.image.server
          command = ["node", "packages/server/dist/cli/sync-plugins.js"]

          # As above: uid 1000 by number, nothing writable but /tmp.
          security_context {
            run_as_non_root            = true
            run_as_user                = 1000
            run_as_group               = 1000
            allow_privilege_escalation = false
            read_only_root_filesystem  = true
            capabilities { drop = ["ALL"] }
            seccomp_profile { type = "RuntimeDefault" }
          }

          dynamic "env" {
            for_each = merge(local.data_env, {
              PLUGIN_ORIGIN_URL = local.plugin_origin_url
            })
            content {
              name  = env.key
              value = env.value
            }
          }

          # AUTH_SECRET because the config demands it; REDIS_URL because it carries a password now
          # and this job publishes `plugin.changed` on the bus.
          dynamic "env" {
            for_each = toset(["AUTH_SECRET", "REDIS_URL"])
            content {
              name = env.value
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
            size_limit = "128Mi"
          }
        }
      }
    }
  }

  wait_for_completion = true

  timeouts {
    create = "10m"
  }

  # The origin has to be serving the new bundles before anything is asked to point at them.
  depends_on = [
    kubernetes_job_v1.migrate,
    kubernetes_deployment.plugin_origin
  ]
}

# ---------------------------------------------------------------------------------------------
# 3. Service tokens. See infra/docker/bootstrap/issue-service-tokens.mjs for why this cannot be an
#    OpenTofu resource: the token is minted by the platform and returned exactly once.
# ---------------------------------------------------------------------------------------------

resource "kubernetes_service_account" "bootstrap" {
  metadata {
    name      = "note-bootstrap"
    namespace = local.namespace
    labels    = local.bootstrap_labels
  }
}

resource "kubernetes_role" "bootstrap" {
  metadata {
    name      = "note-bootstrap"
    namespace = local.namespace
    labels    = local.bootstrap_labels
  }

  # One Secret, by name. This job holds every plugin credential in the instance while it runs, so the
  # thing it is allowed to touch is worth being exact about.
  rule {
    api_groups     = [""]
    resources      = ["secrets"]
    resource_names = [kubernetes_secret.plugin_service_tokens.metadata[0].name]
    verbs          = ["get", "patch"]
  }
}

resource "kubernetes_role_binding" "bootstrap" {
  metadata {
    name      = "note-bootstrap"
    namespace = local.namespace
    labels    = local.bootstrap_labels
  }

  role_ref {
    api_group = "rbac.authorization.k8s.io"
    kind      = "Role"
    name      = kubernetes_role.bootstrap.metadata[0].name
  }

  subject {
    kind      = "ServiceAccount"
    name      = kubernetes_service_account.bootstrap.metadata[0].name
    namespace = local.namespace
  }
}

resource "kubernetes_job_v1" "issue_service_tokens" {
  metadata {
    name      = "note-service-tokens-${local.job_suffix}"
    namespace = local.namespace
    labels    = local.bootstrap_labels
  }

  spec {
    backoff_limit              = 4
    ttl_seconds_after_finished = 3600

    template {
      metadata {
        labels = local.bootstrap_labels
      }

      spec {
        restart_policy       = "OnFailure"
        service_account_name = kubernetes_service_account.bootstrap.metadata[0].name

        image_pull_secrets {
          name = kubernetes_secret.registry_pull.metadata[0].name
        }

        container {
          name    = "tokens"
          image   = local.image.server
          command = ["node", "bootstrap/issue-service-tokens.mjs"]

          # As above: uid 1000 by number, nothing writable but /tmp.
          security_context {
            run_as_non_root            = true
            run_as_user                = 1000
            run_as_group               = 1000
            allow_privilege_escalation = false
            read_only_root_filesystem  = true
            capabilities { drop = ["ALL"] }
            seccomp_profile { type = "RuntimeDefault" }
          }

          dynamic "env" {
            for_each = merge(local.data_env, {
              TOKEN_SECRET_NAME = kubernetes_secret.plugin_service_tokens.metadata[0].name

              # Which backends need a token, from the same map that decides which Deployments exist.
              # The script carries a list of its own as a fallback for being run by hand, and the two
              # drifted the moment a backend was added: a plugin with no key in the Secret does not
              # fail this job, it crash-loops its own pod later with "no service token".
              PLUGIN_BACKENDS = jsonencode({
                for name, spec in local.enabled_plugin_services : name => spec.plugin_id
              })

              # The API server is contacted with the pod's own service account credentials; this is
              # what makes that connection verify rather than merely encrypt.
              NODE_EXTRA_CA_CERTS = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt"
            })
            content {
              name  = env.key
              value = env.value
            }
          }

          env {
            name = "POD_NAMESPACE"
            value_from {
              field_ref {
                field_path = "metadata.namespace"
              }
            }
          }

          # The token is sealed with the secret box before it is stored, so this job needs the same
          # key the server has or the platform could not make its own outbound calls (ADR 0010).
          # REDIS_URL rides along in this list too.
          dynamic "env" {
            for_each = local.app_secret_keys
            content {
              name = env.value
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
            size_limit = "128Mi"
          }
        }
      }
    }
  }

  wait_for_completion = true

  timeouts {
    create = "10m"
  }

  # `issueServiceToken` starts by looking the plugin row up, so the plugins have to be installed.
  depends_on = [kubernetes_job_v1.plugins_sync]
}

# ---------------------------------------------------------------------------------------------
# 4. The first account. An installation is invitation-only, so without this there is no way in.
#    Runs once, on the first apply that has a seed email; the CLI is idempotent about an account
#    that already exists.
# ---------------------------------------------------------------------------------------------

resource "kubernetes_job_v1" "seed_admin" {
  count = var.seed_admin_email != "" ? 1 : 0

  metadata {
    name      = "note-seed-admin-${local.job_suffix}"
    namespace = local.namespace
    labels    = local.bootstrap_labels
  }

  spec {
    backoff_limit              = 2
    ttl_seconds_after_finished = 3600

    template {
      metadata {
        labels = local.bootstrap_labels
      }

      spec {
        restart_policy = "OnFailure"

        image_pull_secrets {
          name = kubernetes_secret.registry_pull.metadata[0].name
        }

        container {
          name    = "seed"
          image   = local.image.server
          command = ["node", "packages/server/dist/cli/seed-admin.js"]

          # As above: uid 1000 by number, nothing writable but /tmp.
          security_context {
            run_as_non_root            = true
            run_as_user                = 1000
            run_as_group               = 1000
            allow_privilege_escalation = false
            read_only_root_filesystem  = true
            capabilities { drop = ["ALL"] }
            seccomp_profile { type = "RuntimeDefault" }
          }

          dynamic "env" {
            for_each = local.data_env
            content {
              name  = env.key
              value = env.value
            }
          }

          dynamic "env" {
            for_each = concat(local.app_secret_keys, ["SEED_ADMIN_EMAIL", "SEED_ADMIN_PASSWORD"])
            content {
              name = env.value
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
            size_limit = "128Mi"
          }
        }
      }
    }
  }

  wait_for_completion = true

  timeouts {
    create = "10m"
  }

  depends_on = [kubernetes_job_v1.migrate]
}
