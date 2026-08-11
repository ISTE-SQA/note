import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import { forbidden, unauthorized } from "../http/errors.js";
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

export const authPlugin = fp(
    async (app: FastifyInstance) => {
        app.decorateRequest("principal", undefined);

        app.decorate("requireUser", async function (request: FastifyRequest, _reply: FastifyReply) {
            await authenticate(app, request);
        });

        app.decorate("requireAdmin", async function (request: FastifyRequest, _reply: FastifyReply) {
            await authenticate(app, request);
            if (request.principal?.role !== "admin") {
                throw forbidden("Administrator role required");
            }
        });
    },
    { name: "note-auth" }
);
