# 0129 — The images come from the project's registry, built by CI on a release tag

- **Status:** accepted
- **Date:** 2026-09-06
- **Related:** [0122](0122-a-restore-is-a-merge-not-a-rollback.md), [0130](0130-one-point-zero-is-the-floor.md), [0101](0101-installers-and-updates-come-from-the-instance.md), [0036](0036-a-containers-text-is-its-plugins-answer.md)

## Context

Deploying meant building: `infra/tofu/images.tf` built every image on the machine running `tofu apply`,
pushed them into a `registry:2` Deployment inside the cluster, and rolled out the digests. Three problems:

- **The apply host had to be a build host** — Docker, the source tree, a 7.5 GB build cache beside 3 GB of
  images. A first apply on a 48 GB box tainted the node `DiskPressure` and evicted pods, including the
  in-cluster registry that held the images being pulled.
- **What was deployed had no name** — the tag was a hash of `HEAD` plus uncommitted changes, and a working
  tree changing under you rebuilt and re-pushed everything on every apply.
- **The registry was a single point of failure with no backup** — one PVC holding the only copy of every
  image, on the node most likely to be under disk pressure.

The project's GitLab has a container registry and a pipeline that can build.

## Options

- **Build in the apply, push to GitLab** — keeps Docker, the cache and the disk problem on the apply host,
  and "what is running" stays a hash of a diff.
- **Build in CI and keep an in-apply build path too** — two ways to produce an image, which is where they
  disagree and nobody can say which a cluster runs.

## Decision

**CI builds, the apply deploys a tag, and nothing else produces an image.** `.gitlab-ci.yml` builds every
deployable on a release tag (`v1.2.3`) and pushes to `CI_REGISTRY_IMAGE`; `infra/tofu` deploys `image_tag`.
The in-cluster registry, its htpasswd Secret and PVC, and the `kreuzwerker/docker` provider are gone. Pods
pull with a `read_registry` deploy token.

- **kaniko, because the runner is unprivileged.** No `CAP_SYS_ADMIN`: dind dies at startup and buildah fails
  unpacking the base layer. kaniko mounts nothing (the maintained `osscontainertools` fork; Google archived
  the original). **The Dockerfile may not grow BuildKit syntax.**
- **The registry keeps two releases of each image** (`cleanup-registry`): the deployed one and the one to
  roll back to. Cleanup is by creation date, so it knows nothing about the tag convention; it deletes per tag
  and re-lists, because GitLab's bulk `keep_n` endpoint is asynchronous and rate-limited to once an hour per
  repository, so it can be neither verified nor re-run. The layer cache keeps exactly what the latest release
  used.
- **The deployment pins digests**, resolved at plan time (`pin_digests`, `scripts/image-digests.sh`).
  `IfNotPresent` would keep serving a node's cached copy of a re-cut tag; and resolving at plan time turns an
  unpublished release into a failed plan naming the image, not an `ImagePullBackOff` twenty minutes later.
- **A plugin's backend is named by a short Service name** (`http://note-svc-mail:4311`), the default of the
  `*_SERVICE_URL` build arguments in `infra/docker/Dockerfile`. The URL is baked in by `vite build`, which cannot know the namespace; a
  fully-qualified name is right in one namespace and silently wrong in the rest — no error, just no text
  projection for those types.

## Consequences

- Deploying is a tag and a token. The apply host needs `kubectl`, `curl` and `jq`; no source tree, no Docker.
  Changing `namespace` rebuilds nothing.
- A release is a deliberate act; there is no deploying "what is in the tree".
  `infra/tofu/scripts/publish-images.sh` is the hand-run escape hatch, tagged from the working tree, and its
  tags count towards the two kept.
- A plan reaches the registry. Without a route to it, `pin_digests = false` deploys the tag and gives up the
  guarantee.
- The cluster depends on GitLab to start a pod whose image it has not cached — one availability risk traded
  for another, with somebody else's backups behind it.
