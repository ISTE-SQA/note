# The container registry, in the cluster.
#
# Nothing here is published anywhere: the images are built on the machine running `tofu apply` and
# pushed straight into this Deployment, and the cluster pulls from the same address. The one thing to
# understand about that address is why it can be `localhost:30500` at both ends — a NodePort is bound
# on every node, so containerd resolving `localhost` reaches the registry the same way the build host
# does through k3d's mapped port. Two different addresses would mean two different image references
# for one image, and a digest pinned from the push side would not resolve on the pull side.

resource "kubernetes_secret" "registry_htpasswd" {
  metadata {
    name      = "note-registry-htpasswd"
    namespace = local.namespace
    labels    = local.labels
  }

  data = {
    htpasswd = "${var.registry_username}:${var.registry_password_bcrypt}"
  }
}

resource "kubernetes_persistent_volume_claim" "registry" {
  metadata {
    name      = "note-registry-data"
    namespace = local.namespace
    labels    = local.labels
  }

  spec {
    access_modes       = ["ReadWriteOnce"]
    storage_class_name = var.storage_class_name != "" ? var.storage_class_name : null

    resources {
      requests = {
        storage = var.registry_storage_size
      }
    }
  }

  # A PVC on a WaitForFirstConsumer StorageClass (k3s's local-path, among others) stays Pending until
  # a pod schedules against it, and OpenTofu would otherwise wait for a Bound it will never see.
  wait_until_bound = false
}

resource "kubernetes_deployment" "registry" {
  metadata {
    name      = "note-registry"
    namespace = local.namespace
    labels    = merge(local.labels, { "app.kubernetes.io/name" = "registry" })
  }

  spec {
    replicas = 1

    selector {
      match_labels = { "app.kubernetes.io/name" = "registry" }
    }

    strategy {
      # The blob store is ReadWriteOnce, so two replicas cannot both mount it — a rolling update
      # would deadlock on the new pod waiting for a volume the old one still holds.
      type = "Recreate"
    }

    template {
      metadata {
        labels = merge(local.labels, { "app.kubernetes.io/name" = "registry" })
      }

      spec {
        container {
          name  = "registry"
          image = "registry:2.8.3"

          port {
            name           = "registry"
            container_port = 5000
          }

          env {
            name  = "REGISTRY_AUTH"
            value = "htpasswd"
          }
          env {
            name  = "REGISTRY_AUTH_HTPASSWD_REALM"
            value = "note"
          }
          env {
            name  = "REGISTRY_AUTH_HTPASSWD_PATH"
            value = "/auth/htpasswd"
          }
          env {
            name  = "REGISTRY_STORAGE_FILESYSTEM_ROOTDIRECTORY"
            value = "/var/lib/registry"
          }
          env {
            # Without this, deleting a manifest is impossible and the only way to reclaim space is to
            # delete the volume. Twelve images a revision, ~1.2Gi compressed, fills 20Gi faster than it sounds.
            name  = "REGISTRY_STORAGE_DELETE_ENABLED"
            value = "true"
          }

          volume_mount {
            name       = "auth"
            mount_path = "/auth"
            read_only  = true
          }
          volume_mount {
            name       = "data"
            mount_path = "/var/lib/registry"
          }

          # `/v2/` answers 401 to an unauthenticated request, which a httpGet probe counts as failure.
          # What is being asked is whether the port answers at all.
          liveness_probe {
            tcp_socket { port = 5000 }
            initial_delay_seconds = 5
            period_seconds        = 20
          }
          readiness_probe {
            tcp_socket { port = 5000 }
            initial_delay_seconds = 2
            period_seconds        = 5
          }

          resources {
            requests = { cpu = "50m", memory = "128Mi" }
            limits   = { cpu = "1", memory = "1Gi" }
          }
        }

        volume {
          name = "auth"
          secret {
            secret_name = kubernetes_secret.registry_htpasswd.metadata[0].name
          }
        }
        volume {
          name = "data"
          persistent_volume_claim {
            claim_name = kubernetes_persistent_volume_claim.registry.metadata[0].name
          }
        }
      }
    }
  }

  wait_for_rollout = true
}

resource "kubernetes_service" "registry" {
  metadata {
    name      = "note-registry"
    namespace = local.namespace
    labels    = merge(local.labels, { "app.kubernetes.io/name" = "registry" })
  }

  spec {
    type     = var.registry_expose == "nodeport" ? "NodePort" : "ClusterIP"
    selector = { "app.kubernetes.io/name" = "registry" }

    port {
      name        = "registry"
      port        = 5000
      target_port = 5000
      node_port   = var.registry_expose == "nodeport" ? var.registry_node_port : null
    }
  }
}

# Push happens from the machine running OpenTofu, so "the Deployment rolled out" is not enough — the
# NodePort has to actually answer there. Without this, the first apply races: the images start
# building while the registry is still starting, and the push at the end of a five-minute build fails
# on a connection refused.
resource "terraform_data" "registry_reachable" {
  triggers_replace = {
    address  = var.registry_push_address
    revision = local.revision
  }

  provisioner "local-exec" {
    interpreter = ["bash", "-c"]
    command     = <<-EOT
      set -euo pipefail
      scheme=${var.registry_insecure ? "http" : "https"}
      for attempt in $(seq 1 60); do
        code=$(curl -s -o /dev/null -w '%%{http_code}' --max-time 5 \
          "$scheme://${var.registry_push_address}/v2/" || true)
        # 401 is the healthy answer: the registry is up and is asking for the credentials it was
        # configured to require.
        if [ "$code" = "401" ] || [ "$code" = "200" ]; then
          echo "registry answering at ${var.registry_push_address} (HTTP $code)"
          exit 0
        fi
        sleep 2
      done
      echo "registry at ${var.registry_push_address} did not answer within 120s" >&2
      exit 1
    EOT
  }

  depends_on = [kubernetes_service.registry, kubernetes_deployment.registry]
}

# What the kubelet authenticates with when pulling. Same credentials as the push, different encoding.
resource "kubernetes_secret" "registry_pull" {
  metadata {
    name      = "note-registry-pull"
    namespace = local.namespace
    labels    = local.labels
  }

  type = "kubernetes.io/dockerconfigjson"

  data = {
    ".dockerconfigjson" = jsonencode({
      auths = {
        (var.registry_pull_address) = {
          username = var.registry_username
          password = var.registry_password
          auth     = base64encode("${var.registry_username}:${var.registry_password}")
        }
      }
    })
  }
}
