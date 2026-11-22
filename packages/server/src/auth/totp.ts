import { generateSecret, generateURI, verify } from "otplib";

/**
 * TOTP, wrapped so the rest of the codebase never sees otplib's API surface. Enrolment (generating a
 * secret, showing a QR code, confirming the first code) lands with the settings dialog in Milestone 5;
 * verification is needed now because login has to handle accounts that already have a factor.
 */

/** One step of tolerance in each direction — enough for clock drift, not enough to widen the window. */
const epochToleranceSeconds = 30;

/** A fresh TOTP secret for enrolment. */
export function generateTotpSecret(): string {
    return generateSecret();
}

/** The `otpauth://` URI an authenticator app scans to enrol a secret, labelled with the account's address. */
export function totpEnrolmentUri(secret: string, email: string): string {
    return generateURI({ issuer: "Note", label: email, secret });
}

/** Whether a code is valid for a secret within one step of drift; a malformed one is simply invalid. */
export async function verifyTotp(secret: string, token: string): Promise<boolean> {
    try {
        const result = await verify({ secret, token, epochTolerance: epochToleranceSeconds });
        return result.valid;
    } catch {
        // A malformed secret or token is a failed authentication, not a server error.
        return false;
    }
}
