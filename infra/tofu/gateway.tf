# One hostname for the shell and the API both, published through the Gateway API.
#
# The single origin is not a layout choice. The client's Content-Security-Policy is
# `connect-src 'self'` — the directive the whole plugin isolation claim rests on (D4) — so the API
# has to be an origin the shell is already allowed to talk to, which means the same one. Development
# arranges it with a Vite proxy for exactly the same reason.
#
# ## Why Gateway API rather than Ingress
#
# Ingress had no vocabulary for any of what this deployment actually needs, so every part of it was
# an annotation: a read timeout for the sync socket, a body size, a Traefik-specific
# `router.middlewares` string with a namespace prefix and an `@kubernetescrd` suffix that nothing
# validates. An annotation is a string on an object of a different shape — a wrong one is not an
# error but a rule that silently does not apply — and two of those three were wrong. The body-size
# limit was an nginx annotation on a Traefik cluster and set nothing; the middleware was wired
# correctly and allowlisted an address that klipper-lb had already replaced, so it let the whole
# internet in. What replaces them is typed: listeners with protocols, routes with matches, timeouts
# as a field, and a refusal expressed as a rule with no backend rather than as a controller's own
# object.
#
# ## Resources rather than typed provider resources
#
# `kubectl_manifest`, for the same reason the CloudNativePG `Cluster` uses it: `kubernetes_manifest`
# requires the CRD to be present at *plan* time, so planning against a cluster that has not had the
# Gateway API CRDs installed fails with an error about an unknown resource type rather than showing
# a diff. The CRDs are a cluster-wide install, like the CNPG operator — see the README.

locals {
  gateway_namespace = var.gateway_namespace != "" ? var.gateway_namespace : local.namespace
  gateway_tls       = var.tls_secret_name != ""

  # Which listener the application's routes attach to.
  #
  # Naming it matters when both exist: an unqualified parentRef attaches to *every* listener whose
  # hostname it matches, so the plain-HTTP one would serve the application rather than redirect to
  # TLS. It is only named on a Gateway created here, though — the listener names on somebody else's
  # Gateway are theirs to choose, and an unqualified reference is the one that works against a
  # Gateway whose shape this configuration does not know.
  gateway_parent = merge(
    {
      group     = "gateway.networking.k8s.io"
      kind      = "Gateway"
      name      = var.gateway_name
      namespace = local.gateway_namespace
    },
    var.create_gateway ? { sectionName = local.gateway_tls ? "https" : "http" } : {}
  )
}

# ---------------------------------------------------------------------------------------------
# The Gateway.
#
# Optional, because a cluster often has one already — a shared entry point somebody else owns, with
# the certificates on it. Setting create_gateway = false and pointing gateway_name/gateway_namespace
# at that one leaves everything below unchanged: an HTTPRoute is attached to a Gateway by reference,
# and whether the reference is allowed is the Gateway owner's decision (`allowedRoutes`), which is
# the whole point of the split.
# ---------------------------------------------------------------------------------------------

resource "kubectl_manifest" "gateway" {
  count = var.create_gateway ? 1 : 0

  yaml_body = yamlencode({
    apiVersion = "gateway.networking.k8s.io/v1"
    kind       = "Gateway"
    metadata = {
      name      = var.gateway_name
      namespace = local.namespace
      labels    = local.labels
    }
    spec = {
      gatewayClassName = var.gateway_class_name
      listeners = concat(
        [
          {
            name     = "http"
            protocol = "HTTP"
            port     = var.gateway_http_port
            hostname = var.public_host
            # Same namespace only. Nothing outside this deployment has business publishing a path
            # under Note's origin — a route attached here shares the origin the CSP trusts.
            allowedRoutes = { namespaces = { from = "Same" } }
          }
        ],
        local.gateway_tls ? [
          {
            name     = "https"
            protocol = "HTTPS"
            port     = var.gateway_https_port
            hostname = var.public_host
            tls = {
              mode = "Terminate"
              certificateRefs = [
                { group = "", kind = "Secret", name = var.tls_secret_name }
              ]
            }
            allowedRoutes = { namespaces = { from = "Same" } }
          }
        ] : []
      )
    }
  })

  wait_for_rollout = false
}

# ---------------------------------------------------------------------------------------------
# The application's route: `/api` to the server, everything else to the shell.
#
# Rule order in the file is not what decides. The Gateway API ranks matches, and the first criterion
# after an exact match is "the longest prefix", so `/api` beats `/` wherever it is written — the same
# rule the Ingress relied on, but specified rather than implementation-defined.
# ---------------------------------------------------------------------------------------------

