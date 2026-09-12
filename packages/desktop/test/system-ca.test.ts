import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { trustSystemCertificates } from "../src/system-ca.js";

/**
 * An instance behind a CA of its own, the way cluster6 is: a bare IP, a leaf signed by a private CA,
 * and a server that sends the leaf alone. With the CA installed, the browser opened it and the app's
 * main process said `UNABLE_TO_VERIFY_LEAF_SIGNATURE` — so that is the first thing asserted here,
 * because a test that only showed success could not tell the fix from a server nobody checks.
 *
 * The CA is handed in as "the system store" rather than installed into the real one, which a test
 * has no business writing to.
 */
describe("a server whose CA the machine trusts and Node does not", () => {
    let dir: string;
    let server: Server;
    let origin: string;
    let ca: string;

    beforeAll(async () => {
        dir = mkdtempSync(join(tmpdir(), "note-system-ca-"));
        const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
        writeFileSync(join(dir, "leaf.ext"), "subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\n");
        openssl(
            "req",
            ...["-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1"],
            ...["-subj", "/CN=Note test CA", "-keyout", "ca.key", "-out", "ca.pem"],
            ...["-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign"]
        );
        openssl(
            "req",
            ...["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"],
            ...["-subj", "/CN=127.0.0.1", "-keyout", "leaf.key", "-out", "leaf.csr"]
        );
        openssl(
            "x509",
            ...["-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "1"],
            ...["-extfile", "leaf.ext", "-out", "leaf.pem"]
        );
        ca = readFileSync(join(dir, "ca.pem"), "utf8");

        server = createServer(
            { key: readFileSync(join(dir, "leaf.key")), cert: readFileSync(join(dir, "leaf.pem")) },
            (_, res) => res.end("ok")
        );
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(() => {
        server?.close();
        rmSync(dir, { recursive: true, force: true });
    });

    it("is refused until the system's CAs are trusted, and answered after", async () => {
        const refused = await fetch(origin).then(
            () => undefined,
            (error: Error & { cause?: { code?: string } }) => error.cause?.code
        );
        expect(refused).toBe("UNABLE_TO_VERIFY_LEAF_SIGNATURE");

        const bundled = getCACertificates("bundled").length;
        expect(trustSystemCertificates([ca])).toBe(1);

        // `undici`'s own fetch and connector, as the tunnel installs them, on a fresh pool.
        const { Agent, fetch: undiciFetch } = await import("undici");
        const response = await undiciFetch(origin, { dispatcher: new Agent() });
        expect(await response.text()).toBe("ok");

        // Added to, not replaced: every public server is still one the app can reach.
        expect(getCACertificates("default").length).toBeGreaterThanOrEqual(bundled + 1);
    });
});
