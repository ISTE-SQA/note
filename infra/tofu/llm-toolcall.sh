#!/usr/bin/env bash
# Does a model group actually call tools? Everything the agent does is a tool call, so a group that
# ignores the `tools` array gives a chat that talks and does nothing — and the only way to know is to
# ask it. A pass is `finish_reason: "tool_calls"` with the id echoed in the arguments; a group that
# cannot is an immediate empty `finish_reason: "stop"`.
#
#   ./llm-toolcall.sh                                     # this deployment's gateway and model
#   ./llm-toolcall.sh "" gpt-oss-120b                     # ...another model, same gateway
#   ./llm-toolcall.sh https://other.example gpt-oss-120b
set -eu

here=$(cd -- "$(dirname -- "$0")" && pwd)
tfvar() {
    sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$here/terraform.tfvars" | head -1
}
# `${1:-}` then `${base:-}`, so both an absent $1 and the documented empty one fall back.
base="${1:-}"
base="${base:-$(tfvar llm_base_url)}"
key=$(tfvar llm_api_key)
model="${2:-$(tfvar llm_model)}"
model="${model:-qwen-38-27B}"

if [ -z "$base" ]; then
    echo "no llm_base_url in $here/terraform.tfvars, and none given as \$1" >&2
    exit 1
fi

if [ -z "$key" ]; then
    echo "no llm_api_key in $here/terraform.tfvars" >&2
    exit 1
fi

echo "model=$model base=$base"
body=$(
    cat <<JSON
{
  "model": "$model",
  "messages": [{"role": "user", "content": "What is the title of container abc123? Use the tool."}],
  "tools": [{
    "type": "function",
    "function": {
      "name": "get_container",
      "description": "Fetch a container by id",
      "parameters": {
        "type": "object",
        "properties": {"id": {"type": "string"}},
        "required": ["id"]
      }
    }
  }],
  "max_tokens": 200
}
JSON
)

curl -s -m 180 -w '\nhttp=%{http_code} total=%{time_total}s\n' \
    -H "Authorization: Bearer $key" -H 'Content-Type: application/json' \
    -d "$body" "$base/v1/chat/completions"
