output "url" {
  description = "Where the instance is."
  value       = local.public_origin
}

output "revision" {
  description = "The revision that was built and deployed. A `-dirty-` suffix means it was built from an uncommitted tree."
  value       = local.revision
}

output "images" {
  description = "The image references the workloads actually pull, by digest."
  value       = merge(local.image, local.plugin_image)
}

output "registry" {
  description = "Push and pull addresses of the in-cluster registry."
  value = {
    push = var.registry_push_address
    pull = var.registry_pull_address
  }
}

output "gateway" {
  description = "The Gateway the routes are attached to, and whether this configuration owns it. `kubectl -n <namespace> get gateway <name>` shows the address it was given and whether the listeners were programmed."
  value = {
    name       = var.gateway_name
    namespace  = local.gateway_namespace
    class      = var.gateway_class_name
    created    = var.create_gateway
    tls_secret = var.tls_secret_name
    listeners  = var.tls_secret_name != "" ? "http:${var.gateway_http_port}, https:${var.gateway_https_port}" : "http:${var.gateway_http_port}"
  }
}

output "s3_credentials" {
  description = "The object store's credentials, generated unless s3_access_key_id was set. Nothing outside the cluster needs them; this is here so that reaching the bucket by hand does not mean reading a Secret. `tofu output -json s3_credentials`."
  sensitive   = true
  value = {
    access_key_id     = local.s3_access_key_id
    secret_access_key = local.s3_secret_access_key
    bucket            = var.s3_bucket
    endpoint          = local.s3_endpoint
  }
}

output "plugin_services" {
  description = "The plugin backends that are running, and the in-cluster address each manifest names."
  value = {
    for name, spec in local.enabled_plugin_services :
    name => local.plugin_service_urls[name]
  }
}

output "next_steps" {
  value = <<-EOT
    Note is deployed at ${local.public_origin}.

    ${var.seed_admin_email != "" ? "Sign in as ${var.seed_admin_email} and change the password." : "No admin account was seeded. Set seed_admin_email and seed_admin_password, or run `kubectl -n ${local.namespace} run --rm -it seed --image=<server image> -- node packages/server/dist/cli/seed-admin.js`."}

    An installation is invitation-only: everyone else gets in through an invite issued from that account.
  EOT
}
