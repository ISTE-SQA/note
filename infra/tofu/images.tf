# Build and push, as part of apply.
#
# `docker_image` builds on the machine running OpenTofu; `docker_registry_image` pushes what was
# built. Both are keyed on `local.revision`, which changes whenever the working tree does — so a
# rebuilt tree is genuinely rebuilt and pushed here rather than silently deploying the last image
# that happened to carry the tag.
#
# Twelve images, one per deployable. The eight plugin backends are built from one parameterised
# stage (`--build-arg PLUGIN=<name>`) rather than one shared image: a plugin service's dependency
# tree is installed with `npm ci --workspace`, so it carries imapflow and nodemailer and carries no
# fastify, no drizzle-orm and none of the platform's compiled code. The spec's claim that a plugin
# service holds no database credential "because there is nothing here for one to open" is then true
# of the image as well as of its environment.

locals {
  image_names = {
    server        = "${var.registry_push_address}/${var.image_prefix}/server"
    render        = "${var.registry_push_address}/${var.image_prefix}/render"
    client        = "${var.registry_push_address}/${var.image_prefix}/client"
    plugin_origin = "${var.registry_push_address}/${var.image_prefix}/plugin-origin"
  }

  plugin_image_names = {
    for name, spec in local.plugin_services :
    name => "${var.registry_push_address}/${var.image_prefix}/plugin-${name}"
  }

  build_context = abspath(var.repo_root)

  # Only the plugin bundles care about these, but they are passed to every build so that one changed
  # Service address does not leave images built at different times disagreeing about where a backend
  # lives.
  #
  # Derived from `local.plugin_services` rather than written out, because the hand-written version
  # was one name short the day HyLiMo arrived: the plugin built with its manifest pointing at
  # `http://127.0.0.1:4318`, which in a pod is the pod itself. The RPC fails, nothing logs a
  # misconfiguration, and the diagram simply has no text projection. The `env` key is the prefix on
  # both sides — `<env>_SERVICE_URL` here and `<env>_SERVICE_PORT` in the Deployment — which is why
  # this can be a `for` at all.
  plugin_build_args = {
    for name, spec in local.plugin_services :
    "${spec.env}_SERVICE_URL" => local.plugin_service_urls[name]
  }
}

resource "docker_image" "server" {
  count = var.build_images ? 1 : 0
  name  = "${local.image_names.server}:${local.revision}"

  build {
    context    = local.build_context
    dockerfile = "infra/docker/Dockerfile"
    target     = "server"
    build_args = local.plugin_build_args
    label      = merge(local.labels, { "org.opencontainers.image.revision" = local.revision })
  }

  triggers = { revision = local.revision }

  # The local copy is the only thing a rebuild can reuse; removing it on destroy would mean the next
  # apply rebuilds every layer from the base image.
  keep_locally = true
}

resource "docker_image" "render" {
  count = var.build_images && var.enable_render_service ? 1 : 0
  name  = "${local.image_names.render}:${local.revision}"

  build {
    context    = local.build_context
    dockerfile = "infra/docker/Dockerfile"
    target     = "render"
    build_args = local.plugin_build_args
    label      = merge(local.labels, { "org.opencontainers.image.revision" = local.revision })
  }

  triggers     = { revision = local.revision }
  keep_locally = true
}

resource "docker_image" "client" {
  count = var.build_images ? 1 : 0
  name  = "${local.image_names.client}:${local.revision}"

  build {
    context    = local.build_context
    dockerfile = "infra/docker/Dockerfile"
    target     = "client"
    build_args = local.plugin_build_args
    label      = merge(local.labels, { "org.opencontainers.image.revision" = local.revision })
  }

  triggers     = { revision = local.revision }
  keep_locally = true
}

resource "docker_image" "plugin_origin" {
  count = var.build_images ? 1 : 0
  name  = "${local.image_names.plugin_origin}:${local.revision}"

  build {
    context    = local.build_context
    dockerfile = "infra/docker/Dockerfile"
    target     = "plugin-origin"
    build_args = local.plugin_build_args
    label      = merge(local.labels, { "org.opencontainers.image.revision" = local.revision })
  }

  triggers     = { revision = local.revision }
  keep_locally = true
}

