import { refreshCookieName, scopeNeedsAdmin, type TokenScope } from "@note/protocol";
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from "fastify";
import fp from "fastify-plugin";
import { forbidden, unauthorized } from "../http/errors.js";
import { serviceTokenPrefix } from "../plugins/registry.js";
import { apiTokenPrefix, missingScope } from "../tokens/service.js";
import { verifyAccessToken } from "./tokens.js";

// Defined in `@note/protocol` because the desktop app has to recognise it in a `Set-Cookie` header
// as well; see the note there.
export { refreshCookieName };

/**
 * Whether a session cookie gets the `Secure` attribute.
 *
 * **The origin decides, not `NODE_ENV`.** It used to be `NODE_ENV !== "development"`, and `NODE_ENV`
 * defaults to `development` — so a deployment that forgot one environment variable served both
 * session cookies without `Secure`, over an origin that was https, and nothing anywhere said so. The
 * scheme of the origin the browser actually loads is the fact that matters, and it is one nobody can
 * forget to set: it is the same value CORS and the refresh cookie's scope already come from.
 *
 * A plain-http origin is therefore the only thing that turns this off, which is exactly the
 * development case it exists for. (`config.ts` separately refuses to boot in `development` with an
 * https origin, so the two rules cannot disagree.)
 */
function secureCookies(config: { PUBLIC_ORIGIN: string }): boolean {
    return config.PUBLIC_ORIGIN.startsWith("https:");
}

/**
 * The refresh cookie is scoped to `/api/auth` so it is not attached to every request in the
 * application — the only endpoints that may see it are refresh and logout. `SameSite=Strict` is
 * viable because Note has no cross-site entry points; there is no OAuth redirect landing on a POST.
 */
export function refreshCookieOptions(config: { PUBLIC_ORIGIN: string; REFRESH_TOKEN_TTL: number }) {
    return {
        httpOnly: true,
        sameSite: "strict" as const,
        secure: secureCookies(config),
        path: "/api/auth",
        maxAge: config.REFRESH_TOKEN_TTL
    };
}

/**
 * The cookie that lets the *browser itself* fetch bytes (ADR 0005).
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

/** The media cookie's options: http-only, strict, scoped to `/api/blobs`, as long-lived as an access token. */
export function mediaCookieOptions(config: { PUBLIC_ORIGIN: string; ACCESS_TOKEN_TTL: number }) {
    return {
        httpOnly: true,
        sameSite: "strict" as const,
        secure: secureCookies(config),
        path: "/api/blobs",
        maxAge: config.ACCESS_TOKEN_TTL
    };
}

/**
 * The sibling of {@link mediaCookieName}, for the one other thing a browser fetches as a navigation:
 * a desktop installer (ADR 0101).
 *
 * Downloading a 200 MB file has to be a navigation — the browser streams it to disk with a progress
 * bar and a Save dialog, where `fetch` would hold the whole thing in a Blob in the tab — and a
 * navigation carries cookies and nothing else. Every constraint the media cookie is narrow by is
 * repeated here rather than relaxed: `GET` only, `SameSite=Strict`, `httpOnly`, and a path of
 * `/api/desktop` so it is attached to nothing else in the application.
 *
 * A separate name and not a second path for the same one, because `request.cookies[name]` cannot
 * tell two same-named cookies apart and would silently pick whichever the browser sent first.
 */
export const downloadCookieName = "note_download";

/** Cookie options for the download cookie: as the media cookie's, but scoped to `/api/desktop`. */
export function downloadCookieOptions(config: { PUBLIC_ORIGIN: string; ACCESS_TOKEN_TTL: number }) {
    return {
        httpOnly: true,
        sameSite: "strict" as const,
        secure: secureCookies(config),
        path: "/api/desktop",
        maxAge: config.ACCESS_TOKEN_TTL
    };
}

/** The blob reads the media cookie is allowed to authenticate, and nothing else. */
function isMediaRead(request: FastifyRequest): boolean {
    return request.method === "GET" && request.url.split("?", 1)[0]!.endsWith("/content");
}

/** The release reads the download cookie is allowed to authenticate, and nothing else. */
function isReleaseRead(request: FastifyRequest): boolean {
    return request.method === "GET" && request.url.split("?", 1)[0]!.startsWith("/api/desktop/updates/");
}

