/**
 * Every route the platform serves, declared once (ADR 0107).
 *
 * ### Why this exists
 *
 * ADR 0002 put an abstraction layer between the shell and the platform and gave it two backends: the
 * real server, and the desktop app's `LocalOrigin`. What the layer never had was a **declared
 * surface**, so both backends implemented it by convention, and the convention was kept in prose.
 *
 * That cost three shipped bugs in three weeks, each a different way for two sides to disagree about
 * something nothing wrote down — a query string one of them did not send, a credential one of them
 * could not use, a route neither had noticed was missing offline. This file is the thing they now
 * disagree with instead of with each other.
 *
 * ### What it is for
 *
 * 1. **The URL has one implementation.** `LocalStore` is keyed by `pathname + search` (ADR 0041), so
 *    a URL built two ways is a cache key built two ways: the copy holds the bytes, the shell asks a
 *    question the copy has never heard, and the answer is "there is nothing here". {@link url} is the
 *    only place a path or a query string is assembled, on either side of the wire.
 * 2. **The credential is stated where the caller can read it.** {@link Route.actor} is what the
 *    platform will accept. A walk that carries a user's bearer can be written against it, rather than
 *    discovering at runtime — in the field, on somebody's machine — that a route wanted a plugin
 *    service token and answered `401` to every request it ever made.
 * 3. **The offline backend is exhaustive over it.** `packages/desktop/src/store/offline.ts` maps
 *    every name below to what the app does with no server. Adding a route here stops that package
 *    compiling until somebody decides, which is the only known way to keep "we never implemented
 *    this offline" from being byte-identical to "this worked".
 *
 * ### What it is not
 *
 * **Not the registration.** The server still registers its own routes with its own schemas; this
 * describes them. `packages/server/test/routes.test.ts` asserts the description and the registrations
 * are the same set, with the same methods and the same guards, which is what keeps a description
 * honest at a fraction of what generating one from the other would cost (ADR 0107, stage 4).
 *
 * **Not the schemas, yet.** Request and response shapes stay where they are — many are declared
 * inside the route file that uses them, and hoisting 111 of them is a separate job with its own
 * risks. Adding them here later is additive and changes nothing below.
 */

/** Which credential the platform accepts. The names are the guards in `packages/server/src/auth/`. */
export type Actor =
    /** No credential at all: health, the login endpoints, a plugin's static assets, the socket. */
    | "public"
    | "user"
    | "admin"
    /** Either a signed-in person or a plugin service; `AclService.requireActor` tells them apart. */
    | "userOrService"
    /** A plugin service token (`note_svc_`) and nothing else. */
    | "service"
    | "renderService"
    /** A personal access token carrying `releases:write` (ADR 0100). */
    | "releaseToken";

export interface Route {
    readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    /** As the server registers it, `:param` and all — the key this is checked against. */
    readonly pattern: string;
    readonly actor: Actor;
}