# The plugin backends. Only the enabled ones are built — an image nothing runs is ten minutes of
# build time and a gigabyte of registry storage for nothing.
resource "docker_image" "plugin_service" {
  for_each = var.build_images ? local.enabled_plugin_services : {}

  name = "${local.plugin_image_names[each.key]}:${local.revision}"

  build {
    context    = local.build_context
    dockerfile = "infra/docker/Dockerfile"
    target     = "plugin-service"
    build_args = merge(local.plugin_build_args, { PLUGIN = each.key })
    label = merge(local.labels, {
      "org.opencontainers.image.revision" = local.revision
      "note.plugin"                       = each.value.plugin_id
    })
  }

  triggers     = { revision = local.revision }
  keep_locally = true
}

# ---------------------------------------------------------------------------------------------
# Push. These wait on the registry answering, not merely on its Deployment existing.
# ---------------------------------------------------------------------------------------------

resource "docker_registry_image" "server" {
  count                = var.build_images ? 1 : 0
  name                 = docker_image.server[0].name
  keep_remotely        = true
  insecure_skip_verify = var.registry_insecure

  triggers   = { revision = local.revision }
  depends_on = [terraform_data.registry_reachable]
}

resource "docker_registry_image" "render" {
  count                = var.build_images && var.enable_render_service ? 1 : 0
  name                 = docker_image.render[0].name
  keep_remotely        = true
  insecure_skip_verify = var.registry_insecure

  triggers   = { revision = local.revision }
  depends_on = [terraform_data.registry_reachable]
}

resource "docker_registry_image" "client" {
  count                = var.build_images ? 1 : 0
  name                 = docker_image.client[0].name
  keep_remotely        = true
  insecure_skip_verify = var.registry_insecure

  triggers   = { revision = local.revision }
  depends_on = [terraform_data.registry_reachable]
}

resource "docker_registry_image" "plugin_origin" {
  count                = var.build_images ? 1 : 0
  name                 = docker_image.plugin_origin[0].name
  keep_remotely        = true
  insecure_skip_verify = var.registry_insecure

  triggers   = { revision = local.revision }
  depends_on = [terraform_data.registry_reachable]
}

resource "docker_registry_image" "plugin_service" {
  for_each = var.build_images ? local.enabled_plugin_services : {}

  name                 = docker_image.plugin_service[each.key].name
  keep_remotely        = true
  insecure_skip_verify = var.registry_insecure

  triggers   = { revision = local.revision }
  depends_on = [terraform_data.registry_reachable]
}

locals {
  # Deployments reference the pushed digest rather than the tag. Two reasons: the kubelet never has to
  # decide whether its cached copy of a tag is current, and a rollout is forced exactly when the
  # content changed — which a mutable tag cannot express.
  image = {
    server = var.build_images ? (
      "${var.registry_pull_address}/${var.image_prefix}/server@${docker_registry_image.server[0].sha256_digest}"
    ) : "${var.registry_pull_address}/${var.image_prefix}/server:${local.revision}"

    render = var.build_images && var.enable_render_service ? (
      "${var.registry_pull_address}/${var.image_prefix}/render@${docker_registry_image.render[0].sha256_digest}"
    ) : "${var.registry_pull_address}/${var.image_prefix}/render:${local.revision}"

    client = var.build_images ? (
      "${var.registry_pull_address}/${var.image_prefix}/client@${docker_registry_image.client[0].sha256_digest}"
    ) : "${var.registry_pull_address}/${var.image_prefix}/client:${local.revision}"

    plugin_origin = var.build_images ? (
      "${var.registry_pull_address}/${var.image_prefix}/plugin-origin@${docker_registry_image.plugin_origin[0].sha256_digest}"
    ) : "${var.registry_pull_address}/${var.image_prefix}/plugin-origin:${local.revision}"
  }

  plugin_image = {
    for name, spec in local.enabled_plugin_services :
    name => var.build_images ? (
      "${var.registry_pull_address}/${var.image_prefix}/plugin-${name}@${docker_registry_image.plugin_service[name].sha256_digest}"
    ) : "${var.registry_pull_address}/${var.image_prefix}/plugin-${name}:${local.revision}"
  }
}
