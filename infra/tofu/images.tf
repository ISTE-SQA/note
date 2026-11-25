# Which images are deployed, and at what digest.
#
# Nothing here builds. `.gitlab-ci.yml` builds the twelve deployables on a release tag and pushes
# them to the project's registry; this resolves the tag being deployed to a digest and hands that to
# the workloads. `scripts/publish-images.sh` is the by-hand version of the same publish, for a
# revision nobody wants to tag.
#
# The digest, rather than the tag, for two reasons that have both been paid for here. The kubelet
# defaults `imagePullPolicy` to `IfNotPresent` for any tag that is not `latest`, so a node that has
# pulled `v1.0.0` once keeps serving that copy for ever — a re-cut tag is then a deployment running
# old code that looks new, visible only by comparing the registry's `Docker-Content-Digest` against
# `crictl images --digests` on the node. And a digest in the pod template means the rollout happens
# exactly when the content changed, which a mutable tag cannot express.

locals {
  # `<host>/<project path>[/<extra segment>]`, which is `CI_REGISTRY_IMAGE` in the pipeline plus
  # whatever `image_path_prefix` adds. `compact` so that the usual empty prefix does not leave a
  # double slash in every image name.
  image_repo = join("/", compact([
    var.gitlab_registry_host,
    var.gitlab_project_path,
    var.image_path_prefix,
  ]))

  # The image names, which are the pipeline's job names: the four platform images are their
  # Dockerfile stage, and a plugin backend is `plugin-<name>` built from the one parameterised stage.
  platform_images = compact([
    "server",
    "client",
    "plugin-origin",
    var.enable_render_service ? "render" : "",
  ])

  plugin_images = [for name, spec in local.enabled_plugin_services : "plugin-${name}"]

  deployed_images = concat(local.platform_images, local.plugin_images)
}

# One call, twelve HEADs. Splitting this into a data source per image would mean twelve token
# exchanges with GitLab on every plan; the script does the auth dance once and asks for each
# repository's scope in turn.
#
# It fails, by name, on an image the tag does not exist for — which is the plan failing rather than
# the cluster failing to pull, and is the whole reason it happens here.
data "external" "image_digests" {
  count = var.pin_digests ? 1 : 0

  program = [var.bash_program, "${path.module}/scripts/image-digests.sh"]

  query = {
    registry = var.gitlab_registry_host
    repo     = join("/", compact([var.gitlab_project_path, var.image_path_prefix]))
    tag      = var.image_tag
    images   = join(",", local.deployed_images)
    username = var.gitlab_registry_username
    token    = var.gitlab_registry_token
  }
}

locals {
  digests = var.pin_digests ? data.external.image_digests[0].result : {}

  # `image@sha256:…` when pinning, `image:tag` when not. The reference is built once here so that
  # nothing downstream has to know which of the two it is looking at.
  image_ref = {
    for name in local.deployed_images :
    name => var.pin_digests ? "${local.image_repo}/${name}@${local.digests[name]}" : "${local.image_repo}/${name}:${var.image_tag}"
  }

  image = {
    server        = local.image_ref["server"]
    client        = local.image_ref["client"]
    plugin_origin = local.image_ref["plugin-origin"]
    render        = var.enable_render_service ? local.image_ref["render"] : ""
  }

  plugin_image = {
    for name, spec in local.enabled_plugin_services :
    name => local.image_ref["plugin-${name}"]
  }
}
