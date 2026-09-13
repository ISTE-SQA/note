import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DetailedPeerCertificate } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { settle, verifyChain } from "../src/tls/verify.js";

/**
 * The check the app finishes when BoringSSL gives up on a chain (`src/tls/verify.ts`).
 *
 * BoringSSL — Electron's TLS — stops at an IP name constraint, which is what every instance CA made by
 * `infra/tofu/scripts/constrained-ca.sh` for a bare IP carries. Plain Node is OpenSSL and accepts the
 * same chain, so this cannot be reached through a real handshake here: the verifier is driven directly,
 * with a CA made the way the script makes one. Most of what follows is refusals, because a verifier
 * that only ever said yes would pass a suite of successes.
 */

let dir: string;
const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
const load = (name: string) => new X509Certificate(readFileSync(join(dir, `${name}.pem`)));

function authority(name: string, subject: string, extensions: string[], issuer?: string): X509Certificate {
    openssl("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", `${name}.key`);
    if (!issuer) {
        const addext = extensions.flatMap((extension) => ["-addext", extension]);
        openssl(
            "req",
            "-x509",
            "-new",
            "-key",
            `${name}.key`,
            "-sha256",
            "-days",
            "1",
            "-subj",
            subject,
            ...addext,
            "-out",
            `${name}.pem`
        );
        return load(name);
    }
    writeFileSync(join(dir, `${name}.ext`), extensions.join("\n") + "\n");
    openssl("req", "-new", "-key", `${name}.key`, "-subj", subject, "-out", `${name}.csr`);
    openssl(
        "x509",
        ...["-req", "-in", `${name}.csr`, "-CA", `${issuer}.pem`, "-CAkey", `${issuer}.key`, "-CAcreateserial"],
        ...["-days", "1", "-sha256", "-extfile", `${name}.ext`, "-out", `${name}.pem`]
    );
    return load(name);
}

function server(name: string, issuer: string, san: string): X509Certificate {
    return authority(
        name,
        "/",
        [`subjectAltName=${san}`, "basicConstraints=CA:FALSE", "extendedKeyUsage=serverAuth"],
        issuer
    );
}

/** Exactly what `constrained-ca.sh 127.0.0.1` writes. */
const instanceConstraints = [
    "basicConstraints=critical,CA:TRUE,pathlen:0",
    "keyUsage=critical,keyCertSign,cRLSign",
    "nameConstraints=critical,permitted;IP:127.0.0.1/255.255.255.255,permitted;DNS:invalid,excluded;IP:0:0:0:0:0:0:0:0/0:0:0:0:0:0:0:0"
];
const intermediate = ["basicConstraints=critical,CA:TRUE", "keyUsage=critical,keyCertSign"];

const certs = {} as Record<string, X509Certificate>;

beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "note-tls-verify-"));
    certs.instance = authority("instance", "/CN=Note CA (127.0.0.1)", instanceConstraints);
    certs.good = server("good", "instance", "IP:127.0.0.1");
    certs.elsewhere = server("elsewhere", "instance", "IP:10.9.9.9");
    certs.named = server("named", "instance", "DNS:example.com");

    // The same subject as the instance CA and a different key: the name matches, the signature does not.
    certs.impostor = authority("impostor", "/CN=Note CA (127.0.0.1)", instanceConstraints);
    certs.forged = server("forged", "impostor", "IP:127.0.0.1");

    // pathlen:0 — the instance CA may sign servers and nothing that signs.
    certs.subordinate = authority("subordinate", "/CN=Subordinate", intermediate, "instance");
    certs.beneath = server("beneath", "subordinate", "IP:127.0.0.1");

    // A constraint binds through an intermediate, not only the certificate directly below it.
    certs.root = authority("root", "/CN=Constrained root", [
        "basicConstraints=critical,CA:TRUE",
        "keyUsage=critical,keyCertSign",
        "nameConstraints=critical,permitted;IP:127.0.0.1/255.255.255.255,permitted;DNS:invalid"
    ]);
    certs.middle = authority("middle", "/CN=Middle", intermediate, "root");
    certs.throughGood = server("throughGood", "middle", "IP:127.0.0.1");
    certs.throughElsewhere = server("throughElsewhere", "middle", "IP:10.9.9.9");

    // A constraint type this does not read.
    certs.mailOnly = authority("mailOnly", "/CN=Mail CA", [
        "basicConstraints=critical,CA:TRUE",
        "keyUsage=critical,keyCertSign",
        "nameConstraints=critical,permitted;email:example.com"
    ]);
    certs.mailServer = server("mailServer", "mailOnly", "IP:127.0.0.1");
});

afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
});

describe("a chain BoringSSL could not finish", () => {
    it("is accepted when the instance CA signed it for the address being dialled", () => {
        expect(verifyChain("127.0.0.1", [certs.good], [certs.instance])).toBeUndefined();
    });

    it("is refused for an address outside the CA's constraint", () => {
        expect(verifyChain("10.9.9.9", [certs.elsewhere], [certs.instance])?.message).toMatch(
            /may not vouch for 10\.9\.9\.9/
        );
    });

    it("is refused for a DNS name the CA only permits under `invalid`", () => {
        expect(verifyChain("example.com", [certs.named], [certs.instance])?.message).toMatch(
            /may not vouch for example\.com/
        );
    });

    it("is refused for an address it was not issued for", () => {
        expect(verifyChain("127.0.0.2", [certs.good], [certs.instance])?.message).toMatch(/not for 127\.0\.0\.2/);
    });

    it("is refused when no trusted CA issued it", () => {
        expect(verifyChain("127.0.0.1", [certs.good], [])?.message).toMatch(/no certificate authority/);
    });

    it("is refused when a CA with the same name and another key signed it", () => {
        expect(verifyChain("127.0.0.1", [certs.forged, certs.impostor], [certs.instance])?.message).toMatch(
            /no certificate authority/
        );
    });

    it("is refused outside its validity", () => {
        const later = new Date(Date.now() + 3 * 24 * 3600 * 1000);
        expect(verifyChain("127.0.0.1", [certs.good], [certs.instance], later)?.message).toMatch(/not valid/);
    });

    it("is refused below an intermediate the CA's path length forbids", () => {
        expect(verifyChain("127.0.0.1", [certs.beneath, certs.subordinate], [certs.instance])?.message).toMatch(
            /may not have 1 authorities below it/
        );
    });

    it("carries a root's constraint through an intermediate", () => {
        expect(verifyChain("127.0.0.1", [certs.throughGood, certs.middle], [certs.root])).toBeUndefined();
        expect(verifyChain("10.9.9.9", [certs.throughElsewhere, certs.middle], [certs.root])?.message).toMatch(
            /may not vouch for 10\.9\.9\.9/
        );
    });

    it("is refused under a constraint of a type it does not read", () => {
        expect(verifyChain("127.0.0.1", [certs.mailServer], [certs.mailOnly])?.message).toMatch(/may not vouch/);
    });
});

describe("the verdict on a finished handshake", () => {
    const peer = (...chain: X509Certificate[]): DetailedPeerCertificate => {
        const links = chain.map((certificate) => ({ raw: certificate.raw }) as DetailedPeerCertificate);
        links.forEach((link, index) => {
            link.issuerCertificate = links[index + 1] ?? link;
        });
        return links[0] as DetailedPeerCertificate;
    };
    const untouched = () => {
        throw new Error("the chain should not have been read");
    };

    it("leaves an authorized socket alone", () => {
        const socket = { authorized: true, authorizationError: undefined as never, getPeerCertificate: untouched };
        expect(settle(socket as never, "127.0.0.1", untouched)).toBeUndefined();
    });

    it("refuses a failure Node can name without second-guessing it", () => {
        // An unknown CA, an expired certificate, a host mismatch: BoringSSL's verdict stands.
        const socket = {
            authorized: false,
            authorizationError: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" as never,
            getPeerCertificate: untouched
        };
        const refused = settle(socket as never, "127.0.0.1", untouched) as Error & { code?: string };
        expect(refused.code).toBe("UNABLE_TO_VERIFY_LEAF_SIGNATURE");
    });

    it("checks the chain itself only for the failure Node has no name for", () => {
        const unspecified = (chain: DetailedPeerCertificate) => ({
            authorized: false,
            authorizationError: "UNSPECIFIED" as never,
            getPeerCertificate: () => chain
        });
        expect(
            settle(unspecified(peer(certs.good, certs.instance)) as never, "127.0.0.1", () => [certs.instance])
        ).toBeUndefined();
        expect(
            settle(unspecified(peer(certs.elsewhere, certs.instance)) as never, "10.9.9.9", () => [certs.instance])
        ).toBeInstanceOf(Error);
    });
});
