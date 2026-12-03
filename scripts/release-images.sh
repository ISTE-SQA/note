#!/usr/bin/env bash
# Builds the twelve deployable images from infra/docker/Dockerfile, checks that each one is usable,
# and with --push publishes them. `.github/workflows/release.yml` runs it on a release tag (ADR 0129);
# run by hand without --push it is the same build and the same checks, on the local Docker daemon.
#
#   scripts/release-images.sh v1.2.3 [--push] [image …]
#
# The images: server, client, plugin-origin, render, and plugin-<name> for every plugin with a
# backend (a `service/` directory under packages/plugins). Naming some builds only those, e.g.
# `scripts/release-images.sh v0.0.0-try server plugin-table`.
#
# Each is tagged `$IMAGE_PREFIX/<image>:<tag>` and `:latest`. IMAGE_PREFIX defaults to
# `ghcr.io/$GITHUB_REPOSITORY` in Actions and to `note-local` elsewhere, lowercased, since a
# registry refuses capitals and the repository is `ISTE-SQA/note`.
#
# Nothing is pushed until every image has been built and checked, so a release whose eighth image
# fails publishes none of them rather than a set that does not fit together.
#
# The checks run each image with its own files and ask what its CMD needs: an image can build green
# and still be unusable, because `npm ci` treats a workspace whose directory is absent as one that
# does not exist. It succeeds, installs a smaller tree, and the image throws on its first import.
set -euo pipefail

cd "$(dirname "$0")/.."

tag=""
push=false
only=()
for arg in "$@"; do
    case "$arg" in
        --push) push=true ;;
        -h | --help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        -*) echo "unknown option $arg" >&2; exit 2 ;;
        *) if [ -z "$tag" ]; then tag="$arg"; else only+=("$arg"); fi ;;
    esac
done
[ -n "$tag" ] || { echo "usage: scripts/release-images.sh <tag> [--push] [image …]" >&2; exit 2; }

if [ -n "${GITHUB_REPOSITORY:-}" ]; then default_prefix="ghcr.io/$GITHUB_REPOSITORY"; else default_prefix="note-local"; fi
prefix=$(printf '%s' "${IMAGE_PREFIX:-$default_prefix}" | tr '[:upper:]' '[:lower:]')
source_url="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-iste-sqa/note}"
revision=$(git rev-parse HEAD)

plugins=()
for dir in packages/plugins/*/service; do plugins+=("$(basename "$(dirname "$dir")")"); done
images=(server client plugin-origin render)
for plugin in "${plugins[@]}"; do images+=("plugin-$plugin"); done
if [ "${#only[@]}" -gt 0 ]; then
    for name in "${only[@]}"; do
        printf '%s\n' "${images[@]}" | grep -qx "$name" || { echo "no image called $name" >&2; exit 2; }
    done
    images=("${only[@]}")
fi

# The image's own shell, not its CMD: what each check runs is a question about the files in it.
inside() { docker run --rm --entrypoint sh "$1" -c "$2"; }

check() {
    local name=$1 ref=$2
    case "$name" in
        server)
            # Resolving every declared dependency is the check; importing index.js would start a server.
            inside "$ref" 'cd /app && node --experimental-import-meta-resolve /opt/check-runtime-deps.mjs packages/server &&
                test -d packages/server/drizzle && test -f packages/server/dist/index.js && test -d /app/bootstrap' ;;
        client)
            inside "$ref" 'test -s /usr/share/nginx/html/index.html && ls /usr/share/nginx/html/assets/*.js > /dev/null' ;;
        plugin-origin)
            # A bundle without a manifest is a 404 at install time, not anything a build says.
            inside "$ref" 'found=0
                for dir in /usr/share/nginx/html/*/; do
                    test -s "$dir/plugin.json" || { echo "no plugin.json in $dir" >&2; exit 1; }
                    found=$((found + 1))
                done
                echo "$found plugin bundles"; test "$found" -ge 13' ;;
        render)
            inside "$ref" 'test -f /app/packages/render-service/dist/index.js' ;;
        plugin-*)
            # What the CMD runs, under a timeout. It either listens or complains about the token it was
            # not given; both mean every import resolved. The failure looked for names itself.
            local plugin=${name#plugin-}
            inside "$ref" "test -f /app/packages/plugins/$plugin/lib/service.js &&
                cd /app && { timeout -s KILL 45 node --enable-source-maps packages/plugins/$plugin/lib/service.js > /tmp/out 2>&1 || true; } &&
                cat /tmp/out && ! grep -qE 'Cannot find (module|package)|ERR_MODULE_NOT_FOUND|ERR_UNSUPPORTED_DIR_IMPORT|SyntaxError' /tmp/out" ;;
    esac
}

for name in "${images[@]}"; do
    ref="$prefix/$name:$tag"
    args=(--file infra/docker/Dockerfile
        --label "org.opencontainers.image.source=$source_url"
        --label "org.opencontainers.image.revision=$revision"
        --label "org.opencontainers.image.version=$tag"
        --tag "$ref" --tag "$prefix/$name:latest")
    # plugin-origin first: it is a target of its own, and `plugin-*` would build it as the backend of
    # a plugin called "origin", which does not exist (the first release run on GitHub, v0.99.0).
    case "$name" in
        plugin-origin) args+=(--target plugin-origin) ;;
        plugin-*) args+=(--target plugin-service --build-arg "PLUGIN=${name#plugin-}" --label "note.plugin=dev.note.${name#plugin-}") ;;
        *) args+=(--target "$name") ;;
    esac
    echo "::group::build $ref"
    docker build "${args[@]}" .
    echo "::endgroup::"
    echo "::group::check $ref"
    check "$name" "$ref"
    echo "::endgroup::"
done

if $push; then
    for name in "${images[@]}"; do
        docker push "$prefix/$name:$tag"
        docker push "$prefix/$name:latest"
    done
    echo "published ${#images[@]} images under $prefix, tag $tag"
else
    echo "built and checked ${#images[@]} images under $prefix, tag $tag (not pushed)"
fi
