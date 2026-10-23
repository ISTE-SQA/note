#!/usr/bin/env bash
# Is the LLM gateway up, and what is this deployment's key scoped to?
#
#   ./llm-probe.sh                                   # the address in variables.tf's default
#   ./llm-probe.sh https://other.example             # some other proxy
#
# The key comes out of terraform.tfvars rather than a command line, so it stays out of the shell
# history and out of the process list.
set -eu

here=$(cd -- "$(dirname -- "$0")" && pwd)
base="${1:-https://llm.example.org}"
key=$(sed -n 's/^[[:space:]]*llm_api_key[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' \
    "$here/terraform.tfvars" | head -1)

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
