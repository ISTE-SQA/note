#!/usr/bin/env bash
# Builds and pushes the twelve images by hand, to the same place the pipeline pushes them.
#
# The pipeline is how releases are published. This is for the other case: a change that is not worth
# tagging, being tried on a real cluster. It builds with the local Docker daemon rather than kaniko —
# there is no runner here to be unprivileged for — and tags with `source-revision.sh`, which hashes
# HEAD together with any uncommitted change, so a dirty tree gets a tag of its own and the same dirty
# tree twice gets the same one.
#
#     ./publish-images.sh                       # everything, tagged from the working tree
#     ./publish-images.sh --tag scratch-1       # a name of your own
#     ./publish-images.sh server plugin-mail    # only these
#
# Then deploy what it prints:
#
#     tofu apply -var image_tag=<tag>
#
# `docker login <registry host>` first. A deploy token with `write_registry` is enough, and is not
# the token the cluster pulls with — that one only reads.
#
# The registry cleanup keeps the two most recent tags of each image and deletes the rest, and it
# sorts by date rather than by name — so a hand-pushed tag is a release as far as it is concerned,
# and pushing three of them sweeps a release. Prefer a cluster of your own for this, or expect to
# re-apply the tag you meant to keep.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../../.." && pwd)"

registry="${NOTE_REGISTRY:-}"
project="${NOTE_REGISTRY_PROJECT:-}"
tag=""
targets=()

while [ $# -gt 0 ]; do
    case "$1" in
        --tag) tag="$2"; shift 2 ;;
        --registry) registry="$2"; shift 2 ;;
        --project) project="$2"; shift 2 ;;
        --repo-root) repo_root="$2"; shift 2 ;;
        -h | --help) sed -n '2,25p' "${BASH_SOURCE[0]}"; exit 0 ;;
        *) targets+=("$1"); shift ;;
    esac
done

# The values in terraform.tfvars are the ones that matter, so read them rather than asking for the
# same two strings again. An explicit flag or environment variable still wins.
tfvars="$here/../terraform.tfvars"
read_tfvar() {
    [ -f "$tfvars" ] || return 0
    sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$tfvars" | tail -n1
}
[ -n "$registry" ] || registry="$(read_tfvar gitlab_registry_host)"
[ -n "$project" ] || project="$(read_tfvar gitlab_project_path)"
[ -n "$registry" ] || registry="registry.gitlab.com"

if [ -z "$project" ]; then
    echo "No project path. Set gitlab_project_path in terraform.tfvars, or pass --project group/note." >&2
    exit 1
fi

prefix="$(read_tfvar image_path_prefix)"
repo="$registry/$project${prefix:+/$prefix}"

if [ -z "$tag" ]; then
    tag="$(jq -n --arg r "$repo_root" '{repo_root: $r}' | bash "$here/source-revision.sh" | jq -r .revision)"
fi

# The four platform images are their own Dockerfile stage; the eight backends come from the one
# parameterised stage, `--build-arg PLUGIN=<name>`. The same twelve as `.gitlab-ci.yml`, which is
# the file to change when a backend is added.
platform=(server client plugin-origin render)
plugins=(calendar excalidraw hylimo literature mail mediawiki rocketchat table)

if [ ${#targets[@]} -eq 0 ]; then
    targets=("${platform[@]}")
    for name in "${plugins[@]}"; do targets+=("plugin-$name"); done
fi

echo "repository: $repo"
echo "tag:        $tag"
echo "images:     ${targets[*]}"
echo

# No build arguments for the plugin service URLs, deliberately. A manifest names its backend by a
# short Service name (`http://note-svc-mail:4311`, the Dockerfile's default), which resolves through
# the pod's search domain in whatever namespace it is deployed into. Passing a fully-qualified name
# here would bake in one namespace and be silently wrong in every other.
for image in "${targets[@]}"; do
    case "$image" in
        plugin-*)
            plugin="${image#plugin-}"
            if [[ ! " ${plugins[*]} " == *" $plugin "* ]]; then
                echo "unknown plugin backend: $plugin" >&2
                exit 1
            fi
            build_args=(--target plugin-service --build-arg "PLUGIN=$plugin")
            ;;
        *)
            if [[ ! " ${platform[*]} " == *" $image "* ]]; then
                echo "unknown image: $image" >&2
                exit 1
            fi
            build_args=(--target "$image")
            ;;
    esac

    echo "==> $repo/$image:$tag"
    docker build \
        --file "$repo_root/infra/docker/Dockerfile" \
        "${build_args[@]}" \
        --label "org.opencontainers.image.revision=$tag" \
        --label "org.opencontainers.image.version=$tag" \
        --tag "$repo/$image:$tag" \
        "$repo_root"
    docker push "$repo/$image:$tag"
done

echo
echo "Deploy it with:  tofu apply -var image_tag=$tag"
