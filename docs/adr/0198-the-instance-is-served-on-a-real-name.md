# 0198 — The instance is served on a real name, with a certificate the world already trusts

- **Status:** accepted
- **Date:** 2026-09-18
- **Related:** [0101](0101-installers-and-updates-come-from-the-instance.md), [0068](0068-a-passkey-belongs-to-an-origin.md), [0006](0006-background-work-is-keyed-jobs-and-an-export-is-a-mime-type.md), [0129](0129-the-images-come-from-the-projects-registry.md)

## Context

The production instance (cluster6) went through three addresses in five days, each a workaround for the last:
the bare IP under a CA of its own with a critical `nameConstraints` extension (an unconstrained instance CA in
a laptop's trust store is a licence to impersonate a bank); then, because BoringSSL does not implement IP name
constraints and Electron failed the chain, a desktop-side check (`packages/desktop/src/tls/verify.ts`); then
`note.cluster6.internal`, a name in no DNS, only in hosts files. Each step was sound; the stack of them was a
product nobody else could open without a hosts entry and a CA installed by hand.

A certificate for `note.example.org` was issued by GÉANT/HARICA, and the name resolves in real
DNS to `192.0.2.51`, an unclaimed address in the cluster's `external` MetalLB pool.

## Decision

**Cluster6 is served at `https://note.example.org` on `192.0.2.51`, under the HARICA
certificate.** The deployment takes the public host, the gateway's load-balancer address and the TLS
Secret `note-tls`, and **creates no cert-manager Issuer or Certificate**: an operator holds the Secret.

**The Secret is written by hand**, from the p7b bundle and the key:

```
openssl pkcs7 -in Cert_chain_6.p7b -inform DER -print_certs   # leaf, then GEANT TLS ECC 1
openssl pkey -in privateKey_cluster6.pem -passin file:pass.txt   # decrypted, PKCS#8
kubectl -n note create secret tls note-tls --cert=fullchain.pem --key=tls.key \
    --dry-run=client -o yaml | kubectl apply -f -
```

**The intermediate is not optional.** A leaf alone validates on machines that already hold `GEANT TLS ECC 1`
and fails everywhere else — the worst shape a TLS problem can take.

**Check the key matches the certificate before anything touches a cluster.** Two requests (RSA and ECC) were
open at once and their files are indistinguishable by name; a mismatched pair cost a day:

```
openssl x509 -in <cert> -noout -pubkey | openssl md5
openssl pkey -in <key> -passin file:pass.txt -pubout | openssl md5
```

Equal, or they are not each other's halves.

## Consequences

- No hosts file, no CA to install, no `--insecure`; the desktop app takes BoringSSL's `authorized` path and
  `verify.ts` has nothing to finish.
- **Renewal is a person's job, not cert-manager's.** The certificate expires **2027-04-03**; nothing in the
  cluster renews it or warns. The failure is a browser refusing the instance one morning.
- **An installer carries the address it was built for**, so a move needs a new one; an installed app built
  for an old name keeps asking it.
- A hostname change also invalidates every passkey ([0068](0068-a-passkey-belongs-to-an-origin.md)).
- **The constrained-CA path stays** (`scripts/constrained-ca.sh` and the desktop's `verify.ts`) for an
  instance with no DNS name. This only takes cluster6 out of it.

## History

- 2026-09-18: Cluster6 served at its real name under the HARICA certificate, configured in `infra/tofu`'s
  `terraform.tfvars` with `tls_ca_secret_name` empty.
- 2026-12-02: `infra/tofu` left the repository for a Helm chart in its own; `constrained-ca.sh` moved to
  `scripts/`.
