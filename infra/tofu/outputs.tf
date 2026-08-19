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
