#!/usr/bin/env bash
# Lints and renders the Helm chart (charts/note) and checks what it must agree on with the rest of the
# repository. `.github/workflows/check.yml` runs it; by hand, without helm installed:
#
#   HELM="docker run --rm -v $PWD:/apps -w /apps alpine/helm:3.22.1" scripts/check-chart.sh
#
# The contract, read from where it is decided rather than from a second list:
#   - every image `scripts/release-images.sh` publishes is deployed as `ghcr.io/iste-sqa/note/<image>:<appVersion>`
#     by default, and `image.tag` moves all of them; the release digests in `image.digests` (which
#     release.yml writes into the chart it publishes) pin them at appVersion and never beside another tag;
#   - every first-party plugin (a directory under packages/plugins, the two fixtures aside) is installed
#     by the plugins-sync Job, from a URL that is a Service of that name on that port, pinned to the key
#     in `pluginPublisherKey` (ADR 0233).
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
# Not plugins, and never deployed: the end-to-end suite's fixtures (sync-plugins.ts says why).
fixtures=" disposable probe "
plugins=()
for dir in packages/plugins/*/; do
    name=$(basename "$dir")
    [[ $fixtures == *" $name "* ]] || plugins+=("$name")
done
images=(server client render)
for plugin in "${plugins[@]}"; do images+=("plugin-$plugin"); done
for image in "${images[@]}"; do
    grep -q "image: \"ghcr.io/iste-sqa/note/$image:$app\"" "$out/default.yaml" ||
        { echo "the chart does not deploy ghcr.io/iste-sqa/note/$image:$app" >&2; exit 1; }
    grep -q "image: \"ghcr.io/iste-sqa/note/$image:v9.9.9\"" "$out/tag-override.yaml" ||
        { echo "image.tag does not reach $image" >&2; exit 1; }
done
if grep -q ":$app\"" "$out/tag-override.yaml"; then echo "image.tag left $app behind" >&2; exit 1; fi

# A published chart carries the release's digests in image.digests (release.yml writes them). They
# pin the images at appVersion, and must not follow image.tag to another release.
pin=sha256:$(printf '%064d' 0 | tr 0 a)
$helm template note $chart --namespace note --set "image.digests.server=$pin" > "$out/digests.yaml"
grep -q "image: \"ghcr.io/iste-sqa/note/server:$app@$pin\"" "$out/digests.yaml" ||
    { echo "image.digests does not pin server" >&2; exit 1; }
$helm template note $chart --namespace note --set "image.digests.server=$pin" --set image.tag=v9.9.9 \
    > "$out/digests-tag-override.yaml"
if grep -q "@$pin" "$out/digests-tag-override.yaml"; then
    echo "image.digests followed image.tag to another release" >&2; exit 1
fi

urls=$(grep -A1 'name: PLUGIN_URLS' "$out/default.yaml" | sed -n 's/^ *value: //p' | tr -d "'\\\\")
for plugin in "${plugins[@]}"; do
    grep -q "\"$plugin\":" <<< "$urls" || { echo "the plugins-sync Job does not install $plugin" >&2; exit 1; }
done
grep -A1 'name: PLUGIN_PUBLISHER_KEY' "$out/default.yaml" | grep -q 'BEGIN PUBLIC KEY' ||
    { echo "the plugins-sync Job names no key the plugins must be signed with" >&2; exit 1; }
services=0
while read -r name port; do
    awk -v n="$name" -v p="$port" '
        /^kind: Service$/ {svc=1} /^kind: / && !/Service$/ {svc=0}
        svc && $1=="name:" && $2==n {found=1}
        found && $1=="port:" {if ($2==p) ok=1; found=0}
        END {exit ok?0:1}' "$out/default.yaml" ||
        { echo "plugins-sync installs from http://$name:$port, and the chart has no such Service" >&2; exit 1; }
    services=$((services + 1))
done < <(grep -oE 'http://note-[a-z-]+\.note\.svc\.cluster\.local(:[0-9]+)?' <<< "$urls" |
    sed -E 's#^http://([a-z-]+)\.note\.svc\.cluster\.local:?([0-9]*)$#\1 \2#; s# $# 80#')
[ "$services" -eq "${#plugins[@]}" ] ||
    { echo "plugins-sync installs from $services URLs, for ${#plugins[@]} plugins" >&2; exit 1; }

echo "chart: ${#images[@]} images at $app, $services plugin Services, rendered to $out"