export const routes = {
    agentApprovals: { method: "GET", pattern: "/api/agent/approvals", actor: "user" },
    agentModels: { method: "GET", pattern: "/api/agent/models", actor: "user" },
    authAccounts: { method: "GET", pattern: "/api/auth/accounts", actor: "admin" },
    authAccountUpdate: { method: "PATCH", pattern: "/api/auth/accounts/:id", actor: "admin" },
    authInviteDelete: { method: "DELETE", pattern: "/api/auth/invites/:id", actor: "admin" },
    authInviteRedeemCreate: { method: "POST", pattern: "/api/auth/invites/redeem", actor: "public" },
    authInvites: { method: "GET", pattern: "/api/auth/invites", actor: "admin" },
    authInvitesCreate: { method: "POST", pattern: "/api/auth/invites", actor: "admin" },
    authLoginCreate: { method: "POST", pattern: "/api/auth/login", actor: "public" },
    authLogoutCreate: { method: "POST", pattern: "/api/auth/logout", actor: "public" },
    authMe: { method: "GET", pattern: "/api/auth/me", actor: "user" },
    authMeUpdate: { method: "PATCH", pattern: "/api/auth/me", actor: "user" },
    authMePasswordCreate: { method: "POST", pattern: "/api/auth/me/password", actor: "user" },
    authMeSettingsUpdate: { method: "PATCH", pattern: "/api/auth/me/settings", actor: "user" },
    authMeTotpConfirmCreate: { method: "POST", pattern: "/api/auth/me/totp/confirm", actor: "user" },
    authMeTotpCreate: { method: "POST", pattern: "/api/auth/me/totp", actor: "user" },
    authMeTotpDelete: { method: "DELETE", pattern: "/api/auth/me/totp", actor: "user" },
    authPasskeyDelete: { method: "DELETE", pattern: "/api/auth/passkeys/:id", actor: "user" },
    authPasskeys: { method: "GET", pattern: "/api/auth/passkeys", actor: "user" },
    authPasskeysChallengeCreate: { method: "POST", pattern: "/api/auth/passkeys/challenge", actor: "user" },
    authPasskeysCreate: { method: "POST", pattern: "/api/auth/passkeys", actor: "user" },
    authPasskeysLoginChallengeCreate: {
        method: "POST",
        pattern: "/api/auth/passkeys/login/challenge",
        actor: "public"
    },
    authPasskeysLoginCreate: { method: "POST", pattern: "/api/auth/passkeys/login", actor: "public" },
    authPasskeysSupport: { method: "GET", pattern: "/api/auth/passkeys/support", actor: "public" },
    authPasskeyUpdate: { method: "PATCH", pattern: "/api/auth/passkeys/:id", actor: "user" },
    authRefreshCreate: { method: "POST", pattern: "/api/auth/refresh", actor: "public" },
    authSessionDelete: { method: "DELETE", pattern: "/api/auth/sessions/:familyId", actor: "user" },
    authSessions: { method: "GET", pattern: "/api/auth/sessions", actor: "user" },
    authSessionsRevokeOthersCreate: { method: "POST", pattern: "/api/auth/sessions/revoke-others", actor: "user" },
    blob: { method: "GET", pattern: "/api/blobs/:id", actor: "userOrService" },
    blobContent: { method: "GET", pattern: "/api/blobs/:id/content", actor: "userOrService" },
    blobContentSet: { method: "PUT", pattern: "/api/blobs/:id/content", actor: "userOrService" },
    blobCreate: { method: "POST", pattern: "/api/blobs", actor: "userOrService" },
    blobSource: { method: "GET", pattern: "/api/blobs/:id/source", actor: "userOrService" },
    blobUpdate: { method: "PATCH", pattern: "/api/blobs/:id", actor: "userOrService" },
    chat: { method: "GET", pattern: "/api/chats/:id", actor: "user" },
    chatActiveCreate: { method: "POST", pattern: "/api/chats/:id/active", actor: "user" },
    chatCreate: { method: "POST", pattern: "/api/chats", actor: "user" },
    chatForkCreate: { method: "POST", pattern: "/api/chats/:id/fork", actor: "user" },
    chats: { method: "GET", pattern: "/api/chats", actor: "user" },
    chatUpdate: { method: "PATCH", pattern: "/api/chats/:id", actor: "user" },
    container: { method: "GET", pattern: "/api/containers/:id", actor: "userOrService" },
    containerAcl: { method: "GET", pattern: "/api/containers/:id/acl", actor: "user" },
    containerAclSet: { method: "PUT", pattern: "/api/containers/:id/acl", actor: "user" },
    containerAclLeave: { method: "DELETE", pattern: "/api/containers/:id/acl/me", actor: "user" },
    containerBatch: { method: "GET", pattern: "/api/containers/batch", actor: "userOrService" },
    containerBlobs: { method: "GET", pattern: "/api/containers/:id/blobs", actor: "userOrService" },
    containerBlobsBatch: { method: "GET", pattern: "/api/containers/blobs", actor: "userOrService" },
    containerByType: { method: "GET", pattern: "/api/containers/by-type", actor: "service" },
    containerChanges: { method: "GET", pattern: "/api/containers/changes", actor: "user" },
    containerFirstCopy: { method: "GET", pattern: "/api/containers/all", actor: "user" },
    containerCanEmbed: { method: "GET", pattern: "/api/containers/:id/can-embed", actor: "userOrService" },
    containerChildren: { method: "GET", pattern: "/api/containers/:id/children", actor: "userOrService" },
    containerChildrenBatch: { method: "GET", pattern: "/api/containers/children", actor: "userOrService" },
    containerContent: { method: "GET", pattern: "/api/containers/:id/content", actor: "userOrService" },
    containerContents: { method: "GET", pattern: "/api/containers/contents", actor: "userOrService" },
    containerContentSet: { method: "PUT", pattern: "/api/containers/:id/content", actor: "userOrService" },
    containerCopyCreate: { method: "POST", pattern: "/api/containers/:id/copy", actor: "userOrService" },
    containerCrdt: { method: "GET", pattern: "/api/containers/:id/crdt", actor: "userOrService" },
    containerDiscardCreate: { method: "POST", pattern: "/api/containers/:id/discard", actor: "service" },
    containerCrdtBatch: { method: "GET", pattern: "/api/containers/crdt", actor: "userOrService" },
    containerCrdtSet: { method: "PUT", pattern: "/api/containers/:id/crdt", actor: "service" },
    containerCreate: { method: "POST", pattern: "/api/containers", actor: "userOrService" },
    containerDelete: { method: "DELETE", pattern: "/api/containers/:id", actor: "userOrService" },
    containerExportCreate: { method: "POST", pattern: "/api/containers/:id/export", actor: "user" },
    containerMirrorCreate: { method: "POST", pattern: "/api/containers/:id/mirror", actor: "user" },
    containerMoveCreate: { method: "POST", pattern: "/api/containers/:id/move", actor: "userOrService" },
    containerPurgeCreate: { method: "POST", pattern: "/api/containers/:id/purge", actor: "user" },
    containerRestoreCreate: { method: "POST", pattern: "/api/containers/:id/restore", actor: "userOrService" },
    containerRoots: { method: "GET", pattern: "/api/containers/roots", actor: "user" },
    containerSearchCreate: { method: "POST", pattern: "/api/containers/:id/search", actor: "user" },
    containerSharing: { method: "GET", pattern: "/api/containers/:id/sharing", actor: "user" },
    containerShares: { method: "GET", pattern: "/api/containers/shares", actor: "user" },
    containerSecrets: { method: "GET", pattern: "/api/containers/:id/secrets", actor: "service" },
    containerSecretsSet: { method: "PUT", pattern: "/api/containers/:id/secrets", actor: "userOrService" },
    containerSecretsStatus: { method: "GET", pattern: "/api/containers/:id/secrets/status", actor: "user" },
    containerText: { method: "GET", pattern: "/api/containers/:id/text", actor: "userOrService" },
    containerTexts: { method: "GET", pattern: "/api/containers/texts", actor: "userOrService" },
    containerTrash: { method: "GET", pattern: "/api/containers/trash", actor: "user" },
    containerTrashEmpty: { method: "POST", pattern: "/api/containers/trash/empty", actor: "user" },
    containerTypes: { method: "GET", pattern: "/api/container-types", actor: "user" },
    containerUpdate: { method: "PATCH", pattern: "/api/containers/:id", actor: "userOrService" },
    desktopReleases: { method: "GET", pattern: "/api/desktop/releases", actor: "user" },
    desktopReleaseArtifactSet: { method: "PUT", pattern: "/api/desktop/releases/artifact", actor: "releaseToken" },
    desktopReleasesCreate: { method: "POST", pattern: "/api/desktop/releases", actor: "releaseToken" },
    desktopUpdateFile: { method: "GET", pattern: "/api/desktop/updates/:platform/:file", actor: "user" },
    exportJob: { method: "GET", pattern: "/api/exports/:id", actor: "user" },
    health: { method: "GET", pattern: "/api/health", actor: "public" },
    healthReady: { method: "GET", pattern: "/api/health/ready", actor: "public" },
    instanceSettings: { method: "GET", pattern: "/api/instance/settings", actor: "user" },
    instanceSettingsUpdate: { method: "PATCH", pattern: "/api/instance/settings", actor: "admin" },
    internalRenderJobs: { method: "GET", pattern: "/api/internal/render/jobs/:id", actor: "renderService" },
    internalRenderJobsFailureCreate: {
        method: "POST",
        pattern: "/api/internal/render/jobs/:id/failure",
        actor: "renderService"
    },
    internalRenderJobsResultCreate: {
        method: "POST",
        pattern: "/api/internal/render/jobs/:id/result",
        actor: "renderService"
    },
    notificationDelete: { method: "DELETE", pattern: "/api/notifications/:id", actor: "user" },
    notificationMutes: { method: "GET", pattern: "/api/notifications/mutes", actor: "user" },
    notificationMutesSet: { method: "PUT", pattern: "/api/notifications/mutes", actor: "user" },
    notificationReadCreate: { method: "POST", pattern: "/api/notifications/read", actor: "user" },
    notificationSources: { method: "GET", pattern: "/api/notifications/sources", actor: "user" },
    notifications: { method: "GET", pattern: "/api/notifications", actor: "user" },
    notificationsClear: { method: "DELETE", pattern: "/api/notifications", actor: "user" },
    pluginAssets: { method: "GET", pattern: "/api/plugins/:id/assets/*", actor: "public" },
    /**
     * What each enabled plugin's bundle is made of. `?files=<id>,<id>` adds the paths for those
     * plugins and nothing else — see `pluginBundleSchema`, and ADR 0102 for why a cache asks this
     * rather than asking about every file it holds.
     */
    pluginBundles: { method: "GET", pattern: "/api/plugins/bundles", actor: "user" },
    pluginCreate: { method: "POST", pattern: "/api/plugins", actor: "admin" },
    pluginDelete: { method: "DELETE", pattern: "/api/plugins/:id", actor: "admin" },
    pluginMe: { method: "GET", pattern: "/api/plugins/me", actor: "service" },
    pluginRpcCreate: { method: "POST", pattern: "/api/plugins/:id/rpc", actor: "user" },
    pluginRuntime: { method: "GET", pattern: "/api/plugins/runtime", actor: "user" },
    plugins: { method: "GET", pattern: "/api/plugins", actor: "admin" },
    pluginTokenCreate: { method: "POST", pattern: "/api/plugins/:id/token", actor: "admin" },
    pluginTriggersCreate: { method: "POST", pattern: "/api/plugin/triggers", actor: "service" },
    pluginUpdate: { method: "PATCH", pattern: "/api/plugins/:id", actor: "admin" },
    pluginUserSettingsUpdate: { method: "PATCH", pattern: "/api/plugins/:id/user-settings", actor: "user" },
    /** A phone's registration for pushed notifications (ADR 0211). */
    pushDevices: { method: "GET", pattern: "/api/push/devices", actor: "user" },
    pushDevicesCreate: { method: "POST", pattern: "/api/push/devices", actor: "user" },
    pushDeviceDelete: { method: "DELETE", pattern: "/api/push/devices/:id", actor: "user" },
    search: { method: "GET", pattern: "/api/search", actor: "user" },
    socket: { method: "GET", pattern: "/api/ws", actor: "public" },
    storage: { method: "GET", pattern: "/api/storage", actor: "user" },
    tokenCreate: { method: "POST", pattern: "/api/tokens", actor: "user" },
    tokenDelete: { method: "DELETE", pattern: "/api/tokens/:id", actor: "user" },
    tokens: { method: "GET", pattern: "/api/tokens", actor: "user" },
    users: { method: "GET", pattern: "/api/users", actor: "user" },
    viewGroupDelete: { method: "DELETE", pattern: "/api/view-groups/:id", actor: "user" },
    viewGroupReorderCreate: { method: "POST", pattern: "/api/view-groups/:id/reorder", actor: "user" },
    viewGroups: { method: "GET", pattern: "/api/view-groups", actor: "user" },
    viewGroupsCreate: { method: "POST", pattern: "/api/view-groups", actor: "user" },
    viewGroupUpdate: { method: "PATCH", pattern: "/api/view-groups/:id", actor: "user" },
    workflowCatalogue: { method: "GET", pattern: "/api/workflows/:id/catalogue", actor: "user" },
    workflowRun: { method: "GET", pattern: "/api/workflows/:id/runs/:runId", actor: "user" },
    workflowRuns: { method: "GET", pattern: "/api/workflows/:id/runs", actor: "user" },
    workflowRunsCreate: { method: "POST", pattern: "/api/workflows/:id/runs", actor: "user" }
} as const satisfies Record<string, Route>;

