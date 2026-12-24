import { execFile } from "node:child_process";

/**
 * Whether macOS would let an update replace this copy of the app (ADR 0101).
 *
 * Squirrel.Mac, which is what electron-updater hands a download to, installs a bundle only if it
 * satisfies the *designated requirement* of the one that is running. For a build signed with a
 * certificate that names the certificate, so the next version passes. An ad-hoc signature has no
 * certificate and its requirement is the hash of that exact build, which no other build can meet: the
 * download would arrive, be refused, and be fetched again six hours later, for ever.
 *
 * Asked of the bundle itself rather than written down by the build, because a copy can be re-signed
 * after it was packaged and the signature is what Squirrel will read.
 */
export function canBeReplaced(executable: string = process.execPath): Promise<boolean> {
    if (process.platform !== "darwin") {
        return Promise.resolve(true);
    }
    return new Promise((resolve) => {
        // `codesign -d` describes on stderr, and fails outright on a bundle with no signature.
        execFile("/usr/bin/codesign", ["-dv", executable], (error, _stdout, stderr) => {
            resolve(!error && hasCertificate(stderr));
        });
    });
}

/** Whether `codesign -dv`'s description is of a signature made with a certificate. */
export function hasCertificate(description: string): boolean {
    return !/^Signature=adhoc$/m.test(description);
}
