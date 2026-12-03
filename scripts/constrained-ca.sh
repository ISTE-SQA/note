#!/usr/bin/env bash
# Creates the instance's own certificate authority, **name-constrained to the instance**, and stores
# it as the TLS Secret a cert-manager CA Issuer signs the Gateway's certificate from
# (the deployment names that Secret).
#
#   scripts/constrained-ca.sh --context cluster6 --namespace note --secret note-ca \
#       --out ~/note-ca 192.0.2.12 [note.example.edu …]
#
# ## Why a CA of its own, and why this and not cert-manager
#
# Trusting a cluster's shared CA on a laptop means trusting whoever can read that CA's key to issue a
# certificate for *any* site — a bank, a mail provider — and have the browser accept it. A CA whose
# certificate carries a critical `nameConstraints` extension permitting only this instance's names
# cannot do that: the constraint is enforced by the client verifying the chain, so a certificate it
# signs for anything else is refused no matter who holds the key.
#
# cert-manager can write that extension itself, but only behind the `NameConstraints` feature gate,
# and on cluster6 (v1.15.3) the webhook refuses it: `feature gate NameConstraints must be enabled`.
# Turning a gate on is a change to a cluster-wide component. *Signing* under a constrained CA needs no
# gate — the CA Issuer copies nothing from the CA but its key — so the CA is made here, once.
#
# ## What is permitted
#
# Exactly the names given: an IPv4 address is permitted as a /32, a DNS name permits itself and its
# subdomains.
#
# **Give it a hostname, not an address, if the desktop app must connect.** Electron's BoringSSL cannot
# handle a permitted-IP constraint, so a CA made with an address works in a browser and fails in the
# app. That is why cluster6 is served as `note.cluster6.internal` (a hosts-file name) rather than on
# its IP. The types a name was not given for are closed off too, because a constraint on one name
# type says nothing about the others — a CA permitted only an IP would otherwise be free to sign any
# DNS name at all:
#
#   - no DNS name given  → DNS is permitted only under `invalid` (RFC 2606, resolves nowhere);
#   - no IPv4 given      → every IPv4 address is excluded;
#   - IPv6 is always excluded.
#
# ## Changing the names is a new CA
#
# The constraint is part of the CA certificate, so adding the hostname later means running this again
# with `--replace` and everybody trusting the new certificate (and removing the old one). The script
# refuses to overwrite an existing Secret without that flag for exactly that reason.
#
# The private key never leaves the temporary directory except into the Secret, and the directory is
# deleted on exit. The certificate — which is public — is written to `--out`.
set -euo pipefail

context="" namespace="note" secret="note-ca" out="." replace=0 days=3650
names=()
while [ $# -gt 0 ]; do
    case "$1" in
        --context) context="$2"; shift 2 ;;
        --namespace) namespace="$2"; shift 2 ;;
        --secret) secret="$2"; shift 2 ;;
        --out) out="$2"; shift 2 ;;
        --days) days="$2"; shift 2 ;;
        --replace) replace=1; shift ;;
        -h | --help) sed -n '2,8p' "$0"; exit 0 ;;
        -*) echo "unknown flag: $1" >&2; exit 1 ;;
        *) names+=("$1"); shift ;;
    esac
done

[ ${#names[@]} -gt 0 ] || { echo "name at least one address or hostname the CA may sign for" >&2; exit 1; }
for tool in openssl kubectl; do
    command -v "$tool" >/dev/null || { echo "constrained-ca.sh needs $tool" >&2; exit 1; }
done

kube=(kubectl)
[ -n "$context" ] && kube+=(--context "$context")

if "${kube[@]}" -n "$namespace" get secret "$secret" >/dev/null 2>&1 && [ "$replace" != 1 ]; then
    echo "secret $namespace/$secret already exists. Replacing it is a new CA every client has to trust again;" >&2
    echo "pass --replace if that is what you mean." >&2
    exit 1
fi

constraints=() dns=0 ipv4=0
for name in "${names[@]}"; do
    if [[ "$name" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
        constraints+=("permitted;IP:${name}/255.255.255.255")
        ipv4=1
    elif [[ "$name" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]]; then
        constraints+=("permitted;DNS:${name}")
        dns=1
    else
        echo "not an IPv4 address or a hostname: $name" >&2
        exit 1
    fi
done
[ "$dns" = 1 ] || constraints+=("permitted;DNS:invalid")
[ "$ipv4" = 1 ] || constraints+=("excluded;IP:0.0.0.0/0.0.0.0")
constraints+=("excluded;IP:0:0:0:0:0:0:0:0/0:0:0:0:0:0:0:0")

mkdir -p "$out"
out="$(cd "$out" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
# Relative paths from here on: on Windows, Git Bash's /tmp is not a path kubectl.exe can open, and
# MSYS would otherwise rewrite the `/CN=…` subject into a filesystem path.
cd "$tmp"
export MSYS_NO_PATHCONV=1

joined="$(IFS=,; echo "${constraints[*]}")"
openssl ecparam -name prime256v1 -genkey -noout -out ca.key
openssl req -x509 -new -key ca.key -sha256 -days "$days" \
    -subj "/CN=Note CA (${names[*]})" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -addext "nameConstraints=critical,${joined}" \
    -out ca.crt

"${kube[@]}" -n "$namespace" create secret tls "$secret" --cert=ca.crt --key=ca.key \
    --dry-run=client -o yaml | "${kube[@]}" apply -f - >/dev/null

cp ca.crt "$out/$secret.crt"

echo "CA stored in secret $namespace/$secret; certificate written to $out/$secret.crt"
openssl x509 -in ca.crt -noout -subject -enddate -ext nameConstraints
echo "SHA-1 thumbprint (what Windows shows): $(openssl x509 -in ca.crt -noout -fingerprint -sha1 | cut -d= -f2 | tr -d :)"