export type RouteName = keyof typeof routes;

/** Splits a pattern into its segments, as a union. */
type Segment<P extends string> = P extends `${infer Head}/${infer Tail}` ? Head | Segment<Tail> : P;
/** `:id` is a parameter named `id`; the trailing wildcard is one named `rest`. */
type ParamOf<S extends string> = S extends `:${infer Name}` ? Name : S extends "*" ? "rest" : never;

/** The names a pattern needs filled in, as a union — `never` for a pattern that needs none. */
export type PathParams<P extends string> = ParamOf<Segment<P>>;

type ParamsFor<N extends RouteName> = PathParams<(typeof routes)[N]["pattern"]>;
type Fixed = { [N in RouteName]: [ParamsFor<N>] extends [never] ? N : never }[RouteName];
type Parameterised = Exclude<RouteName, Fixed>;

/**
 * What a query may carry. `undefined` is left out rather than serialised, because `?after=undefined`
 * is a real request for a container called "undefined" and the server will say so.
 */
export type Query = Readonly<Record<string, string | number | boolean | undefined>>;

/**
 * The URL for a route, and **the only place either side of the wire builds one**.
 *
 * ```ts
 * url("containerRoots");                                    // /api/containers/roots
 * url("containerChildren", { id }, { limit: 200 });         // /api/containers/<id>/children?limit=200
 * url("blobContent", { id: blobId }, { containerId });      // /api/blobs/<id>/content?containerId=…
 * ```
 *
 * Parameters are required by the type when the pattern has them and refused when it does not, so a
 * pattern that gains one breaks its callers rather than quietly producing `/api/containers//children`.
 */
