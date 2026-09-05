# ---------------------------------------------------------------------------------------------
# The plugin origin.
#
# Nothing routes to it from outside, and that is the point. A plugin's assets reach the browser
# through the platform's own proxy at `/api/plugins/:id/assets/*`, because `connect-src 'self'` (D4)
# is what stops a plugin phoning home — serving the bundles on a hostname the browser could reach
# directly would recreate the cross-origin path the proxy exists to remove.
# ---------------------------------------------------------------------------------------------

resource "kubernetes_deployment" "plugin_origin" {
  metadata {
    name      = "note-plugin-origin"
    namespace = local.namespace
    labels    = merge(local.labels, { "app.kubernetes.io/name" = "plugin-origin" })
  }

  spec {
    replicas = 1

    selector {
      match_labels = { "app.kubernetes.io/name" = "plugin-origin" }
    }

    template {
      metadata {
        labels      = merge(local.labels, { "app.kubernetes.io/name" = "plugin-origin" })
        annotations = { "note/revision" = local.revision }
      }

      spec {
        image_pull_secrets {
          name = kubernetes_secret.registry_pull.metadata[0].name
        }

        container {
          name  = "nginx"
          image = local.image.plugin_origin

          port {
            name           = "http"
            container_port = 8080
          }

          liveness_probe {
            http_get {
              path = "/healthz"
              port = 8080
            }
            initial_delay_seconds = 5
            period_seconds        = 20
          }
          readiness_probe {
            http_get {
              path = "/healthz"
              port = 8080
            }
            initial_delay_seconds = 2
            period_seconds        = 5
          }

          resources {
            requests = { cpu = "10m", memory = "32Mi", "ephemeral-storage" = "64Mi" }
            limits   = { cpu = "500m", memory = "256Mi", "ephemeral-storage" = "512Mi" }
          }
        }
      }
    }
  }

  wait_for_rollout = true
}

resource "kubernetes_service" "plugin_origin" {
  metadata {
    name      = "note-plugin-origin"
    namespace = local.namespace
    labels    = merge(local.labels, { "app.kubernetes.io/name" = "plugin-origin" })
  }

  spec {
    selector = { "app.kubernetes.io/name" = "plugin-origin" }

    port {
      name        = "http"
      port        = 80
      target_port = 8080
    }
  }
}

# ---------------------------------------------------------------------------------------------
# The API server.
# ---------------------------------------------------------------------------------------------

resource "kubernetes_deployment" "server" {
  metadata {
    name      = "note-server"
    namespace = local.namespace
    labels    = merge(local.labels, { "app.kubernetes.io/name" = "server" })
  }

  spec {
    replicas = var.server_replicas

    selector {
      match_labels = { "app.kubernetes.io/name" = "server" }
    }

    template {
      metadata {
        labels = merge(local.labels, { "app.kubernetes.io/name" = "server" })
        annotations = {
          "note/revision" = local.revision
          # Reads note-app, so a credential change has to restart it. See secrets.tf.
          "note/secrets" = local.app_secret_checksum
        }
      }

      spec {
        image_pull_secrets {
          name = kubernetes_secret.registry_pull.metadata[0].name
        }

        container {
          name  = "server"
          image = local.image.server

          port {
            name           = "http"
            container_port = 8080
          }

          dynamic "env" {
            for_each = merge(local.server_env, local.llm_models_env)
            content {
              name  = env.key
              value = env.value
            }
          }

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

          # Liveness answers from the process alone; readiness checks the database, Redis and object
          # storage. They are separate on purpose — a database blip should take the pod out of the
          # Service, not restart an otherwise healthy process (packages/server/src/http/app.ts).
          liveness_probe {
            http_get {
              path = "/api/health"
              port = 8080
            }
            initial_delay_seconds = 10
            period_seconds        = 20
            failure_threshold     = 3
          }
          readiness_probe {
            http_get {
              path = "/api/health/ready"
              port = 8080
            }
            initial_delay_seconds = 3
            period_seconds        = 5
            failure_threshold     = 3
          }
          startup_probe {
            http_get {
              path = "/api/health"
              port = 8080
            }
            period_seconds    = 3
            failure_threshold = 40
          }

          resources {
            requests = var.server_resources.requests
            limits   = var.server_resources.limits
          }
        }

        # The WebSocket gateway holds long-lived connections and the server shuts down gracefully;
        # cutting it off at the default 30s drops sessions that would have closed cleanly.
        termination_grace_period_seconds = 60
      }
    }
  }

  wait_for_rollout = true

  # Migrations before the process that expects them, and the plugin sync before the first request:
  # a server that answers while the registry is empty reports "Unknown container type" for every
  # container in the instance.
  depends_on = [
    kubernetes_job_v1.ensure_bucket,
    kubernetes_job_v1.migrate,
    kubernetes_job_v1.plugins_sync
  ]
}

