import type { UserRole } from "@note/protocol";

/**
 * The authenticated principal, derived from the access token alone — no database round trip on the
 * hot path. Anything that must reflect the current state of the account (disabled, role changed) is
 * checked at the session layer instead, and takes effect within one access-token lifetime.
 */
export interface AuthPrincipal {
    userId: string;
    role: UserRole;
    familyId: string;
}
