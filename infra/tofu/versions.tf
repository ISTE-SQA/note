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
    address  = var.registry_push_address
    username = var.registry_username
    password = var.registry_password
  }
}
