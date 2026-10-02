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

  # An instance with no DNS name yet is served on its address. The Gateway API's `Hostname` type
  # refuses an IP outright, so for one the listeners and routes say nothing about the host at all and
  # match whatever the request names — which, on a Gateway with an address of its own, is only ever
  # that address.
  public_host_is_ip = can(cidrhost("${var.public_host}/32", 0))
  listener_hostname = local.public_host_is_ip ? {} : { hostname = var.public_host }
  route_hostnames   = local.public_host_is_ip ? {} : { hostnames = [var.public_host] }

  # NGINX Gateway Fabric's own policy objects, below. Keyed on the class name because they are its
  # CRDs and exist on no other implementation.
  nginx_gateway = var.gateway_class_name == "nginx"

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

  # Handed to whatever the implementation creates for this Gateway — the data plane's Service, on
  # every implementation that makes one — through the standard `infrastructure.annotations`.
  #
  # The annotation and not `spec.loadBalancerIP`: MetalLB refuses a Service that carries both, and the
  # field is deprecated.
  gateway_infrastructure_annotations = merge(
    var.gateway_load_balancer_ip != "" ? { "metallb.universe.tf/loadBalancerIPs" = var.gateway_load_balancer_ip } : {},
    var.gateway_address_pool != "" ? { "metallb.universe.tf/address-pool" = var.gateway_address_pool } : {}
  )

  # An NginxProxy is NGINX Gateway Fabric's own resource and no other implementation knows the kind.
  # A `parametersRef` naming one on a Traefik or Cilium Gateway is not ignored — the Gateway is not
  # Accepted — so this is conditioned on the class rather than offered as a knob, and the k3s default
  # (`traefik`) is left exactly as it was.
  gateway_nginx_proxy = var.create_gateway && var.gateway_class_name == "nginx"

  gateway_infrastructure = merge(
    length(local.gateway_infrastructure_annotations) > 0 ? { annotations = local.gateway_infrastructure_annotations } : {},
    local.gateway_nginx_proxy ? {
      parametersRef = {
        group = "gateway.nginx.org"
        kind  = "NginxProxy"
        name  = "${var.gateway_name}-proxy"
      }
    } : {}
  )
}

# ---------------------------------------------------------------------------------------------
# The address, and the one mistake it must not repeat.
#
# On a cluster whose API server is published as a LoadBalancer Service out of the same two-address
# pool the Gateway takes its address from, "the other address" is a single digit away from "the
# control plane's address" — and MetalLB will happily announce one address from two Services, which
# takes the API server off the network for everyone. So the plan reads every Service in the cluster
# and refuses an address any of them already holds, in any of the four places an address can be held,
# and separately refuses the host the kubeconfig itself talks to.
#
# This deployment's own namespace is left out, so that a second apply does not find its own Gateway.
# ---------------------------------------------------------------------------------------------

data "kubernetes_all_namespaces" "all" {
  count = var.create_gateway && var.gateway_load_balancer_ip != "" ? 1 : 0
}

# One read per namespace, because `kubernetes_resources` with no namespace does not mean "all of
# them" — it means `default`, and a scan written that way saw exactly one Service, `default/kubernetes`,
# and waved through the address `ingress-nginx` was holding. Measured on cluster6 before this changed.
data "kubernetes_resources" "services" {
  for_each = toset(try(data.kubernetes_all_namespaces.all[0].namespaces, []))

  api_version = "v1"
  kind        = "Service"
  namespace   = each.value
}

