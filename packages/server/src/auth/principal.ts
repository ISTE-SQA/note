import type { UserRole } from "@note/protocol";
import type { FastifyRequest } from "fastify";

/**
 * The authenticated principal, derived from the access token alone — no database round trip on the
 * hot path. Anything that must reflect the current state of the account (disabled, role changed) is
 * checked at the session layer instead, and takes effect within one access-token lifetime.
 */
export interface AuthPrincipal {
    userId: string;
    role: UserRole;
    familyId: string;
    /**
     * Set only when the credential was a render token (D13, ADR 0006): the one container this session
     * may address. It **narrows** the principal and never widens it — the user is the same user, the
     * ACL guard runs the same way, and everything outside the named container is refused before the
     * guard is reached. Absent on every ordinary session, which is what makes those unrestricted.
     */
    scope?: { containerId: string };
    /**
     * When this credential lapses, in epoch milliseconds. Enforced by `jwtVerify` on every HTTP
     * request; enforced by the WebSocket gateway's own clock on a socket, which is authenticated once
     * and then held open (see {@link AccessTokenClaims.expiresAt}).
     */
    expiresAt: number;
}

/**
 * A plugin service (D9), authenticated by its scoped service token rather than a user's credentials.
 * It is deliberately not an `AuthPrincipal`: a service is not a person, has no grants, and must never
 * be able to reach the code paths that resolve a user's ACL. What it may touch is decided by
 * `AclService.resolveService` and nowhere else.
 */
export interface ServicePrincipal {
    pluginId: string;
    /** The container types the plugin's manifest declares. The whole of its authority. */
    containerTypes: string[];
    /** `backend.events` from the manifest: what the service asked to be pushed over its socket. */
    events: string[];
}

/** A plugin service acting on its own behalf, wrapped so it can never be read as a user id. */
export interface ServiceActor {
    service: ServicePrincipal;
}

/**
 * Who a container operation is being performed for: a user id, or a plugin service (D9). The two
 * kinds share one parameter so that the branch between them exists in exactly one place —
 * `AclService.requireActor` — rather than once per route or once per container method. A bare string
 * is a user because that is what every caller of the container service already passes and what the
 * ACL tables are keyed by; a service has to be wrapped, and is therefore impossible to pass by
 * accident.
 */
export type Actor = string | ServiceActor;

/**
 * The acting principal of a request behind `requireUserOrService`. That guard sets exactly one of the
 * two, so this is total — and it is the only place a route tells the two credentials apart, which is
 * what keeps every handler a single code path with a single guard behind it (CLAUDE.md §4.2).
 */
export function actorOf(request: FastifyRequest): Actor {
    return request.service ? { service: request.service } : request.principal!.userId;
}