resource "kubernetes_service" "server" {
  metadata {
    name      = "note-server"
    namespace = local.namespace
    labels    = merge(local.labels, { "app.kubernetes.io/name" = "server" })
  }

  spec {
    selector = { "app.kubernetes.io/name" = "server" }

    port {
      name        = "http"
      port        = 8080
      target_port = 8080
    }
  }
}

# ---------------------------------------------------------------------------------------------
# The shell.
# ---------------------------------------------------------------------------------------------

resource "kubernetes_deployment" "client" {
  metadata {
    name      = "note-client"
    namespace = local.namespace
    labels    = merge(local.labels, { "app.kubernetes.io/name" = "client" })
  }

  spec {
    replicas = 2

    selector {
      match_labels = { "app.kubernetes.io/name" = "client" }
    }

    template {
      metadata {
        labels      = merge(local.labels, { "app.kubernetes.io/name" = "client" })
        annotations = { "note/revision" = local.revision }
      }

      spec {
        image_pull_secrets {
          name = kubernetes_secret.registry_pull.metadata[0].name
        }

        container {
          name  = "nginx"
          image = local.image.client

          port {
            name           = "http"
            container_port = 8080
          }

          liveness_probe {
            http_get {
              path = "/healthz"
              port = 8080
            }
            initial_delay_seconds = 5
            period_seconds        = 20
          }
          readiness_probe {
            http_get {
              path = "/healthz"
              port = 8080
            }
            initial_delay_seconds = 2
            period_seconds        = 5
          }

          resources {
            requests = { cpu = "10m", memory = "32Mi", "ephemeral-storage" = "64Mi" }
            limits   = { cpu = "500m", memory = "256Mi", "ephemeral-storage" = "512Mi" }
          }
        }
      }
    }
  }

  wait_for_rollout = true
}

resource "kubernetes_service" "client" {
  metadata {
    name      = "note-client"
    namespace = local.namespace
    labels    = merge(local.labels, { "app.kubernetes.io/name" = "client" })
  }

  spec {
    selector = { "app.kubernetes.io/name" = "client" }

    port {
      name        = "http"
      port        = 80
      target_port = 8080
    }
  }
}

# ---------------------------------------------------------------------------------------------
# The export renderer. A BullMQ worker with a Chromium — it takes work off Redis and calls back into
# the API over `/api/internal/render/*`, which is guarded by a shared secret and the pod network.
# ---------------------------------------------------------------------------------------------

resource "kubernetes_deployment" "render" {
  count = var.enable_render_service ? 1 : 0

  metadata {
    name      = "note-render"
    namespace = local.namespace
    labels    = merge(local.labels, { "app.kubernetes.io/name" = "render" })
  }

  spec {
    replicas = 1

    selector {
      match_labels = { "app.kubernetes.io/name" = "render" }
    }

    template {
      metadata {
        labels = merge(local.labels, { "app.kubernetes.io/name" = "render" })
        annotations = {
          "note/revision" = local.revision
          # Reads note-app, so a credential change has to restart it. See secrets.tf.
          "note/secrets" = local.app_secret_checksum
        }
      }

      spec {
        image_pull_secrets {
          name = kubernetes_secret.registry_pull.metadata[0].name
        }

        container {
          name  = "render"
          image = local.image.render

          dynamic "env" {
            for_each = {
              NODE_ENV   = "production"
              LOG_LEVEL  = var.log_level
              REDIS_URL  = local.redis_url
              API_ORIGIN = local.server_url

              # Defaults to 127.0.0.1, which would refuse every probe the kubelet makes while the
              # process itself is perfectly healthy.
              RENDER_HEALTH_HOST = "0.0.0.0"
              RENDER_HEALTH_PORT = "8090"

              # Chromium's sandbox needs privileges this pod does not have and should not be given.
              # The page it renders is the platform's own export view, not hostile input.
              RENDER_NO_SANDBOX = "true"
            }
            content {
              name  = env.key
              value = env.value
            }
          }

          env {
            name = "RENDER_SERVICE_TOKEN"
            value_from {
              secret_key_ref {
                name = kubernetes_secret.app.metadata[0].name
                key  = "RENDER_SERVICE_TOKEN"
              }
            }
          }

          liveness_probe {
            http_get {
              path = "/health"
              port = 8090
            }
            initial_delay_seconds = 20
            period_seconds        = 20
          }
          readiness_probe {
            http_get {
              path = "/health"
              port = 8090
            }
            initial_delay_seconds = 5
            period_seconds        = 10
          }

          resources {
            requests = { cpu = "200m", memory = "512Mi", "ephemeral-storage" = "256Mi" }
            limits   = { cpu = "2", memory = "2Gi", "ephemeral-storage" = "2Gi" }
          }

          # Chromium wants more than the 64 MB default /dev/shm and crashes on large pages without it.
          volume_mount {
            name       = "dshm"
            mount_path = "/dev/shm"
          }
        }

        volume {
          name = "dshm"
          empty_dir {
            medium     = "Memory"
            size_limit = "512Mi"
          }
        }
      }
    }
  }

  wait_for_rollout = true
  depends_on       = [kubernetes_deployment.server]
}
