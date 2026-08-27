# The plugin backends (D9) — which ones, and what each is, is `local.plugin_services` in main.tf.
#
# An image each, built from one parameterised stage. A service is never compiled — `npm run build` in
# a plugin is `vite build`, which emits the browser bundle and the manifest — so what ships is the
# TypeScript, executed by tsx here exactly as in development, on a dependency tree installed with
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
          name    = "service"
          image   = local.plugin_image[each.key]
          command = ["tsx", "packages/plugins/${each.key}/service/main.ts"]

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
