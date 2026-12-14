/**
 * The API client: every endpoint the shell calls, by name. The session and the transport they all go
 * through — the token, its refresh, `fetch` with its deadline, the socket and its held answers — are
 * `api/transport.ts`; this file is the catalogue over them, and the entry point everything imports.
 */
import type {
    AccountStorage,
    AdminUser,
    AdminUserUpdate,
    AgentModelsResponse,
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
import { CONTENTS_LIMIT, DEFAULT_EXPORT_MIME_TYPE, url } from "@note/protocol";
import { ApiTransport } from "@/lib/api/transport";

export { Gate } from "@/lib/api/gate";
export { ApiRequestError, answeringOffline } from "@/lib/api/transport";

/**
 * `CreateContainerRequest` is the *parsed* shape, so zod's defaults make `title`, `icon` and `config`
 * required in the inferred type even though the wire contract fills them in. Callers send the input
 * shape, which is what this is.
 */
export type CreateContainerInput = Pick<CreateContainerRequest, "type" | "parentId"> &
    Partial<Omit<CreateContainerRequest, "type" | "parentId">>;

/** What {@link ApiClient.callPlugin} sends: the wire shape, before the platform's defaults are applied. */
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

/**
 * The API client the shell holds one of (`state/auth`): each endpoint as a method, over the session
 * and transport it inherits from {@link ApiTransport}.
 */
export class ApiClient extends ApiTransport {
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

    /** The signed-in account as the server has it now — re-read when another window changed it. */
    async getMe(): Promise<User> {
        return this.request<User>("/api/auth/me");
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

    // --- administering accounts ---------------------------------------------------------------------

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

    // --- container endpoints ----------------------------------------------------------------------

    /** The user's private root plus every shared root they hold a grant on. */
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
     * Asks for a container to be rendered to a file.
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
     * The one index over every container type. `q` is passed through untouched because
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

    // --- view groups --------------------------------------------------------------------------------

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

    // --- notifications ------------------------------------------------------------------------------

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

    // --- the agent ----------------------------------------------------------------------------------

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

    /**
     * What the assistant is waiting to be told, for this person (ADR 0035).
     *
     * By user rather than by chat, which is why it does not sit under `/api/chats/:id`: a workflow's
     * approval has no conversation to be listed under and still has to be answerable (ADR 0037).
     */
    async pendingApprovals(): Promise<ApprovalRequest[]> {
        return this.request<ApprovalRequest[]>("/api/agent/approvals", { background: true });
    }

    /** The user's own chats, most recently used first — the panel's "recent" menu. */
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

    /** This user's own settings for a plugin. Theirs to write, so not an admin route. */
    async updatePluginUserSettings(id: string, settings: Record<string, unknown>): Promise<Record<string, unknown>> {
        const answer = await this.request<{ settings: Record<string, unknown> }>(
            `/api/plugins/${encodeURIComponent(id)}/user-settings`,
            { method: "PATCH", body: { settings } }
        );
        return answer.settings;
    }

    /** Per-instance plugin settings. Administrator-only server-side; a plugin may still ask. */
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
}
