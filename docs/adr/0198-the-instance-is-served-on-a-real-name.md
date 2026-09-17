# 0198 — The instance is served on a real name, with a certificate the world already trusts

- **Status:** accepted
- **Date:** 2026-09-18
- **Supersedes, for cluster6 only:** the hosts-file name and the constrained CA described in
  `infra/tofu/README.md` ("Serving on an address, with a CA of the instance's own"), which remain the
  answer for an instance with no DNS name.

## Context

The production instance has been reachable at three addresses in five days, each one a workaround for
the last. It began on the bare `192.0.2.12` under a CA of its own, carrying a critical
`nameConstraints` extension permitting that one IP — because a root in a laptop's trust store vouches
for whatever it signs, and an unconstrained instance CA is a licence to impersonate a bank.

That CA then met Electron. BoringSSL does not implement IP name constraints and fails the chain
before it checks a signature, so the instance worked in a browser and not in the app; the app grew
`packages/desktop/src/tls/verify.ts` to finish the check BoringSSL gives up on. On 2026-09-13 the
instance moved to `note.cluster6.internal`, a name that existed in no DNS — only in a hosts file on
each machine that needed it — under a CA permitting that name and excluding all of IPv4 and IPv6.

Every one of those steps was sound, and the stack of them was still a product nobody outside this
machine could open: a name to add by hand, a CA to install by hand, and an app whose TLS path exists
because of both.

A certificate for `note.example.org` was issued by GÉANT/HARICA on 2026-09-16, and the
name resolves in real DNS to `192.0.2.51` — an address already in the cluster's `external` MetalLB
pool, unclaimed.

## Decision

**The instance is served at `https://note.example.org` on `192.0.2.51`, under the
HARICA certificate.** In `terraform.tfvars` that is `public_host`, `gateway_load_balancer_ip`, and
`tls_secret_name = "note-tls"` with **`tls_ca_secret_name` empty** — the case `gateway.tf` already
had: an operator who holds the Secret sets the name alone, and no Issuer or Certificate is created.
The cert-manager `Issuer` and `Certificate` that produced the old self-signed pair were destroyed by
that apply, and `note-tls` now holds the leaf followed by its intermediate, with the key.

**The secret is written by hand**, from the p7b bundle and the key:

```
openssl pkcs7 -in Cert_chain_6.p7b -inform DER -print_certs   # leaf, then GEANT TLS ECC 1
openssl pkey -in privateKey_cluster6.pem -passin file:pass.txt   # decrypted, PKCS#8
kubectl -n note create secret tls note-tls --cert=fullchain.pem --key=tls.key \
    --dry-run=client -o yaml | kubectl apply -f -
```

The intermediate is not optional. A leaf alone validates on a machine that happens to hold
`GEANT TLS ECC 1` already and fails everywhere else, which is the worst shape a TLS problem can take.

## Consequences

- **No hosts file, no CA to install, no `--insecure`.** `openssl s_client` reports
  `Verify return code: 0 (ok)` and the desktop app takes its `authorized` path, where BoringSSL
  understood the chain and `verify.ts` has nothing to finish.
- **Renewal is a person's job now, not cert-manager's.** The certificate expires **2027-04-03**.
  Nothing in the cluster will renew it and nothing will warn: the failure is a browser refusing the
  instance one morning.
- **Every installer carries the address it was built for**, so the move needs a new one — 1.0.17 was
  built for `note.cluster6.internal` and was never published; 1.0.18 replaces it. An installed app
  older than that keeps asking the old name, which no longer answers.
- **`192.0.2.12` is free**, and the `external` pool is back to one unused address.
- **The constrained-CA machinery stays.** `constrained-ca.sh`, `tls_ca_secret_name` and the desktop's
  `verify.ts` are how an instance with no DNS name is served, and this ADR does not make that case go
  away — it takes cluster6 out of it.

## The trap this took a day of

Two certificate requests were open at HARICA at once, one RSA and one ECC. The RSA leaf and the ECC
key were downloaded into the same directory, named after the same cluster, and neither file says which
request it belongs to. They are not a pair, and nothing about the pair of filenames suggests it.

The check is two lines, and it is worth running before anything else touches a cluster:

```
openssl x509 -in <cert> -noout -pubkey | openssl md5
openssl pkey -in <key> -passin file:pass.txt -pubout | openssl md5
```

Equal, or they are not each other's halves — whatever the certificate says its subject is.
