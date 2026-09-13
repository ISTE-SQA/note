import { getCACertificates, setDefaultCACertificates } from "node:tls";

/**
 * Trusting what the operating system trusts.
 *
 * Node checks a server's certificate against the list it was compiled with — Mozilla's — and never
 * looks at the machine's own store. Chromium does. So an instance behind a CA of its own (cluster6 is
 * a bare IP with a name-constrained CA, which no public CA will sign) opened fine in the browser once
 * the CA was installed, and the app on the same machine said `UNABLE_TO_VERIFY_LEAF_SIGNATURE` for
 * every request its main process made: the health check, the shell download, the API proxy, the sync
 * socket. The page could not have told the difference, because the page never dials the server.
 *
 * Node's answer is `--use-system-ca`, and a packaged Electron app takes no Node flags. This is the
 * same thing done from inside: the bundled list, plus `NODE_EXTRA_CA_CERTS`, plus the system store,
 * made the default every secure context starts from. Everything here that speaks TLS — `fetch`,
 * `undici`'s connector under the tunnel, `ws` through `node:https` — sets no `ca` of its own, so
 * one call reaches all of them. It has to run before the first connection; a context already made
 * keeps the list it was made with.
 */
export function trustSystemCertificates(system: readonly string[] = getCACertificates("system")): number {
    const trusted = new Set(getCACertificates("default"));
    const before = trusted.size;
    for (const certificate of system) {
        trusted.add(certificate);
    }
    setDefaultCACertificates([...trusted]);
    return trusted.size - before;
}
