import type {
    AccountStorage,
    AdminUser,
    AdminUserUpdate,
    AgentModelsResponse,
    ApiError,
    ApiToken,
    ApiTokenList,
    ApprovalRequest,
    AuthResult,
    Chat,
    ChatSummary,
    ChatTranscript,
    ChildrenSort,
    Container,
    ContainerAction,
    ContainerMirrorRequest,
    ContainerMirrorResponse,
    ContainerPage,
    ContainerSearchQuery,
    ContainerSearchResponse,
    ContainerSharing,
    PurgeResult,
    CreatedToken,
    CreateTokenRequest,
    CopyContainerRequest,
    CreateChatRequest,
    CreateContainerRequest,
    CreateExportRequest,
    DesktopReleaseList,
    EmbedCheck,
    TrashPage,
    ErrorCode,
    ExportJob,
    ForkChatRequest,
    InstallPluginRequest,
    InstanceSettings,
    InstanceSettingsUpdate,
    Invite,
    InviteCreateRequest,
    MoveContainerRequest,
    NotificationListResponse,
    NotificationMute,
    NotificationSource,
    Passkey,
    PasskeyChallenge,
    PasskeySupport,
    PermissionLevel,
    Plugin,
    PluginRuntime,
    ReadContainersResponse,
    ReadContentResponse,
    ReadContentsResponse,
    SearchQuery,
    SearchResponse,
    ShareOverview,
    SessionSummary,
    SetActiveNodeRequest,
    SocketOp,
    SortDirection,
    TotpEnrolment,
    UpdateChatRequest,
    UpdateContainerRequest,
    UpdatePluginRequest,
    User,
    UserProfileUpdate,
    UserSettingsUpdate,
    UserSummary,
    ViewGroup,
    ViewGroupCreateRequest,
    ViewGroupUpdateRequest
} from "@note/protocol";
import {
    CONTENTS_LIMIT,
    DEFAULT_EXPORT_MIME_TYPE,
    isSocketRead,
    queryStrings,
    routes,
    url,
    type Query
} from "@note/protocol";
import { logger } from "@/lib/logger";
import { ref, type Ref } from "vue";

/**
 * The HTTP half of the client. The access token lives here, in memory only — never in localStorage,
 * where any script on the page (including, later, a misbehaving plugin) could read it. Durable login
 * is the httpOnly refresh cookie, which JavaScript cannot see at all.
 */

export class ApiRequestError extends Error {
    constructor(
        readonly code: ErrorCode | "network" | "totp_required" | "offline",
        message: string,
        readonly status: number,
        readonly details?: Record<string, string>,
        /**
         * Whether waiting could change this answer — set only by the desktop app, on `offline`.
         *
         * `true` means the copy is *meant* to hold this and does not yet, so finishing the copy or
         * reaching the server would make it work. `false` means it needs the server and no amount of
         * waiting offline will do. `undefined` means nobody said, which is every failure that did not
         * come from the local origin (see `store/offline.ts`, and `describeFailure` for the words).
         */
        readonly copyable?: boolean
    ) {
        super(message);
        this.name = "ApiRequestError";
    }
}

/**
 * `CreateContainerRequest` is the *parsed* shape, so zod's defaults make `title`, `icon` and `config`
 * required in the inferred type even though the wire contract fills them in. Callers send the input
 * shape, which is what this is.
 */
export type CreateContainerInput = Pick<CreateContainerRequest, "type" | "parentId"> &
    Partial<Omit<CreateContainerRequest, "type" | "parentId">>;

/** What {@link NoteApi.callPlugin} sends: the wire shape, before the platform's defaults are applied. */
export interface PluginRpcRequestInput {
    containerId: string;
    action: string;
    payload?: unknown;
    /**
     * A stricter check than the action's own. Omitted — the ordinary case — means the platform
     * charges what the manifest declares the action costs, and `edit` for one no manifest declares.
     */
    permission?: PermissionLevel;
}

/**
 * A container type the sidebar may create. Milestone 2 moves this to the plugin registry and to
 * `@note/protocol`; until then the server declares the shape inline on `/api/container-types`.
 */
export interface ContainerTypeDescriptor {
    type: string;
    pluginId: string;
    label: string;
    /** Lucide icon name. */
    icon: string;
    /**
     * A glyph the plugin ships instead of naming one, as path data on lucide's grid.
     *
     * Null for almost every type. Where it is present it wins over {@link icon}, which stays the
     * fallback for anything that can only carry a name — the icon picker's tiles, a user's override.
     */
    iconPaths: string[] | null;
    requiresConfiguration: boolean;
    /** JSON Schema for the questions asked before one is created (ADR 0010); null when there are none. */
    configSchema: Record<string, unknown> | null;
    /** Which of those answers are credentials: written once, never read back into a browser. */
    secrets: string[];
    /** Pure structure: a container of containers, with no view to open. See `state/container-types`. */
    structural: boolean;
    /**
     * Something other than the user decides this container exists, what it is called and where it
     * sits — a mirrored mail, a wiki page, a section of a document. See `state/container-types`.
     */
    derived: boolean;
    /**
     * A `config` key whose `true` leaves a row of this type out of the sidebar (ADR 0155). Optional
     * because a server older than the field sends nothing, which means nothing is hidden.
     */
    hiddenBy?: string | null;
    /**
     * What deleting one of these means (ADR 0123). `trash` is recoverable for the instance's
     * retention window; `immediate` is not, and the shell confirms before asking for one.
     */
    deletion: "trash" | "immediate";
    /**
     * This type is an application over everything beneath it (ADR 0028): opening anything in its
     * subtree opens **it**, and hands it what was asked for to reveal. Where two nest, the
     * outermost wins.
     */
    openCapture: boolean;
    /**
     * The title is the opening of the container's own text, not a name, and search ranks it as text.
     * Optional because a server older than the field sends nothing.
     */
    titleIsExcerpt?: boolean;
    /** Config paths a folder's filter matches besides the title. Optional for the same reason. */
    filterFields?: string[];
    /** Parent types this may live under, created or moved; `"*"` means anywhere the user may edit. */
    creatableIn: string[];
    /** Child types this one will hold; `"*"` means anything the child's own rule allows. */
    contains: string[];
    /** Whether a "New…" menu offers it. A link is placeable everywhere and offered nowhere. */
    offered: boolean;
    /** Whether a link to this type may be placed where the type itself may not go. */
    referencable: boolean;
    /** Whether a container of this type may be duplicated. */
    copyable: boolean;
    /** The owning plugin's own context-menu items for this type (ADR 0023); empty for core types. */
    actions: ContainerAction[];
}