export function url<N extends Fixed>(name: N, query?: Query): string;
export function url<N extends Parameterised>(
    name: N,
    params: Readonly<Record<ParamsFor<N>, string>>,
    query?: Query
): string;
export function url(name: RouteName, second?: unknown, third?: unknown): string {
    const parameterised = routes[name].pattern.includes("/:") || routes[name].pattern.endsWith("/*");
    const params = (parameterised ? second : undefined) as Record<string, string> | undefined;
    const query = (parameterised ? third : second) as Query | undefined;
    const path = routes[name].pattern
        .split("/")
        .map((segment) => {
            if (segment.startsWith(":")) {
                return encodeURIComponent(need(params, segment.slice(1), name));
            }
            // The wildcard is a path, so its slashes are structure and must survive. Its own segments
            // are encoded by whoever built it — `plugin-assets` builds one out of a manifest.
            return segment === "*" ? need(params, "rest", name) : segment;
        })
        .join("/");
    return path + search(query);
}

function need(params: Record<string, string> | undefined, name: string, route: string): string {
    const value = params?.[name];
    if (value === undefined || value === "") {
        throw new Error(`the route "${route}" needs a ${name}`);
    }
    return value;
}

/**
 * The query string, canonically.
 *
 * **Sorted, and that is not cosmetic.** Two callers asking the same question have to produce the same
 * string, byte for byte, or the copy holds a row under one of them and is asked for the other. Key
 * order is the way that goes wrong without anybody writing different code: `URLSearchParams` preserves
 * insertion order, so `{ limit, after }` and `{ after, limit }` are different cache keys for the same
 * request. Sorting removes the question.
 */
