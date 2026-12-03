#!/usr/bin/env bash
# Lints and renders the Helm chart (charts/note) and checks what it must agree on with the rest of the
# repository. `.github/workflows/check.yml` runs it; by hand, without helm installed:
#
#   HELM="docker run --rm -v $PWD:/apps -w /apps alpine/helm:3.22.1" scripts/check-chart.sh
#
# The contract, read from where it is decided rather than from a second list:
#   - every image `scripts/release-images.sh` publishes is deployed as `ghcr.io/iste-sqa/note/<image>:<appVersion>`
#     by default, and `image.tag` moves all of them;
#   - every plugin backend URL the shell's build bakes in (`ARG *_SERVICE_URL` in infra/docker/Dockerfile)
#     is a Service of that name on that port.
#
# Writes the rendered manifests to $OUT (default: a temporary directory) for a validator to read.
set -euo pipefail

cd "$(dirname "$0")/.."
helm=${HELM:-helm}
chart=charts/note
out=${OUT:-$(mktemp -d)}
mkdir -p "$out"

for values in "" $chart/ci/*-values.yaml; do
    $helm lint --strict $chart ${values:+-f "$values"}
done

$helm template note $chart --namespace note > "$out/default.yaml"
for values in $chart/ci/*-values.yaml; do
    $helm template note $chart --namespace note -f "$values" > "$out/$(basename "$values" -values.yaml).yaml"
done
$helm template note $chart --namespace note --set image.tag=v9.9.9 > "$out/tag-override.yaml"

app=$(sed -n 's/^appVersion: "\(.*\)"$/\1/p' $chart/Chart.yaml)
images=(server client plugin-origin render)
for dir in packages/plugins/*/service; do images+=("plugin-$(basename "$(dirname "$dir")")"); done
for image in "${images[@]}"; do
    grep -q "image: \"ghcr.io/iste-sqa/note/$image:$app\"" "$out/default.yaml" ||
        { echo "the chart does not deploy ghcr.io/iste-sqa/note/$image:$app" >&2; exit 1; }
    grep -q "image: \"ghcr.io/iste-sqa/note/$image:v9.9.9\"" "$out/tag-override.yaml" ||
        { echo "image.tag does not reach $image" >&2; exit 1; }
done
if grep -q ":$app\"" "$out/tag-override.yaml"; then echo "image.tag left $app behind" >&2; exit 1; fi

services=0
while read -r name port; do
    awk -v n="$name" -v p="$port" '
        /^kind: Service$/ {svc=1} /^kind: / && !/Service$/ {svc=0}
        svc && $1=="name:" && $2==n {found=1}
        found && $1=="port:" {if ($2==p) ok=1; found=0}
        END {exit ok?0:1}' "$out/default.yaml" ||
        { echo "the Dockerfile bakes in http://$name:$port, and the chart has no such Service" >&2; exit 1; }
    services=$((services + 1))
done < <(sed -n 's#^ARG [A-Z]*_SERVICE_URL=http://\(note-svc-[a-z]*\):\([0-9]*\)$#\1 \2#p' infra/docker/Dockerfile)
[ "$services" -gt 0 ] || { echo "no *_SERVICE_URL build arguments found in infra/docker/Dockerfile" >&2; exit 1; }

echo "chart: ${#images[@]} images at $app, $services plugin Services, rendered to $out"