locals {
  kubeconfig          = try(yamldecode(file(pathexpand(var.kubeconfig_path))), {})
  kubeconfig_context  = var.kube_context != "" ? var.kube_context : try(local.kubeconfig["current-context"], "")
  kubeconfig_cluster  = try([for c in local.kubeconfig.contexts : c.context.cluster if c.name == local.kubeconfig_context][0], "")
  kubeconfig_server   = try([for c in local.kubeconfig.clusters : c.cluster.server if c.name == local.kubeconfig_cluster][0], "")
  kubeconfig_api_host = try(regex("^https?://\\[?([^\\]/:]+)", local.kubeconfig_server)[0], "")

  # Each test is wrapped whole in `try(…, false)`: a Service's fields are null rather than absent when
  # unset (a ClusterIP Service has `status.loadBalancer.ingress = null`), and `try(x, [])` returns
  # that null instead of the fallback, which then fails the iteration outside it.
  gateway_ip_holders = var.gateway_load_balancer_ip == "" ? [] : [
    for s in flatten([for ns, d in data.kubernetes_resources.services : d.objects]) :
    "${s.metadata.namespace}/${s.metadata.name}"
    if s.metadata.namespace != var.namespace && anytrue([
      try(contains([for i in s.status.loadBalancer.ingress : i.ip], var.gateway_load_balancer_ip), false),
      try(contains([for a in split(",", s.metadata.annotations["metallb.universe.tf/loadBalancerIPs"]) : trimspace(a)], var.gateway_load_balancer_ip), false),
      try(contains([for a in split(",", s.metadata.annotations["metallb.io/loadBalancerIPs"]) : trimspace(a)], var.gateway_load_balancer_ip), false),
      try(s.spec.loadBalancerIP == var.gateway_load_balancer_ip, false),
      try(contains(s.spec.externalIPs, var.gateway_load_balancer_ip), false),
    ])
  ]
}

# ---------------------------------------------------------------------------------------------
# The certificate, when cert-manager issues it.
#
# Optional: an operator who already has the Secret sets tls_secret_name alone. With an internal CA the
# browser and the desktop app need that CA trusted on the machine they run on, and the export
# renderer's Chromium does not trust it at all — see the README.
# ---------------------------------------------------------------------------------------------

# The instance's own CA, when it has one (`scripts/constrained-ca.sh`). A namespaced Issuer rather than a
# ClusterIssuer: nothing outside this namespace has any business signing under a CA that browsers are
# asked to trust for this instance.
resource "kubectl_manifest" "tls_ca_issuer" {
  count = local.gateway_tls && var.tls_ca_secret_name != "" ? 1 : 0

  yaml_body = yamlencode({
    apiVersion = "cert-manager.io/v1"
    kind       = "Issuer"
    metadata = {
      name      = var.tls_ca_secret_name
      namespace = local.gateway_namespace
      labels    = local.labels
    }
    spec = { ca = { secretName = var.tls_ca_secret_name } }
  })
}

locals {
  tls_issuer_ref = var.tls_ca_secret_name != "" ? {
    group = "cert-manager.io", kind = "Issuer", name = var.tls_ca_secret_name
    } : {
    group = "cert-manager.io", kind = "ClusterIssuer", name = var.tls_cluster_issuer
  }
}

