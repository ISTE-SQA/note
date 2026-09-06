# The revision being deployed is now a release tag and nothing else.
#
# It used to be computed: `scripts/source-revision.sh` hashed HEAD together with any uncommitted
# change, because an apply built the working tree and pushing "the last commit" while the tree said
# something else was how you spent an afternoon debugging code that was not running. Nothing here
# builds any more — `.gitlab-ci.yml` does, on a tag — so the question the hash answered no longer
# arises, and the answer to "what is running" is the tag somebody chose to release. The script is
# still there, used by `scripts/publish-images.sh` for a by-hand publish.

locals {
  # Named `revision` because it is what the `note/revision` annotation carries and what the
  # bootstrap Jobs are suffixed with — both of which want "which build is this", and a release tag
  # is a better answer to that than a hash was.
  revision = var.image_tag

  labels = {
    "app.kubernetes.io/part-of"    = "note"
    "app.kubernetes.io/managed-by" = "opentofu"
  }

  namespace = kubernetes_namespace.note.metadata[0].name

  # In-cluster addresses. The server and the plugin services only ever talk to each other over these.
  server_url        = "http://note-server.${local.namespace}.svc.cluster.local:8080"
  plugin_origin_url = "http://note-plugin-origin.${local.namespace}.svc.cluster.local"

  scheme        = var.tls_secret_name != "" ? "https" : "http"
  public_origin = var.public_origin != "" ? var.public_origin : "${local.scheme}://${var.public_host}"

  # The plugin backends (D9), and the only place they are enumerated.
  #
  # `env` is the prefix the SDK builds its variable names from (`serveTextProjection` reads
  # `<env>_SERVICE_PORT` and `<env>_SERVICE_TOKEN`); it is also the prefix of the build argument that
  # bakes the backend's address into the plugin's manifest, which is why `excalidraw` is `DRAWING`.
  # `port` is the service's own default. `plugin_id` is what the bootstrap job asks the platform to
  # mint a token for.
  #
  # Everything downstream is derived from this map — the build arguments, the images, the
  # Deployments, the Services, the token job's list — so adding a backend is adding a line here and
  # a line in `enabled_plugin_services`.
  plugin_services = {
    mail       = { env = "MAIL", port = 4311, plugin_id = "dev.note.mail" }
    rocketchat = { env = "ROCKETCHAT", port = 4312, plugin_id = "dev.note.rocketchat" }
    mediawiki  = { env = "MEDIAWIKI", port = 4313, plugin_id = "dev.note.mediawiki" }
    literature = { env = "LITERATURE", port = 4314, plugin_id = "dev.note.literature" }
    table      = { env = "TABLE", port = 4315, plugin_id = "dev.note.table" }
    excalidraw = { env = "DRAWING", port = 4316, plugin_id = "dev.note.excalidraw" }
    calendar   = { env = "CALENDAR", port = 4317, plugin_id = "dev.note.calendar" }
    hylimo     = { env = "HYLIMO", port = 4318, plugin_id = "dev.note.hylimo" }
  }

  enabled_plugin_services = {
    for name, spec in local.plugin_services : name => spec
    if contains(var.enabled_plugin_services, name)
  }

  # What a particular backend needs beyond the common set, by name.
  #
  # The two allowlists belong **here** and not in the server's environment, which is where they were.
  # `MEDIAWIKI_ALLOWED_HOSTS` and `ROCKETCHAT_ALLOWED_HOSTS` are read by
  # `packages/plugins/*/service/*.ts` and by nothing else — the server's config schema does not
  # declare them, and the server is the process that never makes the outbound call. Set on the server
  # they were inert, so an operator who named their wiki got an instance that would still reach any
  # wiki at all, silently, which is the opposite of what they asked for.
  plugin_service_env = {
    calendar = {
      CALENDAR_TIMEZONE = var.calendar_timezone
      CALENDAR_LOCALE   = var.calendar_locale
    }
    literature = {
      LITERATURE_CONTACT = var.literature_contact
    }
    mediawiki = {
      MEDIAWIKI_ALLOWED_HOSTS = var.mediawiki_allowed_hosts
    }
    rocketchat = {
      ROCKETCHAT_ALLOWED_HOSTS = var.rocketchat_allowed_hosts
    }
  }

  # What a plugin manifest names as its backend, and it is a **short** Service name rather than a
  # fully-qualified one. The URL is baked into the manifest by `vite build`, so it is decided by
  # whoever builds the image — which is now a pipeline that knows nothing about the namespace this
  # will be deployed into. The short name resolves through the pod's own search domain, so it is
  # correct in every namespace, where the FQDN this used to pass as a build argument was correct in
  # exactly one and silently wrong in the others.
  #
  # These are the Dockerfile's defaults (`MAIL_SERVICE_URL` and friends), restated here so that the
  # `plugin_services` output says what a manifest actually contains. Changing `namespace` no longer
  # rebuilds anything.
  plugin_service_urls = {
    for name, spec in local.plugin_services :
    name => "http://note-svc-${name}:${spec.port}"
  }
}

resource "kubernetes_namespace" "note" {
  metadata {
    name   = var.namespace
    labels = local.labels
  }
}
