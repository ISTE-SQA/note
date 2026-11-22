import { X509Certificate } from "node:crypto";
import { Agent as HttpsAgent, type RequestOptions } from "node:https";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import {
    connect,
    getCACertificates,
    type ConnectionOptions,
    type DetailedPeerCertificate,
    type TLSSocket
} from "node:tls";
import { buildConnector } from "undici";
import { describeName, nameConstraints, pathLength, permits, subjectAltNames } from "./der.js";

/**
 * Finishing a certificate check BoringSSL gives up on.
 *
 * Electron's Node is built on BoringSSL, and BoringSSL does not implement IP name constraints: a chain
 * whose CA carries one fails with `unsupported name constraint type` before its signatures are even
 * looked at. That is exactly the CA an instance on a bare IP gets (`infra/tofu/scripts/constrained-ca.sh`
 * — cluster6's permits `IP:192.0.2.12` and nothing else), so with the CA installed the browser
 * opened the instance and every connection this process made was refused. OpenSSL and Chromium both
 * accept the chain, and both enforce the constraint.
 *
 * So every TLS connection here is made with `rejectUnauthorized: false` and judged when the handshake
 * ends, before a byte of the request is written:
 *
 * - **authorized** — nothing to do; this is every public server and every chain BoringSSL understood;
 * - **refused for a reason Node can name** (`UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `CERT_HAS_EXPIRED`, a
 *   host mismatch, …) — refused, exactly as before;
 * - **refused as `UNSPECIFIED`** — the name Node gives any BoringSSL code it has no string for, which
 *   includes the unsupported constraint and cannot be narrowed further. Only then is the chain checked
 *   here, completely: signatures up to a CA this machine trusts, validity, CA flags and path length,
 *   the host, and the name constraints of every CA on the way — with anything unfamiliar a refusal.
 *
 * The check cannot assume BoringSSL did any part of the work before stopping, so it assumes none.
 */

const unnamedReason = "UNSPECIFIED";
const serverAuth = "1.3.6.1.5.5.7.3.1";
const anyExtendedKeyUsage = "2.5.29.37.0";
const longestChain = 8;

let roots: X509Certificate[] | undefined;

/** The trusted set as it stands after `trustSystemCertificates`, parsed once. */
function trustedRoots(): X509Certificate[] {
    roots ??= getCACertificates("default").flatMap((pem) => {
        try {
            return [new X509Certificate(pem)];
        } catch {
            return [];
        }
    });
    return roots;
}

function refusal(reason: string, code = "CERT_REFUSED"): Error {
    return Object.assign(new Error(`the server's certificate was refused: ${reason}`), { code });
}

function describe(certificate: X509Certificate): string {
    // Undefined, not empty, for a certificate with no subject — which is what the gateway issues on a
    // bare IP (`gateway.tf`: only the SAN).
    return (certificate.subject as string | undefined)?.replace(/\n/g, ", ") || "the server's own certificate";
}

/**
 * Whether `presented` — the server's certificate first, then whatever came with it — is a chain to one
 * of `trusted` that is valid for `host`. Undefined when it is; the reason it is not otherwise.
 */
export function verifyChain(
    host: string,
    presented: readonly X509Certificate[],
    trusted: readonly X509Certificate[],
    now = new Date()
): Error | undefined {
    try {
        return check(host.replace(/^\[(.*)\]$/, "$1"), presented, trusted, now);
    } catch (error) {
        return refusal(error instanceof Error ? error.message : String(error));
    }
}

function check(
    host: string,
    presented: readonly X509Certificate[],
    trusted: readonly X509Certificate[],
    now: Date
): Error | undefined {
    const [leaf, ...offered] = presented;
    if (!leaf) {
        return refusal("the server sent none");
    }

    const path = pathToTrust(leaf, offered, trusted);
    if (path instanceof Error) {
        return path;
    }

    for (const certificate of path) {
        if (now < certificate.validFromDate || now > certificate.validToDate) {
            return refusal(`${describe(certificate)} is not valid at this time`);
        }
    }

    return checkLeaf(leaf, host) ?? checkAuthorities(path);
}

/**
 * The chain from `leaf` up to a CA in `trusted`, each link a CA that issued and signed the one below,
 * taken from `offered` where the server sent it; the refusal when there is no such chain or it is
 * longer than {@link longestChain}.
 */
function pathToTrust(
    leaf: X509Certificate,
    offered: readonly X509Certificate[],
    trusted: readonly X509Certificate[]
): X509Certificate[] | Error {
    const path: X509Certificate[] = [leaf];
    for (;;) {
        const current = path[path.length - 1] as X509Certificate;
        const issuedBy = (authority: X509Certificate) =>
            authority.ca && current.checkIssued(authority) && current.verify(authority.publicKey);
        const root = trusted.find(issuedBy);
        if (root) {
            path.push(root);
            break;
        }
        const next = offered.find((certificate) => !path.includes(certificate) && issuedBy(certificate));
        if (!next) {
            return refusal("no certificate authority this machine trusts issued it");
        }
        if (path.length >= longestChain) {
            return refusal("the chain is too long");
        }
        path.push(next);
    }
    return path;
}