resource "kubectl_manifest" "tls_certificate" {
  count = local.gateway_tls && (var.tls_cluster_issuer != "" || var.tls_ca_secret_name != "") ? 1 : 0

  depends_on = [kubectl_manifest.tls_ca_issuer]

  yaml_body = yamlencode({
    apiVersion = "cert-manager.io/v1"
    kind       = "Certificate"
    metadata = {
      name      = var.tls_secret_name
      namespace = local.gateway_namespace
      labels    = local.labels
    }
    spec = merge(
      {
        secretName  = var.tls_secret_name
        duration    = "2160h"
        renewBefore = "720h"
        privateKey  = { algorithm = "ECDSA", size = 256, rotationPolicy = "Always" }
        issuerRef   = local.tls_issuer_ref
      },
      # No commonName, only the SAN. Browsers have ignored the subject CN for years, but OpenSSL still
      # checks a CN that looks like a host name against the CA's DNS constraints, and `192.0.2.12`
      # looks like one — so under a CA that permits DNS only below `invalid`, every OpenSSL client
      # (Node, curl on Linux) refused the certificate with `permitted subtree violation` while Windows
      # and Chromium accepted it. Measured with the same CA signing two certificates that differed only
      # in the CN.
      local.public_host_is_ip ? { ipAddresses = [var.public_host] } : { dnsNames = [var.public_host] }
    )
  })

  wait = true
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

# ---------------------------------------------------------------------------------------------
# The data plane the Gateway runs on, when the class is NGINX Gateway Fabric.
#
# NGF does not run one nginx for the cluster: it creates a Deployment and a Service *per Gateway*,
# and what they look like comes from an NginxProxy. There is one at the GatewayClass already — the
# operator's, in the `nginx-gateway` namespace, which is where `replicas: 1` came from — and a
# Gateway may name its own. This is that one, and it exists for a single reason: two replicas, kept
# on different nodes, so draining a node does not take the address off the network.
#
# `ipFamily` and the Service fields are restated rather than inherited on purpose. Whether NGF
# merges a Gateway's NginxProxy over the class's or replaces it is not something to bet an address
# on, so every field whose loss would be visible is set here. The container image is deliberately
# *not* set: left out, the data plane follows whatever the installed NGF release defaults to, which
# is how it stays in step with the operator when somebody upgrades it.
# ---------------------------------------------------------------------------------------------

resource "kubectl_manifest" "gateway_nginx_proxy" {
  count = local.gateway_nginx_proxy ? 1 : 0

  yaml_body = yamlencode({
    apiVersion = "gateway.nginx.org/v1alpha2"
    kind       = "NginxProxy"
    metadata = {
      name      = "${var.gateway_name}-proxy"
      namespace = local.namespace
      labels    = local.labels
    }
    spec = {
      ipFamily = "dual"
      kubernetes = {
        deployment = {
          replicas = var.gateway_data_plane_replicas

          pod = {
            # Required, not preferred. See `gateway_data_plane_replicas` for what the number buys
            # and what required costs. The selector is the label NGF puts on the pods it creates for
            # this Gateway, which is the only thing that distinguishes them from another Gateway's.
            affinity = {
              podAntiAffinity = {
                requiredDuringSchedulingIgnoredDuringExecution = [
                  {
                    topologyKey = "kubernetes.io/hostname"
                    labelSelector = {
                      matchLabels = {
                        "gateway.networking.k8s.io/gateway-name" = var.gateway_name
                      }
                    }
                  }
                ]
              }
            }
          }
        }

        # `Local` keeps the client's address, and it is also what makes the replica count matter:
        # MetalLB announces the VIP only from a node holding a ready endpoint, so with one replica
        # the address follows that single pod around.
        service = {
          type                  = "LoadBalancer"
          externalTrafficPolicy = "Local"
        }
      }
    }
  })

  wait_for_rollout = false
}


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
    spec = merge(
      {
        gatewayClassName = var.gateway_class_name
        listeners = concat(
          [
            merge(
              {
                name     = "http"
                protocol = "HTTP"
                port     = var.gateway_http_port
                # Same namespace only. Nothing outside this deployment has business publishing a
                # path under Note's origin — a route attached here shares the origin the CSP trusts.
                allowedRoutes = { namespaces = { from = "Same" } }
              },
              local.listener_hostname
            )
          ],
          local.gateway_tls ? [
            merge(
              {
                name     = "https"
                protocol = "HTTPS"
                port     = var.gateway_https_port
                tls = {
                  mode = "Terminate"
                  certificateRefs = [
                    { group = "", kind = "Secret", name = var.tls_secret_name }
                  ]
                }
                allowedRoutes = { namespaces = { from = "Same" } }
              },
              local.listener_hostname
            )
          ] : []
        )
      },
      length(local.gateway_infrastructure) > 0 ? {
        infrastructure = local.gateway_infrastructure
      } : {}
    )
  })

  wait_for_rollout = false

  lifecycle {
    precondition {
      condition     = var.gateway_load_balancer_ip == "" || var.gateway_load_balancer_ip != local.kubeconfig_api_host
      error_message = "gateway_load_balancer_ip ${var.gateway_load_balancer_ip} is the address the kubeconfig reaches the API server at (${local.kubeconfig_server}). Giving it to the Gateway would take the control plane off the network."
    }
    precondition {
      condition     = length(local.gateway_ip_holders) == 0
      error_message = "gateway_load_balancer_ip ${var.gateway_load_balancer_ip} is already held by ${join(", ", local.gateway_ip_holders)}. Two Services announcing one address break both — pick a free one from the pool."
    }
  }

  depends_on = [kubectl_manifest.tls_certificate]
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
    spec = merge(
      {
        parentRefs = [local.gateway_parent]
        rules = [
          merge(
            {
              matches = [{ path = { type = "PathPrefix", value = "/api" } }]

              backendRefs = [
                {
                  name = kubernetes_service.server.metadata[0].name
                  port = 8080
                }
              ]
            },
            # `/api` carries both REST and the WebSocket upgrade, and the sync channel is held open
            # for as long as the shell is on screen. `0s` is the spec's spelling of "no timeout".
            # NGINX Gateway Fabric does not implement HTTPRoute timeouts and marks a route that uses
            # them as not accepted, so there the ProxySettingsPolicy below says the same thing.
            local.nginx_gateway ? {} : { timeouts = { request = "0s" } }
          ),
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
      },
      local.route_hostnames
    )
  })

  depends_on = [kubectl_manifest.gateway]
}

