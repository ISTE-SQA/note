output "url" {
  description = "Where the instance is."
  value       = local.public_origin
}

output "revision" {
  description = "The release that is deployed — the tag a pipeline published, or one publish-images.sh made."
  value       = local.revision
}

output "images" {
  description = "The image references the workloads actually pull — by digest unless pin_digests is off."
  value       = merge({ for name, ref in local.image : name => ref if ref != "" }, local.plugin_image)
}

output "registry" {
  description = "Where the images come from. The pipeline pushes here; the pods pull from here with the deploy token in note-registry-pull."
  value = {
    repository = local.image_repo
    tag        = var.image_tag
    pinned     = var.pin_digests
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
    address    = var.gateway_load_balancer_ip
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
  description = "The plugin backends that are running, and the address each manifest names — a short Service name, which resolves in whatever namespace this is deployed into."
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