function search(query: Query | undefined): string {
    if (!query) {
        return "";
    }
    const params = new URLSearchParams();
    for (const key of Object.keys(query).sort()) {
        const value = query[key];
        if (value !== undefined) {
            params.set(key, String(value));
        }
    }
    const text = params.toString();
    return text ? `?${text}` : "";
}

/** One route, with the work that does not depend on the request done once. See {@link byMethod}. */
interface Prepared {
    name: RouteName;
    pattern: string[];
    wildcard: boolean;
}

/**
 * The table, split and bucketed by method — **once**, not per call.
 *
 * {@link match} is on the desktop app's path for every request the window makes and for every
 * response its copy stores, and it used to walk all of the routes and `split("/")` each pattern every
 * time. A V8 CPU profile of one first copy put it at 5% of the process's own time: two hundred
 * patterns split thirty thousand times, to answer a question whose answer never changes.
 *
 * Built lazily so that importing this module costs nothing, and by method so that a `GET` never looks
 * at a `DELETE`.
 */
const prepared = new Map<string, Prepared[]>();

function byMethod(method: string): Prepared[] {
    const held = prepared.get(method);
    if (held) {
        return held;
    }
    const made: Prepared[] = [];
    for (const name of Object.keys(routes) as RouteName[]) {
        if (routes[name].method !== method) {
            continue;
        }
        const pattern = routes[name].pattern.split("/");
        made.push({ name, pattern, wildcard: pattern[pattern.length - 1] === "*" });
    }
    prepared.set(method, made);
    return made;
}

