# What the cluster pulls with.
#
# The registry is the GitLab project's own, so this configuration runs nothing: there is no
# Deployment, no PVC, no htpasswd file and no NodePort here any more. What is left is the one thing
# the cluster genuinely needs, which is a credential — every pod template in this namespace names
# this Secret in `imagePullSecrets`.
#
# A **deploy token** with `read_registry` (Settings → Repository → Deploy tokens) is what belongs in
# it. It is scoped to the registry and to one project and can be given an expiry, where a personal
# access token puts its owner's whole account into a Secret that every pod in the namespace can be
# made to mount. The pipeline pushes with `CI_REGISTRY_USER`/`CI_REGISTRY_PASSWORD`, which are the
# job's own credentials and never leave GitLab; nothing shares a credential with it.
#
# The key is the registry hostname alone — no scheme, no path. containerd matches the pull's
# registry host against these keys as strings, and `https://registry.example.com` or a key carrying
# the project path both fail to match, which shows up as `ImagePullBackOff` with `401 Unauthorized`
# on an image whose address is plainly right.

resource "kubernetes_secret" "registry_pull" {
  metadata {
    name      = "note-registry-pull"
    namespace = local.namespace
    labels    = local.labels
  }

  type = "kubernetes.io/dockerconfigjson"

  data = {
    ".dockerconfigjson" = jsonencode({
      auths = {
        (var.gitlab_registry_host) = {
          username = var.gitlab_registry_username
          password = var.gitlab_registry_token
          auth     = base64encode("${var.gitlab_registry_username}:${var.gitlab_registry_token}")
        }
      }
    })
  }
}
