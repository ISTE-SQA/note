#!/usr/bin/env bash
# Resolves `<repo>/<image>:<tag>` to a manifest digest, for every image, in one run.
#
# For `data "external"`: reads its query as JSON on stdin and prints a flat JSON object of
# image name -> digest. A flat object is all `data.external` can return, which is why this takes the
# image list as a comma-separated string.
#
# The registry's own token dance, and not `docker`: this runs on whatever machine applies, which
# after the move to a published registry no longer needs a Docker daemon at all. An unauthenticated
# request to /v2/ answers 401 with a `WWW-Authenticate` header naming the token endpoint and the
# service; the endpoint is on the *GitLab* host rather than the registry host, so it is read from
# that header rather than guessed. Each token is scoped to one repository, so there is one exchange
# per image and a single token for all twelve is not a thing that exists.
set -euo pipefail

# The preflight comes before the first `jq`, and names the shell that is missing it rather than
# only the tool. Terraform resolves the `bash` in images.tf out of PATH, and on Windows the first
# match is `C:/windows/system32/bash.exe` - the WSL launcher, a different machine with none of
# these tools installed, while jq and curl sit in Git Bash's PATH a metre away. The error that cost
# an apply was `line 19: jq: command not found`, which reads as "install jq" when jq was installed
# and working. `bash_program` in the tofu configuration pins the interpreter.
for tool in curl jq; do
    command -v "$tool" >/dev/null || {
        echo "image-digests.sh needs $tool, and ran under ${BASH:-bash} ($(uname -o 2>/dev/null || echo unknown))." >&2
        echo "On Windows that is usually WSL bash rather than Git Bash: set bash_program in your tfvars." >&2
        exit 1
    }
done

# `tr -d '\r'` after every `jq -r`: a native `jq.exe` run from Git Bash ends its lines in CRLF, so the
# eval below would hand every variable a trailing carriage return and the bearer token would carry
# one into the Authorization header — a 401 that reads exactly like a credential without access.
eval "$(jq -r '@sh "REGISTRY=\(.registry) REPO=\(.repo) TAG=\(.tag) IMAGES=\(.images) USERNAME=\(.username) TOKEN=\(.token)"' | tr -d '\r')"

# The manifest types worth accepting. Without these the registry is entitled to answer with a
# schema-1 manifest, whose digest is a different string for the same image — so the deployment would
# pin something the kubelet then cannot pull.
ACCEPT='application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json'

challenge="$(curl -sS -o /dev/null -D - --max-time 15 "https://${REGISTRY}/v2/" | tr -d '\r' | grep -i '^www-authenticate:' || true)"
if [ -z "$challenge" ]; then
    echo "no auth challenge from https://${REGISTRY}/v2/ — is ${REGISTRY} the registry host? (it is usually not the GitLab host)" >&2
    exit 1
fi

realm="$(sed -n 's/.*realm="\([^"]*\)".*/\1/p' <<<"$challenge")"
service="$(sed -n 's/.*service="\([^"]*\)".*/\1/p' <<<"$challenge")"
[ -n "$realm" ] || {
    echo "auth challenge from ${REGISTRY} named no realm: ${challenge}" >&2
    exit 1
}

# An empty array under `set -u`: written as an `if` rather than `[ … ] && auth=(…)`, whose exit
# status is the test's when it fails.
auth=()
if [ -n "${USERNAME}${TOKEN}" ]; then
    auth=(--user "${USERNAME}:${TOKEN}")
fi

result='{}'
IFS=',' read -r -a images <<<"$IMAGES"

for image in "${images[@]}"; do
    repository="${REPO}/${image}"

    token="$(curl -sS --max-time 20 "${auth[@]}" \
        --get "$realm" \
        --data-urlencode "service=${service}" \
        --data-urlencode "scope=repository:${repository}:pull" |
        jq -r '.token // .access_token // empty' | tr -d '\r')"

    if [ -z "$token" ]; then
        echo "${REGISTRY} refused a pull token for ${repository}." >&2
        echo "A deploy token needs the read_registry scope, and it has to belong to a project that can see this one." >&2
        exit 1
    fi

    headers="$(curl -sS -o /dev/null -D - --max-time 30 \
        -H "Authorization: Bearer ${token}" \
        -H "Accept: ${ACCEPT}" \
        "https://${REGISTRY}/v2/${repository}/manifests/${TAG}" | tr -d '\r')"

    status="$(head -n1 <<<"$headers" | awk '{print $2}')"
    digest="$(sed -n 's/^[Dd]ocker-[Cc]ontent-[Dd]igest: //p' <<<"$headers" | tail -n1)"

    if [ "$status" != "200" ] || [ -z "$digest" ]; then
        echo "no manifest for ${repository}:${TAG} (HTTP ${status:-?})." >&2
        echo "Either the release pipeline for this tag has not finished, or the tag has been swept:" >&2
        echo "the registry keeps the two most recent releases of each image." >&2
        exit 1
    fi

    result="$(jq -c --arg k "$image" --arg v "$digest" '. + {($k): $v}' <<<"$result")"
done

printf '%s\n' "$result"
