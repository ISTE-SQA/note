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

          # nginxinc/nginx-unprivileged already declares `USER 101` — numerically, which is what lets
          # the kubelet verify `runAsNonRoot` before the container starts. `run_as_user` is restated
          # anyway so that a base-image change cannot quietly turn this into a root container.
          #
          # Read-only root filesystem with only /tmp writable: the unprivileged image's nginx.conf
          # puts the pid file and all five *_temp_path directories under /tmp and nothing else in the
          # tree is written. Verified on 2026-09-07 by running this image with `--read-only --tmpfs
          # /tmp --user 101 --cap-drop ALL` and asking it for /healthz and /.
          security_context {
            run_as_non_root            = true
            run_as_user                = 101
            run_as_group               = 101
            allow_privilege_escalation = false
            read_only_root_filesystem  = true
            capabilities { drop = ["ALL"] }
            seccomp_profile { type = "RuntimeDefault" }
          }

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

          # The image declares `USER node`, which is uid 1000 — but by *name*, and the kubelet cannot
          # resolve a name against an image's /etc/passwd, so `runAsNonRoot` alone would refuse to
          # start the pod with "container has runAsNonRoot and image has non-numeric user (node)".
          # The number is what makes the check possible. It was read off the image
          # (`docker run --entrypoint sh <server image> -c id`) on 2026-09-07, not assumed.
          #
          # Read-only root filesystem with an emptyDir at /tmp. Verified on 2026-09-07 by running
          # this image with `--read-only --tmpfs /tmp --user 1000 --cap-drop ALL
          # --security-opt no-new-privileges` against a throwaway Postgres, Redis and rustfs:
          # /api/health and /api/health/ready both answered 200.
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

          # Same base image and the same reasoning as the plugin origin above.
          security_context {
            run_as_non_root            = true
            run_as_user                = 101
            run_as_group               = 101
            allow_privilege_escalation = false
            read_only_root_filesystem  = true
            capabilities { drop = ["ALL"] }
            seccomp_profile { type = "RuntimeDefault" }
          }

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

          # The image declares `USER pwuser`, created by `useradd` in the render stage, which lands
          # on uid 1001 — by name, so the number has to be restated here or the kubelet cannot verify
          # `runAsNonRoot`. Read off the image on 2026-09-07, not assumed.
          #
          # Read-only root filesystem: Chromium's writable state is all under the user-data directory
          # Playwright makes in /tmp, and /dev/shm is its own volume below. Verified on 2026-09-07 by
          # running this image with `--read-only --tmpfs /tmp --tmpfs /dev/shm --user 1001 --cap-drop
          # ALL --security-opt no-new-privileges` — the service reported "render service ready",
          # answered /health with 200, and a launched Chromium produced both a PDF and a screenshot.
          security_context {
            run_as_non_root            = true
            run_as_user                = 1001
            run_as_group               = 1001
            allow_privilege_escalation = false
            read_only_root_filesystem  = true
            capabilities { drop = ["ALL"] }
            seccomp_profile { type = "RuntimeDefault" }
          }

          dynamic "env" {
            for_each = {
              NODE_ENV   = "production"
              LOG_LEVEL  = var.log_level
              API_ORIGIN = local.server_url

              # The export page is loaded from a loopback origin inside the renderer that joins this
              # and API_ORIGIN, never from `public_origin` (ADR 0161). A pod cannot count on resolving
              # the public name — cluster6's lives in a hosts file — nor on trusting the certificate
              # behind it, and before this every export on a private CA failed before it drew.
              RENDER_SHELL_ORIGIN = "http://${kubernetes_service.client.metadata[0].name}.${local.namespace}.svc.cluster.local"

              # Defaults to 127.0.0.1, which would refuse every probe the kubelet makes while the
              # process itself is perfectly healthy.
              RENDER_HEALTH_HOST = "0.0.0.0"
              RENDER_HEALTH_PORT = "8090"

              # ## Chromium's sandbox: tested on 2026-09-07, and it does not work here.
              #
              # The 2026-09-07 audit (M12) proposed keeping Chromium's own sandbox on the grounds
              # that it needs `unshare` rather than privileges, and that an unprivileged user
              # namespace survives `RuntimeDefault` seccomp and `drop: ["ALL"]`. That was measured
              # rather than argued, and it is wrong on this cluster:
              #
              #   * As a Pod in this namespace, with exactly the securityContext above
              #     (`runAsUser: 1001`, `runAsNonRoot`, `drop: ["ALL"]`, `allowPrivilegeEscalation:
              #     false`, `seccompProfile: RuntimeDefault`), Chromium dies before its first page:
              #     `FATAL zygote_host_impl_linux.cc:128] No usable sandbox!`
              #   * The same Pod with `seccompProfile: Unconfined` and nothing else changed fails
              #     identically, so seccomp is not the only thing in the way here — the k3s node runs
              #     inside a container on an Ubuntu 24.04 host with
              #     `kernel.apparmor_restrict_unprivileged_userns = 1`, which is what Chromium's own
              #     error message points at.
              #   * Under plain Docker on the same host the picture is cleaner and worth recording:
              #     with `--cap-drop ALL --security-opt no-new-privileges --user 1001` the sandbox
              #     works when seccomp is unconfined (the renderer really does land in its own user
              #     and pid namespace) and fails with Docker's default profile. So it is seccomp that
              #     blocks it there, and something above the kubelet as well as seccomp here.
              #
              # So this stays on, honestly rather than aspirationally. Two things would have to
              # change to remove it: an unprivileged-userns policy on the node, and a seccomp profile
              # that permits `clone`/`unshare` with `CLONE_NEWUSER` — which is a localhost seccomp
              # profile, not `RuntimeDefault`. Re-run the check before trusting either.
              #
              # One more thing found while testing, because it changes what this flag is worth:
              # **Playwright disables the sandbox on its own.** `chromiumSandbox` defaults to `false`
              # in `browserType.launch()` and Playwright appends `--no-sandbox` itself, and
              # `packages/render-service/src/renderer.ts` never passes the option. Turning this
              # variable off therefore does not turn the sandbox on — it only drops
              # `--disable-dev-shm-usage`. Enabling the sandbox is a code change there as well as a
              # change here.
              RENDER_NO_SANDBOX = "true"
            }
            content {
              name  = env.key
              value = env.value
            }
          }

          # The Redis URL carries a password now, so it comes out of the Secret rather than out of
          # `local.redis_url` inline. See secrets.tf and env.tf.
          dynamic "env" {
            for_each = toset(["RENDER_SERVICE_TOKEN", "REDIS_URL"])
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

          # The root filesystem is read-only, and this is where Chromium's profile goes: Playwright
          # creates `/tmp/playwright_chromiumdev_profile-*` per launch. Bigger than the other /tmp
          # volumes here because a rendered page's cache lives in it.
          volume_mount {
            name       = "tmp"
            mount_path = "/tmp"
          }
        }

        volume {
          name = "dshm"
          empty_dir {
            medium     = "Memory"
            size_limit = "512Mi"
          }
        }

        volume {
          name = "tmp"
          empty_dir {
            size_limit = "512Mi"
          }
        }
      }
    }
  }

  wait_for_rollout = true
  depends_on       = [kubernetes_deployment.server]
}