/**
 * Which route a request belongs to, or nothing if the platform has no such route.
 *
 * The inverse of {@link url}, and the reason the desktop app can look a request up in a table
 * instead of asking a growing list of `pathname === "…"` questions (ADR 0107).
 *
 * **A literal beats a parameter.** `/api/containers/roots` and `/api/containers/:id` both match the
 * path `/api/containers/roots`, and only one of them is right; Fastify's own router resolves that the
 * same way. So candidates are ranked by how much of the pattern is literal, and the most specific
 * wins — which is a property worth stating out loud, because the alternative silently files the
 * roots listing under "some container whose id is the word roots".
 */
export function match(method: string, pathname: string): RouteName | undefined {
    const asked = pathname.split("/");
    let best: { name: RouteName; literals: number } | undefined;
    for (const candidate of byMethod(method)) {
        const { name, pattern, wildcard } = candidate;
        if (wildcard ? asked.length < pattern.length : asked.length !== pattern.length) {
            continue;
        }
        let literals = 0;
        let fits = true;
        for (let at = 0; at < pattern.length && fits; at += 1) {
            const segment = pattern[at]!;
            if (segment === "*") {
                break; // Everything left belongs to the wildcard.
            }
            if (segment.startsWith(":")) {
                fits = asked[at] !== undefined && asked[at] !== "";
                continue;
            }
            fits = segment === asked[at];
            literals += 1;
        }
        if (fits && (!best || literals > best.literals)) {
            best = { name, literals };
        }
    }
    return best?.name;
}

/**
 * The path parameters of a request that {@link match} filed under `name` — the inverse of what
 * {@link url} puts in. `{ id }` for `/api/containers/:id/children`, and `{}` for a fixed path.
 *
 * Used where a request arrives as a URL and has to be sent as a socket operation (the desktop app's
 * origin, ADR 0138), so the parameters are read off the same pattern that routed it.
 */
export function paramsOf(name: RouteName, pathname: string): Record<string, string> {
    const pattern = routes[name].pattern.split("/");
    const asked = pathname.split("/");
    const params: Record<string, string> = {};
    for (let at = 0; at < pattern.length; at += 1) {
        const segment = pattern[at]!;
        if (segment.startsWith(":") && asked[at] !== undefined) {
            params[segment.slice(1)] = decodeURIComponent(asked[at]!);
        }
    }
    return params;
}

/**
 * A query as the strings a URL would carry, with the keys {@link url} would leave out left out.
 *
 * What a socket operation sends as `query` (ADR 0138): the route's schema reads strings from a URL and
 * coerces them, so sending the same strings is what keeps the two transports validating alike.
 */
export function queryStrings(query: Query | undefined): Record<string, string> | undefined {
    if (!query) {
        return undefined;
    }
    const strings: Record<string, string> = {};
    for (const key of Object.keys(query).sort()) {
        const value = query[key];
        if (value !== undefined) {
            strings[key] = String(value);
        }
    }
    return Object.keys(strings).length > 0 ? strings : undefined;
}

/**
 * Sent by a client that decodes what it is sent before anything else reads it — the desktop and
 * Android core from 1.0.22 on — to be answered compressed and with entity tags.
 *
 * A browser does not need it; the server recognises one by its user agent. The core does, because its
 * window's user agent is Electron's or the WebView's, and the proxies of 1.0.21 and 1.0.1 forwarded a
 * compressed answer's `Content-Encoding` with a body `fetch` had already decoded
 * (`packages/server/src/http/transport.ts`).
 */
export const acceptsEncodingHeader = "x-note-accept-encoding";
