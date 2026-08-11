import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import { forbidden, unauthorized } from "../http/errors.js";
import { serviceTokenPrefix } from "../plugins/registry.js";
import { verifyAccessToken } from "./tokens.js";

export const refreshCookieName = "note_refresh";

/**
 * The refresh cookie is scoped to `/api/auth` so it is not attached to every request in the
 * application — the only endpoints that may see it are refresh and logout. `SameSite=Strict` is
 * viable because Note has no cross-site entry points; there is no OAuth redirect landing on a POST.
 */
export function refreshCookieOptions(config: { NODE_ENV: string; REFRESH_TOKEN_TTL: number }) {
    return {
        httpOnly: true,
        sameSite: "strict" as const,
        secure: config.NODE_ENV !== "development",
        path: "/api/auth",
        maxAge: config.REFRESH_TOKEN_TTL
    };
}

function bearerToken(request: FastifyRequest): string | undefined {
    const header = request.headers.authorization;
    if (!header?.startsWith("Bearer ")) {
        return undefined;
    }
    const token = header.slice("Bearer ".length).trim();
    return token.length > 0 ? token : undefined;
}

async function authenticate(app: FastifyInstance, request: FastifyRequest): Promise<void> {
    const token = bearerToken(request);
    if (!token) {
        throw unauthorized("Missing access token");
    }
    request.principal = await verifyAccessToken(app.config, token);
}

async function authenticateService(app: FastifyInstance, request: FastifyRequest, token: string): Promise<void> {
    const service = await app.pluginRegistry.authenticateService(token);
    if (!service) {
        throw unauthorized("Invalid service token");
    }
    request.service = service;
}

export const authPlugin = fp(
    async (app: FastifyInstance) => {
        app.decorateRequest("principal", undefined);
        app.decorateRequest("service", undefined);

        app.decorate("requireUser", async function (request: FastifyRequest, _reply: FastifyReply) {
            await authenticate(app, request);
        });

        app.decorate("requireAdmin", async function (request: FastifyRequest, _reply: FastifyReply) {
            await authenticate(app, request);
            if (request.principal?.role !== "admin") {
                throw forbidden("Administrator role required");
            }
        });

        /**
         * Plugin services (D9) authenticate with their own scoped token, never a user's. The result is
         * put on `request.service` and deliberately *not* on `request.principal`: a service must never
         * be mistaken for a user by anything downstream, least of all the ACL guard.
         */
        app.decorate("requirePluginService", async function (request: FastifyRequest, _reply: FastifyReply) {
            const token = bearerToken(request);
            if (!token) {
                throw unauthorized("Missing service token");
            }
            await authenticateService(app, request, token);
        });

        /**
         * The container routes a plugin service shares with the browser (D9): either credential is
         * accepted, and the token's own namespace decides which — `note_svc_` is a service token, and
         * anything else is verified as a user's access token exactly as `requireUser` does. Sniffing
         * rather than falling back matters: a failed service token must not go on to be tried as a
         * user's, and a user's must never reach the registry.
         *
         * Exactly one of `request.principal` and `request.service` is set, never both, so no handler
         * downstream can mistake one for the other. Which of the two ACL rules then applies is
         * `AclService.requireActor`'s decision alone.
         */
        app.decorate("requireUserOrService", async function (request: FastifyRequest, _reply: FastifyReply) {
            const token = bearerToken(request);
            if (!token) {
                throw unauthorized("Missing access token");
            }
            if (token.startsWith(serviceTokenPrefix)) {
                await authenticateService(app, request, token);
                return;
            }
            request.principal = await verifyAccessToken(app.config, token);
        });
    },
    { name: "note-auth" }
);
