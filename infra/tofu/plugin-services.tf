# The plugin backends (D9) — which ones, and what each is, is `local.plugin_services` in main.tf.
#
# An image each, built from one parameterised stage. What ships is the service bundled to one file by
# `npm run build:services` and run by plain `node`, on a dependency tree installed with
# `npm ci --workspace` and containing none of the platform's own.
#
# What they hold is only what cannot be kept anywhere else: open IMAP connections, poll timers. Every
# durable thing lives in the platform as containers, so any of these can be killed at any moment.
# None of them has a database or an object-storage credential, because there is nothing here for one
# to open.

resource "kubernetes_deployment" "plugin_service" {
  for_each = local.enabled_plugin_services

  metadata {
    name      = "note-svc-${each.key}"
    namespace = local.namespace
    labels    = merge(local.labels, { "app.kubernetes.io/name" = "svc-${each.key}" })
  }

  spec {
    replicas = 1

    selector {
      match_labels = { "app.kubernetes.io/name" = "svc-${each.key}" }
    }

    strategy {
      # A mirroring service is a poller with open connections upstream, not a request handler. Two of
      # them running at once during a rolling update means two pollers writing the same mirror.
      type = "Recreate"
    }

    template {
      metadata {
        labels      = merge(local.labels, { "app.kubernetes.io/name" = "svc-${each.key}" })
        annotations = { "note/revision" = local.revision }
      }

      spec {
        image_pull_secrets {
          name = kubernetes_secret.registry_pull.metadata[0].name
        }

        container {
          name  = "service"
          image = local.plugin_image[each.key]

          # No `command`: the image's own CMD is what runs. This used to restate it, which tied the
          # deployment to one image layout — and the rollback target is always the *previous*
          # release's image, applied with this config. Across the move from tsx and `service/main.ts`
          # to `node lib/service.js` a restated command breaks either the new image or the rollback.

          # These eight are the least-trusted workloads in the namespace — they are the only ones
          # that dial arbitrary IMAP and HTTP servers — so they are the ones this matters most for
          # (security audit 2026-09-07, M12).
          #
          # `USER node` in the plugin-service stage is uid 1000, by name; the kubelet cannot resolve
          # a name out of the image, so `runAsNonRoot` needs the number or the pod never starts.
          # Read off the image on 2026-09-07 rather than assumed.
          #
          # Read-only root filesystem with an emptyDir at /tmp. The /tmp was for tsx, which transpiled
          # at startup and cached there; the bundle needs no writable path, and the emptyDir stays so
          # a rollback to a tsx image still starts. Verified on 2026-09-07 for the tsx image by running
          # it with `--read-only --tmpfs /tmp --user 1000 --cap-drop ALL --security-opt
          # no-new-privileges`, and for the bundle on 2026-10-28 the same way.
          security_context {
            run_as_non_root            = true
            run_as_user                = 1000
            run_as_group               = 1000
            allow_privilege_escalation = false
            read_only_root_filesystem  = true
            capabilities { drop = ["ALL"] }
            seccomp_profile { type = "RuntimeDefault" }
          }

          port {
            name           = "rpc"
            container_port = each.value.port
          }

          dynamic "env" {
            # The common set, then whatever this particular backend adds. The per-service part is a
            # lookup into one map in main.tf rather than a chain of `each.key == "..."` conditionals,
            # so a backend that needs a variable declares it next to its port and its plugin id.
            for_each = merge(
              {
                NODE_ENV  = "production"
                LOG_LEVEL = var.log_level

                # How the service reaches the platform. Nothing about it is guessable from inside the
                # pod, and it is the variable that is forgotten first.
                NOTE_URL = local.server_url

                "${each.value.env}_SERVICE_PORT" = tostring(each.value.port)
              },
              lookup(local.plugin_service_env, each.key, {})
            )
            content {
              name  = env.key
              value = env.value
            }
          }

          # The generic name, from this plugin's own key and no other. A Secret mounted whole would
          # hand every service the credentials of all of them — each of which reaches every container
          # of its declared types, belonging to everybody, with no ACL in between.
          env {
            name = "NOTE_SERVICE_TOKEN"
            value_from {
              secret_key_ref {
                name = kubernetes_secret.plugin_service_tokens.metadata[0].name
                key  = each.key
              }
            }
          }

          liveness_probe {
            http_get {
              path = "/health"
              port = each.value.port
            }
            initial_delay_seconds = 15
            period_seconds        = 20
          }
          readiness_probe {
            http_get {
              path = "/health"
              port = each.value.port
            }
            initial_delay_seconds = 5
            period_seconds        = 10
          }

          resources {
            requests = { cpu = "25m", memory = "128Mi", "ephemeral-storage" = "64Mi" }
            limits   = { cpu = "1", memory = "768Mi", "ephemeral-storage" = "512Mi" }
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

  wait_for_rollout = true

  # The Secret these read their token from is written by the bootstrap job, not by OpenTofu. Starting
  # before it exists is not a slow start, it is a crash loop: the SDK exits deliberately when it has
  # no token, on the grounds that a service answering without being able to authenticate is worse
  # than one that is not there.
  depends_on = [
    kubernetes_job_v1.issue_service_tokens,
    kubernetes_deployment.server
  ]
}

resource "kubernetes_service" "plugin_service" {
  for_each = local.enabled_plugin_services

  metadata {
    name      = "note-svc-${each.key}"
    namespace = local.namespace
    labels    = merge(local.labels, { "app.kubernetes.io/name" = "svc-${each.key}" })
  }

  spec {
    selector = { "app.kubernetes.io/name" = "svc-${each.key}" }

    port {
      name        = "rpc"
      port        = each.value.port
      target_port = each.value.port
    }
  }
}