# ---------------------------------------------------------------------------------------------
# NGINX Gateway Fabric: the request body, and how long a response may take.
#
# nginx's `client_max_body_size` defaults to 1 MB, so without this every upload over a megabyte is a
# 413 from the gateway while `MAX_UPLOAD_BYTES` still says 256 MiB. The limit here is the server's
# own, rounded up, so the server stays the one that decides and says why.
#
# `proxy_read_timeout` defaults to 60 seconds. The sync socket is kept warm by pings well inside
# that, but a long request — an export being waited on, a large blob streaming out — is not, so an
# hour stands in for the `0s` the route above cannot carry here.
# ---------------------------------------------------------------------------------------------

resource "kubectl_manifest" "route_client_settings" {
  count = local.nginx_gateway ? 1 : 0

  yaml_body = yamlencode({
    apiVersion = "gateway.nginx.org/v1alpha1"
    kind       = "ClientSettingsPolicy"
    metadata = {
      name      = "note"
      namespace = local.namespace
      labels    = local.labels
    }
    spec = {
      targetRef = { group = "gateway.networking.k8s.io", kind = "HTTPRoute", name = "note" }
      body = {
        maxSize = "${ceil(var.max_upload_bytes / 1048576)}m"
        timeout = "300s"
      }
    }
  })

  depends_on = [kubectl_manifest.route]
}

resource "kubectl_manifest" "route_proxy_settings" {
  count = local.nginx_gateway ? 1 : 0

  yaml_body = yamlencode({
    apiVersion = "gateway.nginx.org/v1alpha1"
    kind       = "ProxySettingsPolicy"
    metadata = {
      name      = "note"
      namespace = local.namespace
      labels    = local.labels
    }
    spec = {
      targetRefs = [{ group = "gateway.networking.k8s.io", kind = "HTTPRoute", name = "note" }]
      timeout = {
        read = "3600s"
        send = "3600s"
      }
    }
  })

  depends_on = [kubectl_manifest.route]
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
    spec = merge(
      {
        parentRefs = [merge(local.gateway_parent, { sectionName = "http" })]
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
      },
      local.route_hostnames
    )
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
    spec = merge(
      {
        parentRefs = [local.gateway_parent]
        rules = [
          {
            matches = [{ path = { type = "PathPrefix", value = "/api/internal" } }]
          }
        ]
      },
      local.route_hostnames
    )
  })

  depends_on = [kubectl_manifest.gateway]
}
