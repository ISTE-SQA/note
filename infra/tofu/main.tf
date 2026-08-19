# The revision being deployed. This is what makes "apply" mean "build what is in the tree right now
# and push it": the script hashes HEAD together with any uncommitted change, so a dirty tree produces
# a different tag from the commit it sits on and the images are rebuilt rather than assumed current.
data "external" "source_revision" {
  program     = ["bash", "${path.module}/scripts/source-revision.sh"]
  working_dir = path.module

  query = {
    repo_root = var.repo_root
  }
}

locals {
  revision = var.image_revision != "" ? var.image_revision : data.external.source_revision.result.revision

  labels = {
    "app.kubernetes.io/part-of"    = "note"
    "app.kubernetes.io/managed-by" = "opentofu"
  }

  namespace = kubernetes_namespace.note.metadata[0].name

  # In-cluster addresses. The server and the plugin services only ever talk to each other over these.
  server_url        = "http://note-server.${local.namespace}.svc.cluster.local:8080"
  plugin_origin_url = "http://note-plugin-origin.${local.namespace}.svc.cluster.local"

  scheme        = var.ingress_tls_secret_name != "" ? "https" : "http"
  public_origin = var.public_origin != "" ? var.public_origin : "${local.scheme}://${var.ingress_host}"

  # The seven plugin backends (D9). `env` is the prefix the SDK builds its variable names from
  # (`serveTextProjection`), `port` is the service's own default, and `token_key` is the key this
  # deployment reads out of the Secret the bootstrap job writes.
  plugin_services = {
    mail       = { env = "MAIL", port = 4311, plugin_id = "dev.note.mail" }
    rocketchat = { env = "ROCKETCHAT", port = 4312, plugin_id = "dev.note.rocketchat" }
    mediawiki  = { env = "MEDIAWIKI", port = 4313, plugin_id = "dev.note.mediawiki" }
    literature = { env = "LITERATURE", port = 4314, plugin_id = "dev.note.literature" }
    table      = { env = "TABLE", port = 4315, plugin_id = "dev.note.table" }
    excalidraw = { env = "DRAWING", port = 4316, plugin_id = "dev.note.excalidraw" }
    calendar   = { env = "CALENDAR", port = 4317, plugin_id = "dev.note.calendar" }
  }

  enabled_plugin_services = {
    for name, spec in local.plugin_services : name => spec
    if contains(var.enabled_plugin_services, name)
  }

  # Passed to the plugin image build, because a manifest bakes its backend's URL in at build time.
  # Every service gets an address whether or not it is enabled: turning one off later must not
  # invalidate the image, and a manifest naming a Service that does not exist simply fails its RPC,
  # which is the same thing the platform already handles when a service is down.
  plugin_service_urls = {
    for name, spec in local.plugin_services :
    name => "http://note-svc-${name}.${var.namespace}.svc.cluster.local:${spec.port}"
  }
}

resource "kubernetes_namespace" "note" {
  metadata {
    name   = var.namespace
    labels = local.labels
  }
}
