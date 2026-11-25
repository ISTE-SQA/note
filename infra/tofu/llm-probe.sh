#!/usr/bin/env bash
# Is the LLM gateway up, and what is this deployment's key scoped to?
#
#   ./llm-probe.sh                                   # the address this deployment is configured with
#   ./llm-probe.sh https://other.example             # some other proxy
#
# Both the address and the key come out of terraform.tfvars rather than a command line: the key so
# that it stays out of the shell history and the process list, and the address because a probe
# whose default is a placeholder tests nothing the deployment uses. This defaulted to
# `https://llm.example.org` until 2026-11-25, which is how a production instance could point at a
# hostname that does not resolve for a month with every probe passing — each was run with the real
# address typed as $1.
set -eu

here=$(cd -- "$(dirname -- "$0")" && pwd)
tfvar() {
    sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$here/terraform.tfvars" | head -1
}
base="${1:-$(tfvar llm_base_url)}"
key=$(tfvar llm_api_key)

if [ -z "$base" ]; then
    echo "no llm_base_url in $here/terraform.tfvars, and none given as \$1" >&2
    exit 1
fi

if [ -z "$key" ]; then
    echo "no llm_api_key in $here/terraform.tfvars" >&2
    exit 1
fi

# Unauthenticated, so it says whether the proxy is there independently of whether the key is good.
printf '%s/health/liveliness  ' "$base"
curl -s -m 15 -w ' http=%{http_code} connect=%{time_connect}s\n' "$base/health/liveliness"

printf '%s/v1/models  ' "$base"
curl -s -m 30 -H "Authorization: Bearer $key" "$base/v1/models" |
    python -c 'import json,sys; d=json.load(sys.stdin); print(len(d["data"]), "models"); [print(" ", m["id"]) for m in d["data"]]'
