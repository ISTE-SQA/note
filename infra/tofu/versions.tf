terraform {
  # 1.9 is the floor because `llm_base_url`'s validation references `llm_provider`, and
  # cross-variable validation landed in Terraform 1.9 / OpenTofu 1.9.
  required_version = ">= 1.9.0"

  required_providers {
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 2.35"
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
    # Resolves each release tag to a digest against the registry, in `images.tf`. It was implicit
    # before — `data "external"` needs no declaration — and is named here because a plan now depends
    # on it reaching GitLab.
    external = {
      source  = "hashicorp/external"
      version = "~> 2.3"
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
