#!/usr/bin/env bash
# The gate, in a container. See infra/docker/Dockerfile.check for what it does and does not cover.
#
#   scripts/check-in-docker.sh           typecheck, lint:check, format:check
#   scripts/check-in-docker.sh --test    the above, then the unit suites
#   scripts/check-in-docker.sh --format  write the formatting instead of checking it
#
# Nothing here needs npm on the host, which is the point: the workstation's npm is older than
# `engines` asks for and rewrites the lockfile the images build from.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mode=${1-}
[[ -n $mode ]] && shift

build() {
    # `--progress=plain` because the gate's output *is* the result: the tidy progress display
    # collapses the compiler and linter lines this is run to read.
    docker build -f "$root/infra/docker/Dockerfile.check" --target "$1" --progress=plain "${@:2}" "$root"
}

case $mode in
    --test) build test "$@" ;;
    "" | --check) build check "$@" ;;
    --format)
        # The formatters run out of the image's node_modules against the working tree mounted at
        # /src, rather than the tree the image copied — so what they rewrite is what is on disk.
        # Calling the binaries by absolute path is what makes that work: from /src, npm and npx would
        # look for a node_modules that is not there and fetch the tools from the registry.
        build deps -t note-check
        # `MSYS_NO_PATHCONV` because this is normally run from Git Bash on Windows, which rewrites any
        # argument that looks like a Unix path into a Windows one before the process sees it: `-w /src`
        # arrived as `-w 'C:/Program Files/Git/src'` and the container refused to start.
        MSYS_NO_PATHCONV=1 docker run --rm -v "$(cd "$root" && pwd -W 2>/dev/null || echo "$root"):/src" -w /src note-check \
            sh -c '/app/node_modules/.bin/oxfmt . && /app/node_modules/.bin/prettier --write "**/*.{md,json,jsonc,yml,yaml,css,html}"'
        ;;
    *)
        echo "usage: ${BASH_SOURCE[0]##*/} [--check | --test | --format]" >&2
        exit 2
        ;;
esac