resource "kubectl_manifest" "route" {
  yaml_body = yamlencode({
    apiVersion = "gateway.networking.k8s.io/v1"
    kind       = "HTTPRoute"
    metadata = {
      name      = "note"
      namespace = local.namespace
      labels    = local.labels
    }
    spec = {
      parentRefs = [local.gateway_parent]
      hostnames  = [var.public_host]
      rules = [
        {
          matches = [{ path = { type = "PathPrefix", value = "/api" } }]

          # `/api` carries both REST and the WebSocket upgrade, and the sync channel is held open for
          # as long as the shell is on screen. `0s` is the spec's spelling of "no timeout"; this is
          # what the two hour-long `proxy-*-timeout` annotations were for, and it is the whole of it.
          timeouts = { request = "0s" }

          backendRefs = [
            {
              name = kubernetes_service.server.metadata[0].name
              port = 8080
            }
          ]
        },
        {
          matches = [{ path = { type = "PathPrefix", value = "/" } }]
          backendRefs = [
            {
              name = kubernetes_service.client.metadata[0].name
              port = 80
            }
          ]
        }
      ]
    }
  })

  depends_on = [kubectl_manifest.gateway]
}

# ---------------------------------------------------------------------------------------------
# HTTP → HTTPS.
#
# Only when there is a certificate to redirect to. The refresh cookie is Secure-flagged, so an
# instance reached over plain HTTP cannot keep anybody signed in; a 308 is a better answer than a
# login page that silently fails.
# ---------------------------------------------------------------------------------------------

resource "kubectl_manifest" "route_https_redirect" {
  # Only on a Gateway created here: a shared one already decides what its plain-HTTP listener does,
  # and a second opinion attached to it is at best a duplicate.
  count = local.gateway_tls && var.create_gateway ? 1 : 0

  yaml_body = yamlencode({
    apiVersion = "gateway.networking.k8s.io/v1"
    kind       = "HTTPRoute"
    metadata = {
      name      = "note-https-redirect"
      namespace = local.namespace
      labels    = local.labels
    }
    spec = {
      parentRefs = [merge(local.gateway_parent, { sectionName = "http" })]
      hostnames  = [var.public_host]
      rules = [
        {
          filters = [
            {
              type = "RequestRedirect"
              requestRedirect = {
                scheme     = "https"
                statusCode = 301
              }
            }
          ]
        }
      ]
    }
  })

  depends_on = [kubectl_manifest.gateway]
}

# ---------------------------------------------------------------------------------------------
# `/api/internal/` — the renderer's callback surface, not published.
#
# A rule that matches the prefix and names no backend. The Gateway API says a rule with no
# `backendRefs` and no response-producing filter answers 404; Traefik answers 503. Either is a
# refusal, and refusal is the whole requirement: nothing legitimate reaches these routes through the
# gateway. The render service calls the server on the in-cluster Service address (`API_ORIGIN` in
# workloads.tf), so this prefix has no external caller to break.
#
# `/api/internal` is a longer prefix than `/api`, so it wins the match over the rule that forwards to
# the server — the Gateway API ranks matches by prefix length, which is the same rule the Ingress
# relied on, but specified rather than implementation-defined.
#
# ## Why this is not the Traefik ipAllowList it replaces
#
# The old arrangement attached a `Middleware` with `sourceRange = [pod_cidr]` and let the request
# through if it came from the cluster's own network. On k3s and k3d it let *everything* through.
# Their default ServiceLB (klipper-lb) does not preserve the client address, so Traefik sees every
# external request as coming from the node's CNI gateway — measured here as `10.42.0.1`, inside
# `10.42.0.0/16` — and the allowlist matched. It was tested by pointing the same rule at an
# impossible range, which did return 403: the middleware was wired correctly and was answering the
# wrong question. A prefix nothing may reach cannot be defeated by a proxy that rewrites the source
# address, and it needs no implementation-specific object at all.
#
# The server's own RENDER_SERVICE_ALLOWED_IPS check and the shared secret are unchanged, and they
# are what actually guards a caller that is genuinely inside the cluster.
# ---------------------------------------------------------------------------------------------

resource "kubectl_manifest" "route_internal" {
  count = var.block_internal_routes ? 1 : 0

  yaml_body = yamlencode({
    apiVersion = "gateway.networking.k8s.io/v1"
    kind       = "HTTPRoute"
    metadata = {
      name      = "note-internal"
      namespace = local.namespace
      labels    = local.labels
    }
    spec = {
      parentRefs = [local.gateway_parent]
      hostnames  = [var.public_host]
      rules = [
        {
          matches = [{ path = { type = "PathPrefix", value = "/api/internal" } }]
        }
      ]
    }
  })

  depends_on = [kubectl_manifest.gateway]
}