export interface ApiClientOptions {
    baseUrl?: string;
    /** Called whenever the session ends involuntarily, so the shell can fall back to the login view. */
    onSessionLost?: () => void;
    /**
     * The socket, which carries every container operation (ADR 0138).
     *
     * Handed in rather than imported: `lib/connection` reaches for `api` to get a token, and a client
     * that imported it back would close a cycle for the sake of one call.
     *
     * **Absent means the HTTP route**, and that is a choice of transport, not a fallback: a desktop or
     * Android window sends its container operations to its own origin, which answers from the copy or
     * forwards them to the server over the app's socket; the unit tests have no socket at all. In a
     * browser it is always present, and a container operation never goes through `fetch`.
     *
     * Resolves with the operation's own status, JSON and entity tag — **a refusal resolves**. It
     * rejects with a `SocketRefusal` when the server ran nothing, and with a `SocketUnavailable` when
     * there was no answer to be had.
     */
    socket?: (
        op: SocketOp,
        call: {
            params?: Record<string, string> | undefined;
            query?: Record<string, string> | undefined;
            body?: unknown;
            ifNoneMatch?: string | undefined;
            idempotencyKey?: string | undefined;
        },
        signal: AbortSignal | undefined
    ) => Promise<{ status: number; body: unknown; etag?: string | undefined }>;
}

/** What one container operation sends: what its HTTP route would read from its path, query and body. */
interface Operate {
    params?: Record<string, string>;
    query?: Query;
    body?: unknown;
    signal?: AbortSignal | undefined;
    /** See {@link RequestOptions.background}. Only the HTTP path to an app's copy reads it. */
    background?: boolean;
}

/**
 * How many read answers a tab keeps to ask "has this changed?" with (ADR 0216).
 *
 * The browser's HTTP cache did this for every `GET` and does nothing for a socket, so the shell keeps
 * its own: a room switched back to, a level expanded again, is a `304` and no body. Bounded by count,
 * least recently used first out; the bodies are what a view already drew, held a little longer.
 */
const heldAnswers = 100;

/** A socket's answer as the `Response` the same HTTP call would have had: no body for a 204 or none sent. */
function answerResponse(answer: { status: number; body: unknown }): Response {
    return new Response(answer.status === 204 || answer.body === undefined ? null : JSON.stringify(answer.body), {
        status: answer.status,
        headers: answer.body === undefined ? {} : { "content-type": "application/json" }
    });
}

/** The HTTP status a socket refusal stands for — what the identical HTTP call would have answered. */
function statusOfRefusal(code: string): number {
    switch (code) {
        case "bad_request":
            return 400;
        case "unauthorized":
            return 401;
        case "forbidden":
            return 403;
        case "rate_limited":
            return 429;
        default:
            return 503;
    }
}

interface RequestOptions {
    method?: string;
    body?: unknown;
    /** Set for the refresh call itself, which must not recurse into refreshing. */
    skipAuth?: boolean;
    signal?: AbortSignal;
    /**
     * Lets the request outlive the page (fetch's own flag). The layout store sets it for the save it
     * flushes while the tab is closing — without it the browser cancels the request as it unloads, and
     * the last thing the user did before leaving is the one thing that does not survive the reload.
     */
    keepalive?: boolean;
    /** Asks the desktop app for the session it remembers, ahead of the server (ADR 0002). */
    copyFirst?: boolean;
    /**
     * Housekeeping nobody is looking at (2026-11-21): the desktop or Android app's copy queues its
     * statements behind the reads somebody is waiting on (`x-note-priority`, `request-cost.ts`).
     */
    background?: boolean;
}

/** How long a read waits for its answer to start before it is asked again. See `ApiClient.send`. */
const readFirstByteMs = 30_000;

/**
 * How long a request holding an expired token waits for the refresh before going anyway. See
 * `ApiClient.refreshIfDue`. A POST has no first-byte deadline, and a silent network must not hold
 * every read behind one.
 */
const refreshAheadMs = 5_000;

/**
 * Either signal, as one. `AbortSignal.any` where the engine has it (Chrome 116, Safari 17.4), and by
 * hand where it does not — an Android WebView that has not been updated is exactly the device on a
 * slow connection this deadline is for.
 */
function eitherSignal(first: AbortSignal, second: AbortSignal): AbortSignal {
    if (typeof AbortSignal.any === "function") {
        return AbortSignal.any([first, second]);
    }
    const both = new AbortController();
    for (const signal of [first, second]) {
        if (signal.aborted) {
            both.abort(signal.reason);
            break;
        }
        signal.addEventListener("abort", () => both.abort(signal.reason), { once: true });
    }
    return both.signal;
}

/**
 * Whether the last answer came from this machine rather than from the server (ADR 0041).
 *
 * The desktop app marks anything it answered out of its local copy, and the shell has one place to
 * notice: here, where every answer passes. It is a ref rather than a return value because it is not
 * about one request — it is the state the whole window is in, and the things that show it (the search
 * results, a badge) are nowhere near the call that discovered it.
 *
 * Always false in a browser, where nothing sets the header.
 */
export const answeringOffline: Ref<boolean> = ref(false);

export class ApiClient {
    private accessToken: string | undefined;
    /** When to refresh: a little before {@link ApiClient.validUntil}. */
    private expiresAt = 0;
    /** When the token itself stops being accepted, by the server and by the desktop app's copy. */
    private validUntil = 0;
    /** Told when {@link ApiClient.setSession} adopts a different token. See `onTokenChanged`. */
    private readonly tokenListeners = new Set<(token: string) => void>();
    /** Whether the session in hand came from an offline answer. See {@link ApiClient.sessionIsOffline}. */
    private offlineSession = false;
    /** In-flight refresh, shared by every caller that needs one — never two refreshes at once. */
    private refreshInFlight: Promise<AuthResult | undefined> | undefined;
    /** Read answers by operation and arguments, with their entity tags. See {@link heldAnswers}. */
    private readonly answers = new Map<string, { etag: string; body: unknown }>();

    constructor(private readonly options: ApiClientOptions = {}) {}

    /**
     * Reads the one header the desktop app adds. A `204` and an error both carry it, so this is done
     * on the response rather than on the parsed body.
     */
    private noteOfflineness(response: Response): void {
        answeringOffline.value = response.headers.get("x-note-offline") === "1";
    }

    private get baseUrl(): string {
        return this.options.baseUrl ?? "";
    }

    get token(): string | undefined {
        return this.accessToken;
    }

    /**
     * Told when this client starts holding a **different** access token.
     *
     * The socket needs it, and cannot ask. In a browser that is invisible — a refresh happens on the
     * same origin as the socket and the server prompts with `reauthRequired` when it wants a fresh
     * one. In the desktop app the socket ends in the main process, which has no credential of its own
     * and takes whatever a window last said hello with: so a token this client refreshes in the
     * ordinary course of an HTTP request is one the app is still not holding, and the only thing that
     * ever told it was a prompt from a server it is trying to reach. See `connection.ts`.
     */
    onTokenChanged(listener: (token: string) => void): () => void {
        this.tokenListeners.add(listener);
        return () => this.tokenListeners.delete(listener);
    }

    /**
     * Whether the session in hand was minted by the desktop app rather than issued by a server.
     *
     * An app with no server continues the session itself (`answerRefreshOffline`), which is what lets
     * a window open and read the copy — but the token is a placeholder no server has ever seen, and
     * the app will not dial with it. Nothing replaces it on its own: an access token is swapped when a
     * request is refused, and offline nothing refuses. So this is the flag that says the credential is
     * a stand-in, and `state/probe.ts` is what acts on it the moment there is a server to ask.
     *
     * Read from the answer that carried the session, which is `x-note-offline` on the response the
     * app wrote — the same header everything else here reads offlineness from.
     */
    get sessionIsOffline(): boolean {
        return this.offlineSession;
    }

