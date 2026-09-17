#!/usr/bin/env bash
# The gate, in a container. See infra/docker/Dockerfile.check for what it does and does not cover.
#
#   scripts/check-in-docker.sh           typecheck, lint:check, format:check
#   scripts/check-in-docker.sh --test    the above, then the unit suites
#
# Nothing here needs npm on the host, which is the point: the workstation's npm is older than
# `engines` asks for and rewrites the lockfile the images build from.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
target=check
[[ ${1-} == --test ]] && { target=test; shift; }

# `--progress=plain` because the gate's output *is* the result: the tidy progress display collapses
# the compiler and linter lines this is run to read.
exec docker build \
    -f "$root/infra/docker/Dockerfile.check" \
    --target "$target" \
    --progress=plain \
    "$@" \
    "$root"
