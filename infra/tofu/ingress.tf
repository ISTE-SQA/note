# One hostname for the shell and the API both.
#
# This is not a layout choice. The client's Content-Security-Policy is `connect-src 'self'` — the
# directive the whole plugin isolation claim rests on (D4) — so the API has to be an origin the shell
# is already allowed to talk to, which means the same one. Development arranges it with a Vite proxy
# for exactly the same reason.

resource "kubernetes_ingress_v1" "note" {
  metadata {
    name      = "note"
    namespace = local.namespace
    labels    = local.labels

    annotations = merge(
      {
        # The sync channel is a WebSocket the shell holds open for as long as it is on screen.
        "nginx.ingress.kubernetes.io/proxy-read-timeout" = "3600"
        "nginx.ingress.kubernetes.io/proxy-send-timeout" = "3600"

        # A blob upload goes through this. The default of 1 MB would refuse most PDFs.
        "nginx.ingress.kubernetes.io/proxy-body-size" = var.max_upload_size
      },
      var.ingress_tls_secret_name != "" ? {
        "traefik.ingress.kubernetes.io/router.entrypoints" = "websecure"
      } : {}
    )
  }

  spec {
    ingress_class_name = var.ingress_class_name

    dynamic "tls" {
      for_each = var.ingress_tls_secret_name != "" ? [1] : []
      content {
        hosts       = [var.ingress_host]
        secret_name = var.ingress_tls_secret_name
      }
    }

    rule {
      host = var.ingress_host

      http {
        # Longest prefix first. `/api` carries both REST and the WebSocket upgrade.
        path {
          path      = "/api"
          path_type = "Prefix"

          backend {
            service {
              name = kubernetes_service.server.metadata[0].name
              port {
                number = 8080
              }
            }
          }
        }

        path {
          path      = "/"
          path_type = "Prefix"

          backend {
            service {
              name = kubernetes_service.client.metadata[0].name
              port {
                number = 80
              }
            }
          }
        }
      }
    }
  }
}

# `/api/internal/` is the renderer's callback surface. It is guarded by a shared secret and by
# RENDER_SERVICE_ALLOWED_IPS, and the server's own comment asks for it to be blocked at the reverse
# proxy as well — this is that rule, and the IP allowlist is the backstop for the day it is edited
# away.
#
# It is a second Ingress rather than a path on the first, because a Traefik middleware annotation
# applies to every route of the Ingress carrying it. `/api/internal` is a longer prefix than `/api`,
# so it wins the match, and anything arriving from outside the pod network is refused before it
# reaches a listener where one leaked secret would hand back a token scoped to somebody's container.
resource "kubectl_manifest" "block_internal_middleware" {
  count = var.block_internal_routes && var.ingress_class_name == "traefik" ? 1 : 0

  yaml_body = yamlencode({
    apiVersion = "traefik.io/v1alpha1"
    kind       = "Middleware"
    metadata = {
      name      = "note-block-internal"
      namespace = local.namespace
      labels    = local.labels
    }
    spec = {
      ipAllowList = {
        # Only the cluster's own pods. A browser reaching this path arrives with its real address.
        sourceRange = [var.pod_cidr]
      }
    }
  })
}

resource "kubernetes_ingress_v1" "internal" {
  count = var.block_internal_routes && var.ingress_class_name == "traefik" ? 1 : 0

  metadata {
    name      = "note-internal"
    namespace = local.namespace
    labels    = local.labels

    annotations = {
      "traefik.ingress.kubernetes.io/router.middlewares" = "${local.namespace}-note-block-internal@kubernetescrd"
    }
  }

  spec {
    ingress_class_name = var.ingress_class_name

    dynamic "tls" {
      for_each = var.ingress_tls_secret_name != "" ? [1] : []
      content {
        hosts       = [var.ingress_host]
        secret_name = var.ingress_tls_secret_name
      }
    }

    rule {
      host = var.ingress_host

      http {
        path {
          path      = "/api/internal"
          path_type = "Prefix"

          backend {
            service {
              name = kubernetes_service.server.metadata[0].name
              port {
                number = 8080
              }
            }
          }
        }
      }
    }
  }

  depends_on = [kubectl_manifest.block_internal_middleware]
}
