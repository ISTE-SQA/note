# 0129 — The images come from the project's registry, built by CI on a release tag

- **Status:** accepted
- **Date:** 2026-09-06
- **Related:** [0122](0122-a-restore-is-a-merge-not-a-rollback.md), [0130](0130-one-point-zero-is-the-floor.md), [0101](0101-installers-and-updates-come-from-the-instance.md), [0036](0036-a-containers-text-is-its-plugins-answer.md)

## Context

Deploying meant building: the OpenTofu configuration then in `infra/tofu` built every image on the machine
running `tofu apply`, pushed them into a `registry:2` Deployment inside the cluster, and rolled out the
digests. Three problems:

- **The apply host had to be a build host** — Docker, the source tree, a 7.5 GB build cache beside 3 GB of
  images. A first apply on a 48 GB box tainted the node `DiskPressure` and evicted pods, including the
  in-cluster registry that held the images being pulled.
- **What was deployed had no name** — the tag was a hash of `HEAD` plus uncommitted changes, and a working
  tree changing under you rebuilt and re-pushed everything on every apply.
- **The registry was a single point of failure with no backup** — one PVC holding the only copy of every
  image, on the node most likely to be under disk pressure.

The project's host has a container registry and a pipeline that can build.

## Options

- **Build in the deployment, push to the registry** — keeps Docker, the cache and the disk problem on the
  deploying host, and "what is running" stays a hash of a diff.
- **Build in CI and keep a deploy-time build path too** — two ways to produce an image, which is where they
  disagree and nobody can say which a cluster runs.

## Decision

**CI builds, the deployment deploys a tag, and nothing else produces an image.**
`.github/workflows/release.yml` builds every deployable on a release tag (`v1.2.3`) and publishes it to
GitHub's container registry as `ghcr.io/iste-sqa/note/<image>:<tag>` and `:latest`, and then the Helm chart
in `charts/note` beside them (`oci://ghcr.io/iste-sqa/note/charts/note`), versioned as the tag. The chart
deploys a tag, `image.tag`, by default its `appVersion`, so the published chart defaults to the registry and
the release its images were published for.

- **One script does the work**, `scripts/release-images.sh`: it builds the three platform images and one per
  first-party plugin (every directory under `packages/plugins` but the two fixtures, so the list is not kept
  twice; ADR 0233), runs a check in
  each, and pushes only once every image is built and checked. A release whose eighth image fails publishes
  none, rather than a set that does not fit together. Run by hand without `--push`, it is the same build.
- **The checks ask what the CMD needs**: the server resolves every declared dependency, a plugin service is
  started under a timeout and its output searched for a failed import, and every plugin image holds its
  bundle's `plugin.json`. An image can build green and be unusable, because `npm ci` treats a workspace
  whose directory is absent as one that does not exist.
- **Every release stays in the registry.** Nothing sweeps old tags, so a rollback can go back as far as
  needed.
- **A plugin's backend is named by a short Service name** (`http://note-svc-mail:4311`), the default of the
  `*_SERVICE_URL` build arguments in `infra/docker/Dockerfile`. The URL is baked in by `vite build`, which
  cannot know the namespace; a fully-qualified name is right in one namespace and silently wrong in the rest
  (no error, just no text projection for those types). A deployment names its Services that way.

### What a release trusts

A release refuses a tag whose commit is not an ancestor of `main`. That stops a mistaken tag, not a
malicious one — a tag runs its own commit's workflow — so the authority is GitHub's: a tag ruleset on `v*`
and required reviewers on the `release` environment, which hold the signing key (security review 2026-12-14, M16). Every
action is pinned by commit, and `check.yml`'s token reads only (L48).

The packaged chart pins all sixteen images by digest (`image.digests`), applied only while an image runs
at the chart's appVersion; `:latest` moves only for `vX.Y.Z`. A separate job, the only one with
`id-token: write`, attests the images' and the chart's provenance (M17). The chart's NetworkPolicies are
default-deny with one allow per component, plugin services' egress kept off cluster addresses; they stay
off by default because a CNI that does not enforce them fails silently (M19). Redis and RustFS run as
non-root with a read-only root (L47).

## Consequences

- Deploying is a tag and a pull credential. The deploying host needs no source tree and no Docker.
- A release is a deliberate act; there is no deploying "what is in the tree". Trying an untagged change on a
  cluster means a tag of its own (`v1.2.3-try.1`), which stays in the registry like any other.
- The release workflow runs no tests. `check.yml` runs them on the push to `main` the tagged commit came from.
- The packages start private; a cluster pulls with a `read:packages` token, or the packages are made public.
- The cluster depends on GitHub to start a pod whose image it has not cached: one availability risk traded
  for another, with somebody else's backups behind it.

## History

- 2026-09-06: GitLab CI built the images with kaniko (the runner was unprivileged, so the Dockerfile kept no
  BuildKit syntax) and pushed them to the GitLab project's registry, which a cleanup job cut to two releases
  per image; `infra/tofu` deployed `image_tag`, pinned to digests resolved at plan time.
- 2026-12-02: The repository moved to GitHub. GitHub Actions builds the images and publishes them to GHCR,
  checked before any is pushed, and every release is kept; `.gitlab-ci.yml`, the registry cleanup and
  `infra/tofu` are gone. The deployment is the Helm chart in `charts/note`, published with each release.
- 2026-12-03: `plugin-origin` is gone; every first-party plugin is an image of its own, sixteen in all
  (ADR 0233).
- 2026-12-15: Tags must be on `main`; images pinned by digest and attested; per-component NetworkPolicies; Redis and RustFS non-root (security review 2026-12-14).
- 2026-12-18: `Chart.yaml`'s `version` and `appVersion` are the tag's alone. They were bumped by hand
  in the release commit as well, which drifted at once: five releases ran with `1.0.55` committed, so
  `helm list` named a version that was never built while the published chart was stamped correctly.
  Committed as `0.0.0` now, which makes a checkout deployed without `image.tag` fail on a tag that
  does not exist rather than quietly name another release.