/** Whichever of the two narrow cookies this request is eligible for, if any. */
function navigationCookie(request: FastifyRequest): string | undefined {
    if (isMediaRead(request)) {
        return request.cookies[mediaCookieName];
    }
    if (isReleaseRead(request)) {
        return request.cookies[downloadCookieName];
    }
    return undefined;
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
 * The render token's narrowing (ADR 0006), enforced for HTTP.
 *
 * **This is an allowlist, and the reason it is one is a bug it used to have.** The rule was once
 * "every uuid in the path must be the scoped container", which reads as though it covers every route
 * by construction — and does, for routes that name a container in their path. It says nothing at all
 * about the two shapes that do not: a route carrying ids in the *query string*, and a route carrying
 * no id whatever. Both fell straight through. `GET /api/containers/contents?ids=…` returned the
 * markdown of any container the user could read, and `GET /api/search` searched all of it. A
 * credential minted so a headless browser could photograph one container could read the requester's
 * entire corpus — from inside the one process in the system that executes untrusted plugin code, and
 * with the token sitting in that page's own query string where any plugin can read it.
 *
 * So the question is inverted. A scoped session may reach exactly three things, and everything else
 * is refused before it reaches a handler:
 *
 *  1. **`GET` only.** The credential exists to read one container and photograph it. A bearer token
 *     living in a process that runs plugin code must not be one mistake away from writing.
 *  2. **Its own container**, by any route that names it — every uuid in the path must be the scoped
 *     one, which is the old rule kept for what it was always right about. The blob routes are the
 *     documented exception to *where the id is read from*: a file container's export is its bytes, so
 *     `GET /api/blobs/<blobId>/content?containerId=<scoped>` reads the container from the query
 *     instead, and `BlobService` still has to find a `blob_reference` joining the two (ADR 0005).
 *  3. **Instance metadata that names no container**: the caller's own account, the plugin runtime it
 *     has to load code from, and the container-type listing. {@link scopedMetadataRoutes} is the
 *     whole of it, and it is a literal list rather than a pattern so that a route added later is
 *     refused until somebody decides otherwise — which is the direction this guard should fail in.
 *
 * Note what is *not* here: the permission check. This runs before `AclService.require`, never
 * instead of it — the scope says which container the session may ask about, and the guard still says
 * whether the user may have it (CLAUDE.md §4.2).
 */
const blobPath = /^\/api\/blobs\/[0-9a-f-]{36}(\/content)?$/i;

/**
 * The id-less GETs a scoped session may make. Every one of them answers with instance metadata or
 * with the caller's own account — nothing about another container, and nothing about another person.
 *
 * The export page needs all three before it can draw anything: `/api/auth/me` is how it proves the
 * token and learns whose session it is, `/api/plugins/runtime` is where the plugin bundle's URL comes
 * from, and `/api/container-types` is the type descriptor for what it is about to mount.
 */
const scopedMetadataRoutes = new Set(["/api/auth/me", "/api/plugins/runtime", "/api/container-types"]);

function enforceScope(request: FastifyRequest): void {
    const scope = request.principal?.scope;
    if (!scope) {
        return;
    }
    if (request.method !== "GET") {
        throw forbidden("This session may only read");
    }
    const [path = "", query = ""] = request.url.split("?", 2);
    const scoped = scope.containerId.toLowerCase();

    if (blobPath.test(path)) {
        // Read from the raw query rather than `request.query`, so the rule does not depend on where
        // in the lifecycle this guard is installed or on a route having declared a schema for it.
        const containerId = new URLSearchParams(query).get("containerId") ?? "";
        if (containerId.toLowerCase() !== scoped) {
            throw forbidden("This session is scoped to a single container");
        }
        return;
    }

    const ids = path.match(uuidPattern) ?? [];
    if (ids.length === 0) {
        // The half that used to be missing. A route that names no container is not thereby harmless:
        // it is either metadata somebody has decided a render may have, or it is refused.
        if (!scopedMetadataRoutes.has(path)) {
            throw forbidden("This session is scoped to a single container");
        }
        return;
    }

    for (const id of ids) {
        if (id.toLowerCase() !== scoped) {
            throw forbidden("This session is scoped to a single container");
        }
    }
    // A route may name its own container in the path *and* another one in the query — `can-embed`
    // takes `?target=`, and an embed check is a question about a container this session may not ask
    // about. Any uuid in the query has to be the scoped one too.
    for (const value of new URLSearchParams(query).values()) {
        for (const id of value.match(uuidPattern) ?? []) {
            if (id.toLowerCase() !== scoped) {
                throw forbidden("This session is scoped to a single container");
            }
        }
    }
}

async function authenticate(app: FastifyInstance, request: FastifyRequest): Promise<void> {
    // The header first, always: the cookie is a fallback for the requests a browser makes on its own,
    // not an alternative a caller may choose.
    const token = bearerToken(request) ?? navigationCookie(request);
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
        app.decorateRequest("token", undefined);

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
        /**
         * preHandler factory: a personal access token carrying `scope`, and nothing else (ADR 0100).
         *
         * **It is not a session and must never become one.** The credential is deliberately absent
         * from `requireUser`, `requireAdmin` and `requireUserOrService`: a token in a file on
         * somebody's laptop may reach exactly the endpoints that have declared which scope they
         * want, and every other route refuses it for the same reason it refuses a random string —
         * nothing there knows what it is. That is `enforceScope`'s lesson applied before the fact
         * rather than after: what a narrow credential may reach is an allowlist, so a route added
         * tomorrow is out of reach until somebody puts it in reach on purpose.
         *
         * The account's role is re-read on every request by `ApiTokenService.verify`, so a
         * `releases:write` token whose holder has since been demoted authenticates and is then
         * refused here — the credential is valid and the permission is gone, and the two are
         * different sentences.
         */
        app.decorate("requireTokenScope", function (scope: TokenScope): preHandlerHookHandler {
            return async function (request: FastifyRequest, _reply: FastifyReply) {
                const presented = bearerToken(request);
                if (!presented?.startsWith(apiTokenPrefix)) {
                    throw unauthorized("This endpoint needs a personal access token");
                }
                const token = await app.apiTokens.verify(presented);
                if (!token.scopes.includes(scope)) {
                    throw missingScope(scope);
                }
                if (scopeNeedsAdmin(scope) && token.role !== "admin") {
                    throw forbidden("Administrator role required");
                }
                request.token = token;
            };
        });

        app.decorate("requireUserOrService", async function (request: FastifyRequest, _reply: FastifyReply) {
            // Same order as `authenticate`: the header is the credential, and the media cookie is the
            // fallback for the one thing that cannot send a header — a browser fetching bytes for an
            // element it is rendering. A service token never arrives that way.
            const token = bearerToken(request) ?? navigationCookie(request);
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
