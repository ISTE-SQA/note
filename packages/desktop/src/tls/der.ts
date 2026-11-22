import type { X509Certificate } from "node:crypto";

/**
 * Just enough DER to read three extensions out of a certificate Node has already parsed.
 *
 * `X509Certificate` answers the subject, the validity, the CA flag and the signature, and says nothing
 * about name constraints or path length — which is exactly what `verify.ts` has to check itself when
 * BoringSSL gives up on a chain. Every shape this does not expect is an exception, and the caller
 * refuses the connection on one: a reader that guessed would make a verifier that guessed.
 */

interface Element {
    tag: number;
    value: Buffer;
}

const sequence = 0x30;
const objectIdentifier = 0x06;
const octetString = 0x04;
const integer = 0x02;
const extensionsTag = 0xa3;

function unreadable(what = "DER"): Error {
    return new Error(`unreadable ${what}`);
}

function elements(der: Buffer): Element[] {
    const found: Element[] = [];
    let at = 0;
    while (at < der.length) {
        if (at + 2 > der.length) {
            throw unreadable();
        }
        const tag = der.readUInt8(at);
        if ((tag & 0x1f) === 0x1f) {
            throw unreadable();
        }
        let length = der.readUInt8(at + 1);
        let start = at + 2;
        if (length & 0x80) {
            const size = length & 0x7f;
            if (size === 0 || size > 4 || start + size > der.length) {
                throw unreadable();
            }
            length = der.readUIntBE(start, size);
            start += size;
        }
        const end = start + length;
        if (end > der.length) {
            throw unreadable();
        }
        found.push({ tag, value: der.subarray(start, end) });
        at = end;
    }
    return found;
}

function only(der: Buffer, tag: number): Element {
    const found = elements(der);
    if (found.length !== 1 || found[0]?.tag !== tag) {
        throw unreadable();
    }
    return found[0];
}

/** The value of one extension, or undefined when the certificate does not carry it. */
function extension(certificate: X509Certificate, oid: readonly number[]): Buffer | undefined {
    const [tbs] = elements(only(certificate.raw, sequence).value);
    if (tbs?.tag !== sequence) {
        throw unreadable("certificate");
    }
    const wrapped = elements(tbs.value).find((element) => element.tag === extensionsTag);
    if (!wrapped) {
        return undefined;
    }
    const wanted = Buffer.from(oid);
    let value: Buffer | undefined;
    for (const entry of elements(only(wrapped.value, sequence).value)) {
        const parts = entry.tag === sequence ? elements(entry.value) : [];
        const name = parts[0];
        const content = parts[parts.length - 1];
        if (name?.tag !== objectIdentifier || content?.tag !== octetString) {
            throw unreadable("extension");
        }
        if (name.value.equals(wanted)) {
            if (value) {
                throw unreadable("certificate: the same extension twice");
            }
            value = content.value;
        }
    }
    return value;
}

export type GeneralName =
    | { kind: "dns"; name: string }
    | { kind: "ip"; bytes: Buffer }
    | { kind: "other"; tag: number };

function generalName(element: Element): GeneralName {
    switch (element.tag) {
        case 0x82:
            return { kind: "dns", name: element.value.toString("latin1").toLowerCase() };
        case 0x87:
            return { kind: "ip", bytes: Buffer.from(element.value) };
        default:
            return { kind: "other", tag: element.tag };
    }
}

/** subjectAltName (2.5.29.17). */
export function subjectAltNames(certificate: X509Certificate): GeneralName[] {
    const value = extension(certificate, [0x55, 0x1d, 0x11]);
    return value ? elements(only(value, sequence).value).map(generalName) : [];
}

export interface NameConstraints {
    permitted: GeneralName[];
    excluded: GeneralName[];
}

/** nameConstraints (2.5.29.30). */
export function nameConstraints(certificate: X509Certificate): NameConstraints | undefined {
    const value = extension(certificate, [0x55, 0x1d, 0x1e]);
    if (!value) {
        return undefined;
    }
    const constraints: NameConstraints = { permitted: [], excluded: [] };
    for (const part of elements(only(value, sequence).value)) {
        const list = part.tag === 0xa0 ? constraints.permitted : part.tag === 0xa1 ? constraints.excluded : undefined;
        if (!list) {
            throw unreadable("name constraints");
        }
        for (const subtree of elements(part.value)) {
            const [base, ...bounds] = subtree.tag === sequence ? elements(subtree.value) : [];
            // A minimum or maximum is meaningless for DNS and IP names (RFC 5280 §4.2.1.10) and is not
            // understood here, so a CA that sets one is refused rather than half-read.
            if (!base || bounds.length > 0) {
                throw unreadable("name constraints");
            }
            list.push(generalName(base));
        }
    }
    return constraints;
}

/** basicConstraints' pathLenConstraint (2.5.29.19), or undefined when there is none. */
export function pathLength(certificate: X509Certificate): number | undefined {
    const value = extension(certificate, [0x55, 0x1d, 0x13]);
    if (!value) {
        return undefined;
    }
    const length = elements(only(value, sequence).value).find((element) => element.tag === integer);
    if (!length) {
        return undefined;
    }
    if (length.value.length === 0 || length.value.length > 4 || length.value.readUInt8(0) & 0x80) {
        throw unreadable("basic constraints");
    }
    return length.value.readUIntBE(0, length.value.length);
}

/**
 * Whether a CA with these constraints may vouch for this name (RFC 5280 §4.2.1.10).
 *
 * Only DNS and IP are understood — the two a server certificate is for. A name of any other type, or
 * a constraint of any other type, is a refusal: this runs only for chains BoringSSL could not finish,
 * and the safe reading of something unread is no.
 */
export function permits(constraints: NameConstraints, name: GeneralName): boolean {
    const bases = [...constraints.permitted, ...constraints.excluded];
    if (name.kind === "other" || bases.some((base) => base.kind === "other")) {
        return false;
    }
    const sameKind = (base: GeneralName) => base.kind === name.kind;
    if (constraints.excluded.filter(sameKind).some((base) => within(name, base))) {
        return false;
    }
    // A constraint on one type says nothing about another, which is why `constrained-ca.sh` closes
    // every type it was not given a name of.
    const permitted = constraints.permitted.filter(sameKind);
    return permitted.length === 0 || permitted.some((base) => within(name, base));
}

function within(name: GeneralName, base: GeneralName): boolean {
    if (name.kind === "dns" && base.kind === "dns") {
        if (base.name === "") {
            return true;
        }
        if (base.name.startsWith(".")) {
            return name.name.endsWith(base.name);
        }
        return name.name === base.name || name.name.endsWith(`.${base.name}`);
    }
    if (name.kind === "ip" && base.kind === "ip") {
        // An address and its mask: 8 bytes for IPv4, 32 for IPv6. A family mismatch is not a match.
        const size = name.bytes.length;
        if (base.bytes.length !== size * 2) {
            return false;
        }
        for (let i = 0; i < size; i++) {
            const mask = base.bytes.readUInt8(size + i);
            if ((name.bytes.readUInt8(i) & mask) !== (base.bytes.readUInt8(i) & mask)) {
                return false;
            }
        }
        return true;
    }
    return false;
}

/** A subject alternative name as a person would read it. */
export function describeName(name: GeneralName): string {
    switch (name.kind) {
        case "dns":
            return name.name;
        case "ip":
            return name.bytes.length === 4
                ? [...name.bytes].join(".")
                : (name.bytes.toString("hex").match(/.{4}/g) ?? []).join(":");
        default:
            return `a name of type ${name.tag & 0x1f}`;
    }
}