/** Whether the server's own certificate is a server's, for servers, and names `host`: the refusal if not. */
function checkLeaf(leaf: X509Certificate, host: string): Error | undefined {
    if (leaf.ca) {
        return refusal("it is a certificate authority, not a server");
    }
    const usage = leaf.keyUsage;
    if (usage !== undefined && !usage.includes(serverAuth) && !usage.includes(anyExtendedKeyUsage)) {
        return refusal("it is not for servers");
    }
    // The subject alternative names only, as Chromium and BoringSSL read them: a common name that
    // looks like a host is not a name the constraints below would ever see.
    const named = isIP(host) ? leaf.checkIP(host) : leaf.checkHost(host, { subject: "never" });
    if (named === undefined) {
        return refusal(`it is not for ${host}`, "ERR_TLS_CERT_ALTNAME_INVALID");
    }
    return undefined;
}

/** Whether every CA on `path` keeps to its path length and name constraints: the first refusal if not. */
function checkAuthorities(path: readonly X509Certificate[]): Error | undefined {
    for (let index = 1; index < path.length; index++) {
        const authority = path[index] as X509Certificate;
        const allowed = pathLength(authority);
        if (allowed !== undefined && index - 1 > allowed) {
            return refusal(`${describe(authority)} may not have ${index - 1} authorities below it`);
        }
        const limits = nameConstraints(authority);
        if (!limits) {
            continue;
        }
        // A constraint binds every certificate below the CA that carries it, not just the next one.
        for (const below of path.slice(0, index)) {
            for (const name of subjectAltNames(below)) {
                if (!permits(limits, name)) {
                    return refusal(`${describe(authority)} may not vouch for ${describeName(name)}`);
                }
            }
        }
    }
    return undefined;
}

function peerChain(peer: DetailedPeerCertificate): X509Certificate[] {
    const chain: X509Certificate[] = [];
    let current: DetailedPeerCertificate | undefined = peer;
    while (current?.raw && chain.length <= longestChain) {
        chain.push(new X509Certificate(current.raw));
        if (current.issuerCertificate === current) {
            break;
        }
        current = current.issuerCertificate;
    }
    return chain;
}

type Handshaken = Pick<TLSSocket, "authorized" | "authorizationError" | "getPeerCertificate">;

/** The verdict on a socket whose handshake has finished: undefined to use it, an error to drop it. */
export function settle(socket: Handshaken, host: string, trusted = trustedRoots): Error | undefined {
    if (socket.authorized) {
        return undefined;
    }
    const error: unknown = socket.authorizationError;
    const reason =
        error instanceof Error ? ((error as Error & { code?: string }).code ?? error.message) : String(error);
    if (reason !== unnamedReason) {
        return refusal(reason, reason);
    }
    try {
        return verifyChain(host, peerChain(socket.getPeerCertificate(true)), trusted());
    } catch (failure) {
        return refusal(failure instanceof Error ? failure.message : String(failure));
    }
}

/** `tls.connect`, resolved only once the certificate has been judged. */
export function connectVerified(options: ConnectionOptions & { host: string }): Promise<TLSSocket> {
    return new Promise((resolve, reject) => {
        const socket = connect({ ...options, rejectUnauthorized: false });
        const failed = (error: Error) => reject(error);
        socket.once("error", failed);
        socket.once("secureConnect", () => {
            socket.off("error", failed);
            const refused = settle(socket, options.host);
            if (refused) {
                socket.destroy();
                reject(refused);
                return;
            }
            resolve(socket);
        });
    });
}

/**
 * undici's connector with the same judgement, for `fetch`.
 *
 * No session cache: a resumed TLS session need not carry the peer's certificates, and a chain that
 * has to be checked here cannot be checked without them.
 */
export function verifiedConnector(): buildConnector.connector {
    const native = buildConnector({ rejectUnauthorized: false, maxCachedSessions: 0 });
    return (options, callback) => {
        native(options, (error, socket) => {
            if (error !== null || socket === null) {
                callback(error ?? new Error("no socket"), null);
                return;
            }
            const refused = options.protocol === "https:" ? settle(socket as TLSSocket, options.hostname) : undefined;
            if (refused) {
                socket.destroy();
                callback(refused, null);
                return;
            }
            callback(null, socket);
        });
    };
}

/** An agent with the same judgement, for `ws` when there is no tunnel to hand it one. */
export class VerifiedAgent extends HttpsAgent {
    override createConnection(
        options: RequestOptions,
        callback?: (error: Error | null, stream: Duplex) => void
    ): Duplex | null | undefined {
        const done = callback ?? ((): void => {});
        const host = options.host ?? "";
        connectVerified({ host, port: Number(options.port) || 443, servername: options.servername ?? host }).then(
            (socket) => done(null, socket),
            (error: Error) => done(error, undefined as unknown as Duplex)
        );
        return undefined;
    }
}
