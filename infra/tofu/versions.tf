terraform {
  required_version = ">= 1.8.0"

  required_providers {
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 2.35"
    }
    # Builds and pushes the images. This is the reason the registry is stood up before anything that
    # consumes it: `docker_registry_image` pushes during apply, from the machine running OpenTofu.
    docker = {
      source  = "kreuzwerker/docker"
      version = "~> 3.6"
    }
    # Only for the CloudNativePG `Cluster`. `kubernetes_manifest` needs the CRD to exist at *plan*
    # time, which makes a plan against a cluster where the operator is not yet installed fail with an
    # error about the resource type rather than a diff — unhelpful, given the operator is installed
    # separately.
    kubectl = {
      source  = "alekc/kubectl"
      version = "~> 2.1"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}

provider "kubernetes" {
  # pathexpand, because the provider does not expand `~` itself and the default value has one.
  config_path    = pathexpand(var.kubeconfig_path)
  config_context = var.kube_context != "" ? var.kube_context : null
}

provider "kubectl" {
  config_path      = pathexpand(var.kubeconfig_path)
  config_context   = var.kube_context != "" ? var.kube_context : null
  load_config_file = true
}

# Credentials are variables rather than generated values on purpose: a provider block cannot depend on
# a resource that does not exist yet, so a `random_password` here would make the first plan fail with
# "Provider configuration not known". Set them in a tfvars file (see terraform.tfvars.example).
provider "docker" {
  registry_auth {
    # The scheme is not decoration. The push itself goes through the Docker daemon, which treats
    # `localhost` as insecure and succeeds; the digest the resource then reads back is fetched by the
    # provider's own HTTP client, which defaults to HTTPS and fails against a plain-HTTP registry:
    #
    #   Head "https://localhost:30500/v2/note/server/manifests/...":
    #   http: server gave HTTP response to HTTPS client
    #
    # `insecure_skip_verify` on the resources does not help — it skips certificate *verification*,
    # not TLS. So every image builds, every image pushes, and the apply fails at the last step of
    # each. Prefixing the address here is the only place the scheme can be stated.
    address  = "${var.registry_insecure ? "http://" : ""}${var.registry_push_address}"
    username = var.registry_username
    password = var.registry_password
  }
}
