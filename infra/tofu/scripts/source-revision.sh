#!/usr/bin/env bash
# Prints the revision of the working tree as JSON, for `data "external"`.
#
# A commit hash alone is not enough: this repository is worked on with an uncommitted tree most of the
# time, and deploying "the last commit" while the tree says something else is how you spend an
# afternoon debugging code that is not running. So a dirty tree gets its own suffix, derived from the
# content of the diff — the same dirty tree twice produces the same tag and does not force a rebuild,
# and any edit produces a different one.
set -euo pipefail

eval "$(jq -r '@sh "REPO_ROOT=\(.repo_root)"')"
cd "$REPO_ROOT"

if ! git rev-parse --git-dir >/dev/null 2>&1; then
  # Not a checkout (a tarball, a build agent). Hash the sources instead of failing.
  revision="src-$(find packages scripts infra -type f \
    \( -name '*.ts' -o -name '*.vue' -o -name '*.json' -o -name '*.mjs' -o -name 'Dockerfile' \) \
    -not -path '*/node_modules/*' -not -path '*/dist/*' -print0 \
    | sort -z | xargs -0 sha1sum | sha1sum | cut -c1-12)"
  jq -n --arg revision "$revision" '{revision: $revision}'
  exit 0
fi

commit="$(git rev-parse --short=12 HEAD)"
dirty="$(git status --porcelain=v1 --untracked-files=no)"

if [ -n "$dirty" ]; then
  # `git diff HEAD` covers staged and unstaged alike, which is what "what would be built" means here.
  suffix="$(git diff HEAD | sha1sum | cut -c1-8)"
  revision="${commit}-dirty-${suffix}"
else
  revision="$commit"
fi

jq -n --arg revision "$revision" '{revision: $revision}'