    setSession(result: AuthResult): void {
        const changed = result.accessToken !== this.accessToken;
        this.accessToken = result.accessToken;
        this.offlineSession = answeringOffline.value;
        // Refresh a little early, so a request never races the expiry it was checked against.
        this.expiresAt = Date.now() + result.expiresIn * 1000 * 0.8;
        this.validUntil = Date.now() + result.expiresIn * 1000;
        if (!changed) {
            return;
        }
        for (const listener of this.tokenListeners) {
            try {
                listener(result.accessToken);
            } catch (error) {
                logger.warn("a token listener threw", error);
            }
        }
    }

    clearSession(): void {
        this.accessToken = undefined;
        this.expiresAt = 0;
        this.validUntil = 0;
        // What one account was answered is not the next one's to be shown.
        this.answers.clear();
    }

    /**
     * **Refreshes ahead of a refusal**, rather than after one (2026-10-19).
     *
     * An access token lives fifteen minutes, so a phone that slept longer than that woke holding a
     * dead one, and the first request of every notification it opened was refused, refreshed and
     * sent again — 0.2–1.5 s of a tap, in exported opens. The desktop app's copy is no way round it:
     * it answers only a token that has not expired (`carriesThisSession`), so the reads it could have
     * answered went to the server too, and were refused there.
     *
     * Close to expiry the refresh starts and the request goes on with the token it has, which is still
     * good. Past expiry the request waits for it — but only for {@link refreshAheadMs}: a network that
     * says nothing would otherwise hold every read behind a POST that has no deadline. Either way a
     * request refused meanwhile joins the same refresh (`refreshInFlight`) instead of starting one.
     *
     * Not for a session the desktop app invented offline: its token is not refused by the app, and
     * replacing it is `state/probe.ts`'s business.
     */
    async refreshIfDue(): Promise<void> {
        if (!this.accessToken || this.offlineSession || Date.now() < this.expiresAt) {
            return;
        }
        const refreshing = this.refresh().catch(() => undefined);
        if (Date.now() < this.validUntil) {
            return;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
            refreshing,
            new Promise<void>((resolve) => {
                timer = setTimeout(resolve, refreshAheadMs);
            })
        ]);
        clearTimeout(timer);
    }

    /**
     * Returns a token that is valid now, refreshing first if the current one is close to expiry.
     * Used by the WebSocket, which cannot retry a 401 the way an HTTP call can.
     */
    async validToken(): Promise<string | undefined> {
        if (this.accessToken && Date.now() < this.expiresAt) {
            return this.accessToken;
        }
        const refreshed = await this.refresh();
        return refreshed?.accessToken;
    }

    async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
        if (options.background === true && !this.options.socket) {
            return this.housekeeping.run(() => this.requestNow<T>(path, options));
        }
        return this.requestNow<T>(path, options);
    }

    /**
     * **At most three housekeeping requests at once, in the desktop and Android apps** (2026-11-21).
     *
     * There the window talks HTTP/1.1 to the app's own origin on loopback, and the WebView keeps six
     * connections to it. The phone's fourth export had six requests the app forwarded to a server
     * that was slow to answer after waking — file details, the notification list, marking it read —
     * hold all six for eight seconds, while reads the copy answers in a millisecond waited up to 13.8 s
     * to be *sent*. Requests nobody's open waits on go through this gate, so at least three
     * connections are always free for the ones it does. A browser talks to the server over the
     * socket and HTTP/2, and is not gated.
     */
    private readonly housekeeping = new Gate(3);

    private async requestNow<T>(path: string, options: RequestOptions = {}): Promise<T> {
        if (!options.skipAuth) {
            await this.refreshIfDue();
        }
        let response = await this.send(path, options);
        // An early answer out of the copy says nothing about whether the server is there.
        const ahead = response.headers.get("x-note-from-copy") === "1";
        if (!ahead) {
            this.noteOfflineness(response);
        }

        if (response.status === 401 && !options.skipAuth) {
            const refreshed = await this.refresh();
            if (refreshed) {
                response = await this.send(path, options);
                this.noteOfflineness(response);
            }
        }

        return this.readAnswer<T>(response, options);
    }

    /**
     * What an answer means, whichever transport brought it.
     *
     * Split out when writes moved onto the socket (ADR 0138): a status and a body have nothing to do
     * with how they arrived, and a client that read them two ways would be two clients. The 401
     * refresh stays above this, in {@link request}, because retrying is a transport's business.
     */
    private async readAnswer<T>(response: Response, options: RequestOptions = {}): Promise<T> {
        if (response.status === 204) {
            return undefined as T;
        }

        const payload = await this.parse(response);

        if (!response.ok) {
            // The TOTP step is not an error, but it arrives with a 401 because the request genuinely
            // was not authenticated. The caller distinguishes it by code.
            if (
                response.status === 401 &&
                typeof payload === "object" &&
                payload !== null &&
                "totpRequired" in payload
            ) {
                throw new ApiRequestError("totp_required", "Authentication code required", 401);
            }
            const error = payload as ApiError | null;
            if (response.status === 401 && !options.skipAuth) {
                this.clearSession();
                this.options.onSessionLost?.();
            }
            /*
             * `copyable` is the desktop app's, and it is read from the top level of the body rather
             * than from `error.details`, which the platform has spoken for (a `Record<string,string>`
             * of validation paths). Absent from every answer a real server writes, which is correct:
             * only the local origin is in a position to say whether waiting would help.
             */
            const local = payload as { copyable?: unknown } | null;
            throw new ApiRequestError(
                error?.error?.code ?? "internal",
                error?.error?.message ?? `Request failed with ${response.status}`,
                response.status,
                error?.error?.details,
                typeof local?.copyable === "boolean" ? local.copyable : undefined
            );
        }

        return payload as T;
    }

    // --- auth endpoints ---------------------------------------------------------------------------

    async login(email: string, password: string, totpCode?: string): Promise<AuthResult> {
        const result = await this.request<AuthResult>("/api/auth/login", {
            method: "POST",
            body: { email, password, ...(totpCode ? { totpCode } : {}) },
            skipAuth: true
        });
        this.setSession(result);
        return result;
    }

    async logout(): Promise<void> {
        try {
            await this.request<void>("/api/auth/logout", { method: "POST", skipAuth: true });
        } finally {
            this.clearSession();
        }
    }

    /** Renames this user, and answers with the whole user. */
    async updateProfile(patch: UserProfileUpdate): Promise<User> {
        return this.request<User>("/api/auth/me", { method: "PATCH", body: patch });
    }

    /** Merges a patch into this user's platform preferences and answers with the whole user. */
    async updateUserSettings(patch: UserSettingsUpdate): Promise<User> {
        return this.request<User>("/api/auth/me/settings", { method: "PATCH", body: patch });
    }

    async redeemInvite(token: string, displayName: string, password: string): Promise<AuthResult> {
        const result = await this.request<AuthResult>("/api/auth/invites/redeem", {
            method: "POST",
            body: { token, displayName, password },
            skipAuth: true
        });
        this.setSession(result);
        return result;
    }

    async createInvite(request: InviteCreateRequest): Promise<Invite> {
        return this.request<Invite>("/api/auth/invites", { method: "POST", body: request });
    }

    async listInvites(): Promise<Invite[]> {
        return this.request<Invite[]>("/api/auth/invites");
    }

    /** Withdraws an invitation that has not been redeemed. */
    async revokeInvite(inviteId: string): Promise<void> {
        await this.request<void>(`/api/auth/invites/${encodeURIComponent(inviteId)}`, { method: "DELETE" });
    }

    // --- your own credentials (M13) -----------------------------------------------------------------

    /** Changes the password, which signs every other device out. See `AuthService.changePassword`. */
    async changePassword(currentPassword: string, newPassword: string): Promise<void> {
        await this.request<void>("/api/auth/me/password", {
            method: "POST",
            body: { currentPassword, newPassword }
        });
    }

    /** Generates an unconfirmed TOTP secret. The factor is off until `confirmTotp` succeeds. */
    async beginTotp(password: string): Promise<TotpEnrolment> {
        return this.request<TotpEnrolment>("/api/auth/me/totp", { method: "POST", body: { password } });
    }

    async confirmTotp(code: string): Promise<User> {
        return this.request<User>("/api/auth/me/totp/confirm", { method: "POST", body: { code } });
    }

    async disableTotp(password: string): Promise<User> {
        return this.request<User>("/api/auth/me/totp", { method: "DELETE", body: { password } });
    }

    /** Every device with a live session; the one this tab is on says so. */
    async listSessions(): Promise<SessionSummary[]> {
        return this.request<SessionSummary[]>("/api/auth/sessions");
    }

    async revokeSession(familyId: string): Promise<void> {
        await this.request<void>(`/api/auth/sessions/${encodeURIComponent(familyId)}`, { method: "DELETE" });
    }

    async revokeOtherSessions(): Promise<number> {
        const result = await this.request<{ revoked: number }>("/api/auth/sessions/revoke-others", { method: "POST" });
        return result.revoked;
    }

    // --- passkeys (ADR 0068) -------------------------------------------------------------------------

    /** Whether this deployment's origin can carry passkeys at all. Public: the login page asks it. */
    async passkeySupport(): Promise<PasskeySupport> {
        return this.request<PasskeySupport>("/api/auth/passkeys/support", { skipAuth: true });
    }

    async listPasskeys(): Promise<Passkey[]> {
        return this.request<Passkey[]>("/api/auth/passkeys");
    }

    async passkeyRegistrationChallenge(password: string): Promise<PasskeyChallenge> {
        return this.request<PasskeyChallenge>("/api/auth/passkeys/challenge", { method: "POST", body: { password } });
    }

    async registerPasskey(challengeId: string, response: unknown, label?: string): Promise<Passkey> {
        return this.request<Passkey>("/api/auth/passkeys", {
            method: "POST",
            body: { challengeId, response, ...(label ? { label } : {}) }
        });
    }

    async renamePasskey(passkeyId: string, label: string): Promise<Passkey> {
        return this.request<Passkey>(`/api/auth/passkeys/${encodeURIComponent(passkeyId)}`, {
            method: "PATCH",
            body: { label }
        });
    }

    async removePasskey(passkeyId: string): Promise<void> {
        await this.request<void>(`/api/auth/passkeys/${encodeURIComponent(passkeyId)}`, { method: "DELETE" });
    }

    async passkeyLoginChallenge(): Promise<PasskeyChallenge> {
        return this.request<PasskeyChallenge>("/api/auth/passkeys/login/challenge", {
            method: "POST",
            skipAuth: true
        });
    }

    /** Signs in with an assertion. Same session shape as `login`, so the caller cannot tell them apart. */
    async loginWithPasskey(challengeId: string, response: unknown): Promise<AuthResult> {
        const result = await this.request<AuthResult>("/api/auth/passkeys/login", {
            method: "POST",
            body: { challengeId, response },
            skipAuth: true
        });
        this.setSession(result);
        return result;
    }

    // --- administering accounts (D15) ---------------------------------------------------------------

    async listAccounts(): Promise<AdminUser[]> {
        return this.request<AdminUser[]>("/api/auth/accounts");
    }

    async updateAccount(userId: string, patch: AdminUserUpdate): Promise<AdminUser> {
        return this.request<AdminUser>(`/api/auth/accounts/${encodeURIComponent(userId)}`, {
            method: "PATCH",
            body: patch
        });
    }

    // --- the instance's own settings (ADR 0062) -----------------------------------------------------

    /** Readable by anyone signed in: the shell has to know what this deployment permits. */
    async getInstanceSettings(): Promise<InstanceSettings> {
        return this.request<InstanceSettings>("/api/instance/settings");
    }

    /** Writable by an administrator only — 403 otherwise, which the settings dialog never provokes. */
    async updateInstanceSettings(patch: InstanceSettingsUpdate): Promise<InstanceSettings> {
        return this.request<InstanceSettings>("/api/instance/settings", { method: "PATCH", body: patch });
    }

    /** The caller's own personal access tokens (ADR 0100). Never anybody else's; there is no route. */
    async listTokens(): Promise<ApiToken[]> {
        return (await this.request<ApiTokenList>("/api/tokens")).tokens;
    }

    /**
     * Mints one. The `secret` in the answer is the only copy that will ever exist — it is not stored
     * anywhere it could be read back, so a caller that discards it has thrown the credential away.
     */
    async createToken(body: CreateTokenRequest): Promise<CreatedToken> {
        return this.request<CreatedToken>("/api/tokens", { method: "POST", body });
    }

    async revokeToken(id: string): Promise<void> {
        await this.request<void>(`/api/tokens/${id}`, { method: "DELETE" });
    }

    /** The newest desktop installer per platform (ADR 0101). Readable by anyone signed in. */
    async listDesktopReleases(): Promise<DesktopReleaseList> {
        return this.request<DesktopReleaseList>("/api/desktop/releases");
    }

    /**
     * Where the browser should point at to download one.
     *
     * A plain URL rather than a fetch: the download is a navigation, so the browser streams it to
     * disk with a progress bar of its own instead of this process holding 200 MB in a Blob. It is
     * same-origin, so the media cookie authenticates it exactly as it does an `<img>` (ADR 0005).
     */
    desktopDownloadUrl(platform: string, fileName: string): string {
        return `/api/desktop/updates/${platform}/${encodeURIComponent(fileName)}`;
    }

    /**
     * Exchanges the refresh cookie for a new session. Returns undefined when there is no usable
     * session, which is the normal case on a cold load for a signed-out visitor — not an error.
     *
     * **Throws when nobody answered.** A network error or a 5xx says nothing about the cookie, and
     * this used to clear the session for those too: a page loaded during a blip showed the sign-in
     * screen to somebody whose session was fine, and a socket reconnecting on a dead network went to
     * `closed`, which the rest of the shell reads as signed out.
     */
    /**
     * `copyFirst` asks the desktop app to answer with the session it remembers rather than going to
     * the server for one (ADR 0002). A browser ignores it and a server never sees it.
     */
    async refresh(read: { copyFirst?: boolean } = {}): Promise<AuthResult | undefined> {
        this.refreshInFlight ??= this.doRefresh(read).finally(() => {
            this.refreshInFlight = undefined;
        });
        return this.refreshInFlight;
    }

    private async doRefresh(read: { copyFirst?: boolean } = {}): Promise<AuthResult | undefined> {
        try {
            const result = await this.request<AuthResult>("/api/auth/refresh", {
                method: "POST",
                skipAuth: true,
                ...(read.copyFirst === true && { copyFirst: true })
            });
            this.setSession(result);
            return result;
        } catch (error) {
            if (error instanceof ApiRequestError && error.status >= 400 && error.status < 500) {
                // The server looked at the cookie and refused it: the session really is gone.
                this.clearSession();
                return undefined;
            }
            throw error;
        }
    }

    // --- container endpoints ----------------------------------------------------------------------

    /** The user's private root plus every shared root they hold a grant on (Note.md §3.1). */
    async listRoots(): Promise<Container[]> {
        return this.operate<Container[]>("containerRoots");
    }

    async getContainer(id: string): Promise<Container> {
        return this.operate<Container>("container", { params: { id } });
    }

    /**
     * One level of children, keyset-paged. `after` is the id of the last item of the previous page.
     * The sidebar shows the live tree, so `includeDeleted` is simply left off.
     */
    async listChildren(
        id: string,
        options: {
            after?: string | undefined;
            limit?: number | undefined;
            query?: string | undefined;
            sort?: ChildrenSort | undefined;
            dir?: SortDirection | undefined;
            type?: string | undefined;
        } = {}
    ): Promise<ContainerPage> {
        return this.operate<ContainerPage>("containerChildren", {
            params: { id },
            query: {
                after: options.after,
                limit: options.limit,
                query: options.query,
                // Left off for the default order rather than sent as `tree`/`asc`: the desktop's
                // fallback for a level its model has not seen to the end is the response cache, keyed
                // by the URL the walk stored it under, and two extra parameters would miss every one.
                sort: options.sort === "tree" ? undefined : options.sort,
                dir: options.dir === "asc" ? undefined : options.dir,
                type: options.type
            }
        });
    }

    /**
     * A page of containers by id, for a caller holding a list of them (ADR 0059). An id the server left
     * out — one this user may not read — is simply missing from the map, rather than a 404.
     */
    async getContainers(
        ids: readonly string[],
        /**
         * For housekeeping: `background`, and a smaller `chunk`, so that the app's copy — which runs
         * one statement at a time — is never held long by any one of them (2026-11-21).
         */
        options: { background?: boolean; chunk?: number } = {}
    ): Promise<Map<string, Container>> {
        const found = new Map<string, Container>();
        const chunk = Math.min(options.chunk ?? CONTENTS_LIMIT, CONTENTS_LIMIT);
        for (let index = 0; index < ids.length; index += chunk) {
            const ask = { ids: ids.slice(index, index + chunk).join(",") };
            const answer = await this.operate<ReadContainersResponse>("containerBatch", {
                query: ask,
                ...(options.background === true && { background: true })
            });
            for (const item of answer.items) {
                found.set(item.id, item);
            }
        }
        return found;
    }

    /**
     * A container's markdown source, without opening its CRDT document.
     *
     * For readers of text nobody is editing — a mirrored chat transcript is the case this was added
     * for. A live document per message would be fifty sockets for a room, all of them waiting for an
     * edit that can only arrive from the mirror.
     */
    async getContent(id: string): Promise<string> {
        return (await this.readContent(id)).text;
    }

    async readContent(id: string): Promise<{ text: string }> {
        const answer = await this.operate<ReadContentResponse>("containerContent", { params: { id } });
        return { text: answer.text };
    }

    /**
     * The bodies of many containers in one request, by id.
     *
     * What a transcript needs: a page of a chat room is forty messages, and forty of the call above is
     * forty round trips to put one screen up. Asked in chunks of {@link CONTENTS_LIMIT}, and an id the
     * server left out — one this user may not read — is simply missing from the map.
     */
    async getContents(ids: readonly string[]): Promise<Map<string, string>> {
        return (await this.readContents(ids)).texts;
    }

    async readContents(ids: readonly string[]): Promise<{ texts: Map<string, string> }> {
        const texts = new Map<string, string>();
        for (let index = 0; index < ids.length; index += CONTENTS_LIMIT) {
            const ask = { ids: ids.slice(index, index + CONTENTS_LIMIT).join(",") };
            const answer = await this.operate<ReadContentsResponse>("containerContents", { query: ask });
            for (const item of answer.items) {
                texts.set(item.id, item.text);
            }
        }
        return { texts };
    }

    async createContainer(request: CreateContainerInput): Promise<Container> {
        return this.operate<Container>("containerCreate", { body: request });
    }

    async updateContainer(id: string, patch: UpdateContainerRequest): Promise<Container> {
        return this.operate<Container>("containerUpdate", { params: { id }, body: patch });
    }

    /**
     * Whether `id` may embed `target` without closing a loop of embeds. Asked before an embed is
     * written; a refusal means the caller should leave a **link** instead, which mounts nothing and is
     * therefore always allowed.
     */
    async canEmbed(id: string, target: string): Promise<boolean> {
        const answer = await this.operate<EmbedCheck>("containerCanEmbed", { params: { id }, query: { target } });
        return answer.allowed;
    }

    /**
     * Asks for a container to be rendered to a file (D13).
     *
     * 202 and a job, not a file: the rendering happens in another process with a headless browser in
     * it, and the caller polls {@link getExport} until the job is `done` or `failed`.
     */
    async createExport(id: string, mimeType: string = DEFAULT_EXPORT_MIME_TYPE): Promise<ExportJob> {
        return this.operate<ExportJob>("containerExportCreate", {
            params: { id },
            body: { mimeType } satisfies CreateExportRequest
        });
    }

    async getExport(jobId: string): Promise<ExportJob> {
        return this.request<ExportJob>(`/api/exports/${encodeURIComponent(jobId)}`);
    }

    /**
     * Which credentials a configured container has stored — the names, never the values (ADR 0010).
     * There is no route that would give a browser more than this, by design.
     */
    async containerSecretNames(id: string): Promise<string[]> {
        const status = await this.operate<{ names: string[] }>("containerSecretsStatus", { params: { id } });
        return status.names;
    }

    /**
     * Asks a plugin's own service to do something (ADR 0010). The platform checks the caller's
     * permission on the container and forwards; the browser never reaches the service's origin, which
     * is what keeps `connect-src 'self'` true.
     */
    async callPlugin(pluginId: string, request: PluginRpcRequestInput): Promise<unknown> {
        const response = await this.operate<{ result?: unknown }>("pluginRpcCreate", {
            params: { id: pluginId },
            body: request
        });
        return response.result;
    }

    async copyContainer(id: string, request: CopyContainerRequest): Promise<Container> {
        return this.operate<Container>("containerCopyCreate", { params: { id }, body: request });
    }

    async moveContainer(id: string, request: MoveContainerRequest): Promise<Container> {
        return this.operate<Container>("containerMoveCreate", { params: { id }, body: request });
    }

    /** Soft delete: the container and its subtree go to the trash. */
    async deleteContainer(id: string): Promise<void> {
        await this.operate<void>("containerDelete", { params: { id } });
    }

    /** The files a container holds (ADR 0005). Their bytes are HTTP's — an `<img>` reads them by URL. */
    async listContainerBlobs<T>(id: string): Promise<T> {
        return this.operate<T>("containerBlobs", { params: { id } });
    }

    async restoreContainer(id: string): Promise<Container> {
        return this.operate<Container>("containerRestoreCreate", { params: { id } });
    }

    // --- the trash (ADR 0123) -----------------------------------------------------------------

    /**
     * What this account deleted, one entry per delete rather than one per row.
     *
     * Never served from the offline copy, and that is a decision rather than an omission: this is what
     * somebody opens when they have just lost something, and a held copy would offer to restore what
     * has already been purged while quietly omitting whatever was deleted since it was taken.
     */
    async trash(options: { after?: string; limit?: number } = {}): Promise<TrashPage> {
        return this.operate<TrashPage>("containerTrash", {
            query: { after: options.after || undefined, limit: options.limit }
        });
    }

    // --- storage (ADR 0163) -------------------------------------------------------------------

    /** What this account stores on the server, by container type. Measured now, never from a copy. */
    async storage(): Promise<AccountStorage> {
        return this.request<AccountStorage>(url("storage"));
    }

    /** Deletes one trash entry for good. There is no undo, and the caller has confirmed. */
    async purgeContainer(id: string): Promise<PurgeResult> {
        return this.operate<PurgeResult>("containerPurgeCreate", { params: { id } });
    }

    /** The same for everything in it. */
    async emptyTrash(): Promise<PurgeResult> {
        return this.operate<PurgeResult>("containerTrashEmpty");
    }

    // --- sharing (ADR 0112) -------------------------------------------------------------------

    /**
     * What this account has shared and what has been shared with it.
     *
     * One call for the whole feature: the Shared section of the sidebar is `withMe`, the marks on the
     * rows of the tree are `byMe`, and `users` is what lets the section group by the person who
     * shared rather than by a uuid.
     */
    async listShares(): Promise<ShareOverview> {
        return this.operate<ShareOverview>("containerShares");
    }

    /** Who reaches one container, and whether this account may change that. */
    async containerSharing(id: string): Promise<ContainerSharing> {
        return this.operate<ContainerSharing>("containerSharing", { params: { id } });
    }

    /** Replaces who a container is shared with. The owner only — the platform enforces it. */
    async setContainerGrants(
        id: string,
        grants: readonly { subjectId: string; level: PermissionLevel }[]
    ): Promise<void> {
        await this.operate<void>("containerAclSet", {
            params: { id },
            body: { grants: grants.map((grant) => ({ subjectType: "user", ...grant })) }
        });
    }

    /**
     * Gives up a share. Answers whether an ancestor still shares the container, so the caller can say
     * "it is still here, through the folder above" rather than reporting a button that did nothing.
     */
    async leaveShare(id: string): Promise<{ stillShared: boolean }> {
        return this.operate<{ stillShared: boolean }>("containerAclLeave", { params: { id } });
    }

    /** People to name in a share: a search, a list of ids to resolve, or both at once. */
    async listUsers(options: { q?: string; ids?: readonly string[] } = {}): Promise<UserSummary[]> {
        const answer = await this.request<{ items: UserSummary[] }>(
            url("users", {
                q: options.q || undefined,
                ids: options.ids && options.ids.length > 0 ? [...options.ids].join(",") : undefined
            })
        );
        return answer.items;
    }

    /** What the sidebar's "New…" menu may offer; without a parent type, every known type. */
    async listContainerTypes(parentType?: string): Promise<ContainerTypeDescriptor[]> {
        const suffix = parentType ? `?parentType=${encodeURIComponent(parentType)}` : "";
        return this.request<ContainerTypeDescriptor[]>(`/api/container-types${suffix}`);
    }

    // --- search -----------------------------------------------------------------------------------

    /**
     * The one index over every container type (Note.md §3.6). `q` is passed through untouched because
     * the query language is `websearch_to_tsquery`'s — quoted phrases, `or`, a leading `-` to exclude —
     * and sanitising it here would only take away syntax the user is entitled to.
     *
     * `signal` matters more than for any other call on this client: the palette asks again on every
     * keystroke, and an answer to a question the user has already retyped is worse than none.
     */
    async search(query: SearchQuery, signal?: AbortSignal): Promise<SearchResponse> {
        const params = new URLSearchParams();
        // Sent even when empty: a filtered search with no words is a question the API answers, and
        // leaving the parameter out would be a different one.
        params.set("q", query.q ?? "");
        // Repeated rather than comma-joined: the server's schema takes `?type=a&type=b`, and a type
        // name is a plugin's to choose, so a separator character is not ours to reserve.
        const types = query.type === undefined ? [] : Array.isArray(query.type) ? query.type : [query.type];
        for (const type of types) {
            params.append("type", type);
        }
        if (query.container) {
            params.set("container", query.container);
        }
        if (query.from) {
            params.set("from", query.from);
        }
        if (query.to) {
            params.set("to", query.to);
        }
        // The other pair of bounds, on when a thing was **made** (ADR 0184). Listed here one by one
        // like everything above, which is the trap this file sets for itself: a field added to
        // `SearchQuery` reaches the server only if it is named here, and the search that ignores it
        // looks exactly like a search that found nothing in range.
        if (query.createdFrom) {
            params.set("createdFrom", query.createdFrom);
        }
        if (query.createdTo) {
            params.set("createdTo", query.createdTo);
        }
        if (query.limit !== undefined) {
            params.set("limit", String(query.limit));
        }
        if (query.offset) {
            params.set("offset", String(query.offset));
        }
        return this.request<SearchResponse>(`/api/search?${params.toString()}`, { signal });
    }

    /**
     * What the upstream behind a container has, past what has been mirrored (ADR 0062).
     *
     * `POST` for a read, which is worth one line: the body is a person's search terms, and a
     * querystring puts them in every access log between here and somebody else's mail server.
     *
     * `signal` is not optional in spirit. This reaches an external service on every call, so an answer
     * to a question the user has already retyped is not merely stale — it is a request that should
     * never have been made.
     */
    async searchUpstream(
        containerId: string,
        query: ContainerSearchQuery,
        signal?: AbortSignal
    ): Promise<ContainerSearchResponse> {
        return this.operate<ContainerSearchResponse>("containerSearchCreate", {
            params: { id: containerId },
            body: query,
            signal
        });
    }

    /** Makes one upstream thing a real container, and answers with what to open (ADR 0062). */
    async mirrorUpstream(containerId: string, request: ContainerMirrorRequest): Promise<ContainerMirrorResponse> {
        return this.operate<ContainerMirrorResponse>("containerMirrorCreate", {
            params: { id: containerId },
            body: request
        });
    }

    // --- view groups (§6.1, §6.3) -------------------------------------------------------------------

    /** Every view group this user has, pinned and open alike, in rail order. */
    async listViewGroups(): Promise<ViewGroup[]> {
        return this.request<ViewGroup[]>("/api/view-groups");
    }

    async createViewGroup(request: ViewGroupCreateRequest = {}): Promise<ViewGroup> {
        return this.request<ViewGroup>("/api/view-groups", { method: "POST", body: request });
    }

    /**
     * Patches name, icon, pinned/open state or the whole layout.
     *
     * The layout goes through here only when somebody asks for the workspace to be saved (ADR 0008);
     * the arrangement as it changes is kept in this browser. `keepalive` is still offered — it is what
     * lets a request outlive the page that started it — but nothing sets it any more, because the
     * write on the way out is now a synchronous one to local storage.
     */
    async updateViewGroup(id: string, patch: ViewGroupUpdateRequest, options: { keepalive?: boolean } = {}) {
        return this.request<ViewGroup>(`/api/view-groups/${encodeURIComponent(id)}`, {
            method: "PATCH",
            body: patch,
            ...(options.keepalive === true && { keepalive: true })
        });
    }

    async deleteViewGroup(id: string): Promise<void> {
        await this.request<void>(`/api/view-groups/${encodeURIComponent(id)}`, { method: "DELETE" });
    }

    /** Moves a group after another one in the rail, or to the front when `afterId` is null. */
    async reorderViewGroup(id: string, afterId: string | null): Promise<ViewGroup> {
        return this.request<ViewGroup>(`/api/view-groups/${encodeURIComponent(id)}/reorder`, {
            method: "POST",
            body: { afterId }
        });
    }

    // --- notifications (§9) -------------------------------------------------------------------------

    async listNotifications(
        options: { unreadOnly?: boolean; limit?: number; before?: string } = {}
    ): Promise<NotificationListResponse> {
        const query = new URLSearchParams();
        if (options.unreadOnly) {
            query.set("unreadOnly", "true");
        }
        if (options.limit !== undefined) {
            query.set("limit", String(options.limit));
        }
        if (options.before) {
            query.set("before", options.before);
        }
        const suffix = query.size > 0 ? `?${query.toString()}` : "";
        return this.request<NotificationListResponse>(`/api/notifications${suffix}`, { background: true });
    }

    async markNotificationsRead(request: { ids?: string[]; all?: boolean }): Promise<{ unreadCount: number }> {
        return this.request<{ unreadCount: number }>("/api/notifications/read", {
            method: "POST",
            body: request,
            background: true
        });
    }

    async deleteNotification(id: string): Promise<{ unreadCount: number }> {
        return this.request<{ unreadCount: number }>(`/api/notifications/${encodeURIComponent(id)}`, {
            method: "DELETE"
        });
    }

    /** Empties the centre. Answers the new badge, which is always 0. */
    async clearNotifications(): Promise<{ unreadCount: number }> {
        return this.request<{ unreadCount: number }>("/api/notifications", { method: "DELETE" });
    }

    /** The workflows this account can read — everything that could notify it (ADR 0053). */
    async notificationSources(): Promise<NotificationSource[]> {
        return this.request<NotificationSource[]>("/api/notifications/sources");
    }

    async listNotificationMutes(): Promise<NotificationMute[]> {
        return this.request<NotificationMute[]>("/api/notifications/mutes");
    }

    /** Replaces the whole set — the settings dialog edits a list, not individual rules. */
    async setNotificationMutes(mutes: NotificationMute[]): Promise<NotificationMute[]> {
        return this.request<NotificationMute[]>("/api/notifications/mutes", { method: "PUT", body: { mutes } });
    }

    // --- the agent (§8.1) ---------------------------------------------------------------------------

    /**
     * The durable half of a chat. The other half — a turn in flight — is on the `agent` WS channel,
     * because tokens are not a resource anybody fetches.
     */
    async chatTranscript(containerId: string): Promise<ChatTranscript> {
        return this.request<ChatTranscript>(`/api/chats/${encodeURIComponent(containerId)}`);
    }

    /** Opens a chat container. Without a parent it lands in the user's private root. */
    async createChat(request: CreateChatRequest = {}): Promise<Chat> {
        return this.request<Chat>("/api/chats", { method: "POST", body: request });
    }

    async updateChat(containerId: string, patch: UpdateChatRequest): Promise<Chat> {
        return this.request<Chat>(`/api/chats/${encodeURIComponent(containerId)}`, { method: "PATCH", body: patch });
    }

    /** The `< 1/2 >` switch: which child of a branch point the conversation continues with. */
    async setActiveChatNode(containerId: string, request: SetActiveNodeRequest): Promise<void> {
        await this.request<void>(`/api/chats/${encodeURIComponent(containerId)}/active`, {
            method: "POST",
            body: request
        });
    }

    /** "New chat from here": a new chat container carrying the conversation down to that message. */
    async forkChat(containerId: string, request: ForkChatRequest): Promise<Chat> {
        return this.request<Chat>(`/api/chats/${encodeURIComponent(containerId)}/fork`, {
            method: "POST",
            body: request
        });
    }

    /** The user's own chats, most recently used first — the panel's "recent" menu. */
    /**
     * What the assistant is waiting to be told, for this person (ADR 0035).
     *
     * By user rather than by chat, which is why it does not sit under `/api/chats/:id`: a workflow's
     * approval has no conversation to be listed under and still has to be answerable (ADR 0037).
     */
    async pendingApprovals(): Promise<ApprovalRequest[]> {
        return this.request<ApprovalRequest[]>("/api/agent/approvals", { background: true });
    }

    async listChats(): Promise<ChatSummary[]> {
        return this.request<ChatSummary[]>("/api/chats");
    }

    async agentModels(): Promise<AgentModelsResponse> {
        return this.request<AgentModelsResponse>("/api/agent/models");
    }

    // --- plugin registry --------------------------------------------------------------------------

    /**
     * The enabled plugins this user may load, with `entry` and `css` already rewritten to the
     * platform's own asset proxy. The client never composes those URLs itself — the proxy layout is
     * the server's business, and keeping it there is what makes `connect-src 'self'` true.
     */
    async listPluginRuntimes(): Promise<PluginRuntime[]> {
        return this.request<PluginRuntime[]>("/api/plugins/runtime");
    }

    /** Per-instance plugin settings. Administrator-only server-side; a plugin may still ask. */
    /** This user's own settings for a plugin. Theirs to write, so not an admin route. */
    async updatePluginUserSettings(id: string, settings: Record<string, unknown>): Promise<Record<string, unknown>> {
        const answer = await this.request<{ settings: Record<string, unknown> }>(
            `/api/plugins/${encodeURIComponent(id)}/user-settings`,
            { method: "PATCH", body: { settings } }
        );
        return answer.settings;
    }

    async updatePlugin(id: string, patch: UpdatePluginRequest): Promise<Plugin> {
        return this.request<Plugin>(`/api/plugins/${encodeURIComponent(id)}`, { method: "PATCH", body: patch });
    }

    /**
     * The full registry rows, manifests included — admin-only, because whether a plugin is installed
     * is administrative information (the asset proxy 404s the same way for disabled and unknown).
     * The settings dialog is the only caller.
     */
    async listPlugins(): Promise<Plugin[]> {
        return this.request<Plugin[]>("/api/plugins");
    }

    /** Installs by URL: the server fetches `<url>/plugin.json` and validates it. */
    async installPlugin(request: InstallPluginRequest): Promise<Plugin> {
        return this.request<Plugin>("/api/plugins", { method: "POST", body: request });
    }

    async uninstallPlugin(id: string): Promise<void> {
        await this.request<void>(`/api/plugins/${encodeURIComponent(id)}`, { method: "DELETE" });
    }

    // --- internals ---------------------------------------------------------------------------------

    private async send(path: string, options: RequestOptions): Promise<Response> {
        const headers: Record<string, string> = {};
        if (options.body !== undefined) {
            headers["content-type"] = "application/json";
        }
        if (!options.skipAuth && this.accessToken) {
            headers.authorization = `Bearer ${this.accessToken}`;
        }
        if (options.copyFirst === true) {
            headers["x-note-copy-first"] = "1";
        }
        if (options.background === true) {
            headers["x-note-priority"] = "background";
        }

        const method = options.method ?? "GET";
        const attempt = (signal: AbortSignal | undefined): Promise<Response> =>
            fetch(`${this.baseUrl}${path}`, {
                method,
                headers,
                // The refresh cookie is httpOnly and same-site; it rides along automatically.
                credentials: "include",
                ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
                ...(signal && { signal }),
                ...(options.keepalive === true && { keepalive: true })
            });

        try {
            if (method !== "GET") {
                return await attempt(options.signal);
            }
            /*
             * **A read that hears nothing is asked again, and then given up on.**
             *
             * `fetch` has no deadline of its own, and a connection that goes quiet — a phone between
             * cells, a laptop waking on a network that has not finished coming up — leaves it pending
             * for as long as TCP takes to notice, which is minutes. Every view waits on its reads, so
             * that was a room that said "Loading…" for ever. A read whose answer has not *started*
             * within {@link readFirstByteMs} is abandoned and asked once more on a fresh request, which
             * usually lands; a second silence is the network error every view already knows how to
             * show. Only the first byte is timed: a large answer arriving slowly is still arriving.
             */
            for (let round = 0; ; round++) {
                const deadline = new AbortController();
                const timer = setTimeout(() => deadline.abort(), readFirstByteMs);
                const signal = options.signal ? eitherSignal(options.signal, deadline.signal) : deadline.signal;
                try {
                    return await attempt(signal);
                } catch (error) {
                    if (!deadline.signal.aborted || options.signal?.aborted || round > 0) {
                        throw error;
                    }
                } finally {
                    clearTimeout(timer);
                }
            }
        } catch (error) {
            throw new ApiRequestError("network", "Cannot reach the server", 0, {
                cause: error instanceof Error ? error.message : String(error)
            });
        }
    }

    /**
     * A container operation (ADR 0138): over the socket in a browser, and to the window's own origin in
     * the desktop and Android app.
     *
     * **Named at each call site by the route catalogue's name**, so an operation greps to its route,
     * to its handler (`server/src/http/operations.ts`) and to its offline answer in the desktop copy
     * (`store/offline.ts`) by the same word.
     *
     * The socket's answer is turned into a `Response` so that what follows — the 204, mapping a body to
     * `ApiRequestError` — is the code every HTTP call already goes through. What the socket adds is the
     * entity tag a read is answered with, kept in {@link answers} and offered back as `ifNoneMatch`,
     * because the browser's cache does that for `fetch` and for nothing else.
     */
    private async operate<T>(op: SocketOp, call: Operate = {}): Promise<T> {
        const socket = this.options.socket;
        if (!socket) {
            return this.operateOverHttp<T>(op, call);
        }

        const read = isSocketRead(op);
        const query = queryStrings(call.query);
        const key = read ? `${op} ${JSON.stringify(call.params ?? {})} ${JSON.stringify(query ?? {})}` : undefined;
        await this.refreshIfDue();

        for (let round = 0; ; round += 1) {
            const held = key ? this.answers.get(key) : undefined;
            let answer: { status: number; body: unknown; etag?: string | undefined };
            try {
                answer = await socket(
                    op,
                    { params: call.params, query, body: call.body, ifNoneMatch: held?.etag },
                    call.signal
                );
            } catch (error) {
                if (error instanceof Error && error.name === "AbortError") {
                    throw error;
                }
                if (error instanceof Error && error.name === "SocketRefusal") {
                    const code = (error as Error & { code: string }).code;
                    // The credential the socket holds lapsed before its `reauth` arrived. Nothing ran,
                    // so a fresh token — which the connection announces as soon as it exists — and the
                    // same call once more is exactly what the HTTP path does on a 401.
                    if (code === "unauthorized" && round === 0 && (await this.refresh())) {
                        continue;
                    }
                    throw new ApiRequestError(code as ErrorCode, error.message, statusOfRefusal(code));
                }
                throw new ApiRequestError("network", "Cannot reach the server", 0, {
                    cause: error instanceof Error ? error.message : String(error)
                });
            }

            if (key && answer.status === 304 && held) {
                this.answers.delete(key);
                this.answers.set(key, held);
                // A copy, as `fetch` would have parsed afresh: a caller that changes what it was given
                // must not change what the next caller is given.
                return structuredClone(held.body) as T;
            }
            if (key && answer.status === 200 && answer.etag) {
                this.answers.delete(key);
                this.answers.set(key, { etag: answer.etag, body: structuredClone(answer.body) });
                if (this.answers.size > heldAnswers) {
                    this.answers.delete(this.answers.keys().next().value!);
                }
            }
            return this.readAnswer<T>(answerResponse(answer));
        }
    }

    /** {@link operate} with no socket: the operation's own HTTP route, to the window's origin. */
    private operateOverHttp<T>(op: SocketOp, call: Operate): Promise<T> {
        const route = routes[op];
        const path = route.pattern.includes(":")
            ? url(op as never, call.params as never, call.query)
            : url(op as never, call.query);
        return this.request<T>(path, {
            method: route.method,
            ...(call.body !== undefined && { body: call.body }),
            ...(call.signal && { signal: call.signal }),
            ...(call.background === true && { background: true })
        });
    }

    private async parse(response: Response): Promise<unknown> {
        const contentType = response.headers.get("content-type") ?? "";
        if (!contentType.includes("application/json")) {
            return null;
        }
        try {
            return await response.json();
        } catch {
            return null;
        }
    }
}

/** A counting semaphore: at most `limit` of the functions given to {@link run} are running at once. */
export class Gate {
    private running = 0;
    private readonly waiting: (() => void)[] = [];

    constructor(private readonly limit: number) {}

    async run<T>(work: () => Promise<T>): Promise<T> {
        if (this.running >= this.limit) {
            await new Promise<void>((resolve) => this.waiting.push(resolve));
        } else {
            this.running += 1;
        }
        try {
            return await work();
        } finally {
            const next = this.waiting.shift();
            if (next) {
                next();
            } else {
                this.running -= 1;
            }
        }
    }
}
