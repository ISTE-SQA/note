# 0129 — The images come from the project's registry

- **Status:** accepted
- **Date:** 2026-09-06

## Context

Deploying an instance meant building it. `infra/tofu/images.tf` built twelve images on the machine
running `tofu apply`, pushed them into a `registry:2` Deployment inside the cluster, and rolled the
digests out — one command, no infrastructure outside the cluster, and nothing published anywhere.

Three things were wrong with that, and only the first was obvious.

**The apply host had to be a build host.** OpenTofu, Docker, the source tree, and the disk for a 7.5
GB build cache beside 2.97 GB of images. On a 48 GB box a first apply crossed
`nodefs.available<10%`, tainted the node `DiskPressure` and evicted pods — the in-cluster registry
among them, which was the one pod that could not go, since the images being pulled lived in it.

**What was deployed had no name.** The tag was `scripts/source-revision.sh`'s hash of `HEAD` plus any
uncommitted change, so the answer to "what is running" was a hash of a diff. It also meant a working
tree changing under you — another session, a watch task — rebuilt and re-pushed all twelve images on
every apply.

**The registry was a single point of failure with no backup.** A PVC on the same StorageClass as
everything else, holding the only copy of every image the cluster could pull, on the node that would
also be the one under disk pressure.

There is a GitLab instance with a project for this repository, and its container registry is enabled.
A pipeline can build.

## Options

**Keep building in the apply, push to GitLab instead of to the cluster.** The smallest change: one
address, one credential. It keeps the Docker daemon, the build cache and the disk problem on the
apply host, and keeps "what is running" as a hash of a diff.

**Build in CI, deploy a tag, keep an in-apply build path as well.** Two ways to produce an image,
which is the arrangement where the two disagree and nobody can say which one a cluster is on.

**Build in CI, deploy a tag, and nothing else.** An apply resolves the tag to a digest and rolls it
out. The dev loop — a change tried on a cluster without tagging a release — moves to an explicit
script rather than being a mode of the apply.

## Decision

The third. `.gitlab-ci.yml` builds the twelve deployables on a release tag (`v1.2.3`) and pushes them
to `CI_REGISTRY_IMAGE`; `infra/tofu` deploys `image_tag`, resolving each image to a digest at plan
time. The in-cluster registry, the htpasswd Secret, the PVC and the `kreuzwerker/docker` provider are
gone, and an apply needs no Docker.

Four decisions inside that one:

**kaniko, because the runner is unprivileged.** No `CAP_SYS_ADMIN`: dind dies at startup and buildah
fails unpacking the base layer even with `STORAGE_DRIVER=vfs` and `BUILDAH_ISOLATION=chroot`. kaniko
mounts nothing. It is also why the Dockerfile may not grow BuildKit syntax.

**The registry keeps two releases of each image.** The one deployed and the one to roll back to,
which is what the second is for. Twelve images are ~1.2 GB compressed per release, and nothing else
bounds a registry that a pipeline pushes to. Cleanup is by creation date rather than by version, so
it needs to know nothing about the tag convention; it deletes per tag and lists the repository again
afterwards, because GitLab's bulk `keep_n` endpoint is asynchronous and rate-limited to one call per
repository per hour and so can be neither verified nor re-run.

**The deployment pins digests.** `imagePullPolicy` defaults to `IfNotPresent`, so a node that has
pulled a tag keeps serving that copy — a re-cut tag is a deployment running old code that looks new.
Resolving at plan time also turns "that release was never published" into a plan that fails naming
the image rather than an `ImagePullBackOff` twenty minutes later.

**A plugin manifest names its backend by a short Service name.** The URL is baked in by `vite build`,
and the image is now built by a pipeline that cannot know the namespace it will be deployed into.
`http://note-svc-mail:4311` resolves through the pod's own search domain in every namespace, where
the fully-qualified name this used to pass as a build argument was right in one and silently wrong in
the rest — no error, no log line, just no text projection for those types (ADR 0036).

## Consequences

Deploying is a tag and a token. The apply host needs `kubectl`, `curl` and `jq`; the source tree is
not required, and neither is a Docker daemon or the disk that came with it. Changing `namespace` no
longer rebuilds anything.

A release is now a deliberate act, which is the point and also the cost: there is no way to deploy
"what is in the tree" any more. `infra/tofu/scripts/publish-images.sh` is the escape hatch — the old
build-and-push, run by hand, tagged from the working tree — and it pushes into the same registry, so
against a shared project its tags count towards the two that are kept.

A plan reaches the registry. Without a route to it, `pin_digests = false` deploys the tag and gives
the guarantee up.

The cluster now depends on GitLab being reachable to start a pod it has not cached, where before it
depended on a Deployment of its own. That is a trade of one availability risk for another, and the
one taken is the one with somebody else's backups behind it.

Reversing this means putting a registry back and giving the apply a build path again; nothing in the
application changed, and the Dockerfile is untouched.
