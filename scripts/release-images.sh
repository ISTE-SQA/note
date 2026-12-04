#!/usr/bin/env bash
# Builds the sixteen deployable images from infra/docker/Dockerfile, checks that each one is usable,
# and with --push publishes them. `.github/workflows/release.yml` runs it on a release tag (ADR 0129);
# run by hand without --push it is the same build and the same checks, on the local Docker daemon.
#
#   scripts/release-images.sh v1.2.3 [--push] [image …]
#
# The images: server, client, render, and plugin-<name> for every first-party plugin, each serving its
# own bundle (ADR 0233): the `plugin-service` target for a plugin with a backend (a `service/`
# directory under packages/plugins), `plugin-static` for the rest. The two end-to-end fixtures are
# not plugins and get no image. Naming some builds only those, e.g.
# `scripts/release-images.sh v0.0.0-try server plugin-table`.
#
# The plugin bundles are signed with the Ed25519 key in PLUGIN_SIGNING_KEY (its PEM, as the release
# environment's secret holds it), passed to the build as a BuildKit secret and never written to a layer
# (ADR 0233). Without it they are built unsigned, loudly; `--require-signed`, which the release workflow
# passes, refuses to build at all without it, and checks that every plugin image carries a signature.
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
require_signed=false
only=()
for arg in "$@"; do
    case "$arg" in
        --push) push=true ;;
        --require-signed) require_signed=true ;;
        -h | --help) sed -n '2,28p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        -*) echo "unknown option $arg" >&2; exit 2 ;;
        *) if [ -z "$tag" ]; then tag="$arg"; else only+=("$arg"); fi ;;
    esac
done
[ -n "$tag" ] || { echo "usage: scripts/release-images.sh <tag> [--push] [--require-signed] [image …]" >&2; exit 2; }

if [ -n "${PLUGIN_SIGNING_KEY:-}" ]; then
    signing=signed
    signing_args=(--secret id=plugin-signing-key,env=PLUGIN_SIGNING_KEY --build-arg PLUGIN_SIGNING=signed)
elif $require_signed; then
    echo "--require-signed, and PLUGIN_SIGNING_KEY is empty: refusing to build unsigned plugins" >&2
    exit 1
else
    signing=unsigned
    signing_args=(--build-arg PLUGIN_SIGNING=unsigned)
    echo "::warning::PLUGIN_SIGNING_KEY is not set: the plugin bundles are built UNSIGNED" >&2
fi

if [ -n "${GITHUB_REPOSITORY:-}" ]; then default_prefix="ghcr.io/$GITHUB_REPOSITORY"; else default_prefix="note-local"; fi
prefix=$(printf '%s' "${IMAGE_PREFIX:-$default_prefix}" | tr '[:upper:]' '[:lower:]')
source_url="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-iste-sqa/note}"
revision=$(git rev-parse HEAD)

# Not plugins, and never deployed: the end-to-end suite's fixtures (sync-plugins.ts says why).
fixtures=" disposable probe "
plugins=()
for dir in packages/plugins/*/; do
    name=$(basename "$dir")
    [[ $fixtures == *" $name "* ]] || plugins+=("$name")
done
images=(server client render)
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
        render)
            inside "$ref" 'test -f /app/packages/render-service/dist/index.js' ;;
        plugin-*)
            local plugin=${name#plugin-}
            local dist=/app/packages/plugins/$plugin/dist
            [ -d "packages/plugins/$plugin/service" ] || dist=/usr/share/nginx/html
            # Signed exactly when the build had the key: a signature from anywhere else is a stale layer.
            if [ "$signing" = signed ]; then
                inside "$ref" "test -s $dist/plugin.sig.json" || { echo "$name carries no signature" >&2; return 1; }
            else
                inside "$ref" "test ! -e $dist/plugin.sig.json" || { echo "$name is signed, by an unsigned build" >&2; return 1; }
            fi
            if [ ! -d "packages/plugins/$plugin/service" ]; then
                # A bundle without a manifest is a 404 at install time, not anything a build says.
                inside "$ref" 'test -s /usr/share/nginx/html/plugin.json && ls /usr/share/nginx/html/assets/*.js > /dev/null'
                return
            fi
            # What the CMD runs, under a timeout. Without a token it serves its bundle and waits, which
            # means every import resolved. The failure looked for names itself. And the bundle it serves.
            inside "$ref" "test -s /app/packages/plugins/$plugin/dist/plugin.json &&
                test -f /app/packages/plugins/$plugin/lib/service.js &&
                cd /app && { timeout -s KILL 45 node --enable-source-maps packages/plugins/$plugin/lib/service.js > /tmp/out 2>&1 || true; } &&
                cat /tmp/out && ! grep -qE 'Cannot find (module|package)|ERR_MODULE_NOT_FOUND|ERR_UNSUPPORTED_DIR_IMPORT|SyntaxError' /tmp/out" ;;
    esac
}

for name in "${images[@]}"; do
    ref="$prefix/$name:$tag"
    args=(--file infra/docker/Dockerfile "${signing_args[@]}"
        --label "org.opencontainers.image.source=$source_url"
        --label "org.opencontainers.image.revision=$revision"
        --label "org.opencontainers.image.version=$tag"
        --tag "$ref" --tag "$prefix/$name:latest")
    case "$name" in
        plugin-*)
            target=plugin-static
            [ -d "packages/plugins/${name#plugin-}/service" ] && target=plugin-service
            args+=(--target "$target" --build-arg "PLUGIN=${name#plugin-}" --label "note.plugin=dev.note.${name#plugin-}") ;;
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
    echo "published ${#images[@]} images under $prefix, tag $tag, plugins $signing"
else
    echo "built and checked ${#images[@]} images under $prefix, tag $tag, plugins $signing (not pushed)"
fi
