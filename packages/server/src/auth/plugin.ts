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

/**
 * The cookie that lets the *browser itself* fetch bytes (ADR 0007).
 *
 * An `<img src>`, an `<a download>` and a `<video>` are navigations: they carry cookies and nothing
 * else, and the access token lives in memory precisely so that no script on the page can read it. So
 * blob reads accept a second, deliberately smaller credential.
 *
 * What keeps it small:
 *
 * - **Path `/api/blobs`.** It is never attached to any other route, so it cannot stand in for an
 *   access token anywhere that matters.
 * - **`GET` only**, enforced below. Uploading, marking a file safe and every other mutation still
 *   need the bearer.
 * - **`SameSite=Strict`**, so another site cannot make the browser send it at all — which is what
 *   makes a read-only cookie safe without a CSRF token to go with it.
 * - **`httpOnly`**, so it is no more readable by a plugin than the refresh cookie is.
 *
 * It carries the same signed access token the header would, and expires with it; the client re-sets
 * it on every refresh. The permission check is completely unchanged — this decides *who is asking*,
 * and `AclService` still decides what they may have.
 */
export const mediaCookieName = "note_media";

export function mediaCookieOptions(config: { NODE_ENV: string; ACCESS_TOKEN_TTL: number }) {
    return {
        httpOnly: true,
        sameSite: "strict" as const,
        secure: config.NODE_ENV !== "development",
        path: "/api/blobs",
        maxAge: config.ACCESS_TOKEN_TTL
    };
}

/** The blob reads the media cookie is allowed to authenticate, and nothing else. */
function isMediaRead(request: FastifyRequest): boolean {
    return request.method === "GET" && request.url.split("?", 1)[0]!.endsWith("/content");
}

function bearerToken(request: FastifyRequest): string | undefined {
    const header = request.headers.authorization;
    if (!header?.startsWith("Bearer ")) {
        return undefined;
    }
    const token = header.slice("Bearer ".length).trim();
    return token.length > 0 ? token : undefined;
}

/** Any uuid, anywhere in a path segment. Container, blob and plugin ids all match it. */
const uuidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * The render token's narrowing (ADR 0006), enforced for HTTP. Two rules, both deliberately blunt:
 *
 * - **Nothing but `GET`.** The credential exists so a headless browser can read one container and
 *   photograph it. It has no business writing, and a bearer token living in a process that executes
 *   plugin code should not be one mistake away from being able to.
 * - **Every uuid in the path must be the container it names.** Not "the `:id` parameter", because
 *   that would have to be right on every route that exists today and on every route added later; the
 *   rule is over the raw path, so a route this workpackage has never seen is covered by construction.
 *
 * The one exception is a blob, and it is an exception to *where the id is read from*, not to the rule.
 * A file container's export is its bytes, so `GET /api/blobs/<blobId>/content?containerId=<scoped>`
 * has to work — and on that route the path uuid is a blob, whose authority comes from the container
 * naming it. So the query parameter is required to be the scoped container, and `BlobService` still
 * has to find a `blob_reference` joining the two before it answers (ADR 0005). A blob the scoped
 * container does not reference is a 404 exactly as it is for anyone else.
 *
 * Note what is *not* here: the permission check. This runs before `AclService.require`, never
 * instead of it — the scope says which container the session may ask about, and the guard still says
 * whether the user may have it (CLAUDE.md §4.2).
 */
const blobPath = /^\/api\/blobs\/[0-9a-f-]{36}(\/content)?$/i;

function enforceScope(request: FastifyRequest): void {
    const scope = request.principal?.scope;
    if (!scope) {
        return;
    }
    if (request.method !== "GET") {
        throw forbidden("This session may only read");
    }
    const [path = "", query = ""] = request.url.split("?", 2);

    if (blobPath.test(path)) {
        // Read from the raw query rather than `request.query`, so the rule does not depend on where
        // in the lifecycle this guard is installed or on a route having declared a schema for it.
        const containerId = new URLSearchParams(query).get("containerId") ?? "";
        if (containerId.toLowerCase() !== scope.containerId.toLowerCase()) {
            throw forbidden("This session is scoped to a single container");
        }
        return;
    }

    for (const id of path.match(uuidPattern) ?? []) {
        if (id.toLowerCase() !== scope.containerId.toLowerCase()) {
            throw forbidden("This session is scoped to a single container");
        }
    }
}

async function authenticate(app: FastifyInstance, request: FastifyRequest): Promise<void> {
    // The header first, always: the cookie is a fallback for the requests a browser makes on its own,
    // not an alternative a caller may choose.
    const token = bearerToken(request) ?? (isMediaRead(request) ? request.cookies[mediaCookieName] : undefined);
    if (!token) {
        throw unauthorized("Missing access token");
    }
    request.principal = await verifyAccessToken(app.config, token);
    enforceScope(request);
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
            // Same order as `authenticate`: the header is the credential, and the media cookie is the
            // fallback for the one thing that cannot send a header — a browser fetching bytes for an
            // element it is rendering. A service token never arrives that way.
            const token = bearerToken(request) ?? (isMediaRead(request) ? request.cookies[mediaCookieName] : undefined);
            if (!token) {
                throw unauthorized("Missing access token");
            }
            if (token.startsWith(serviceTokenPrefix)) {
                await authenticateService(app, request, token);
                return;
            }
            request.principal = await verifyAccessToken(app.config, token);
            enforceScope(request);
        });
    },
    { name: "note-auth" }
);
