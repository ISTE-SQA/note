import { createHash } from "node:crypto";
import type {
    ApiError,
    Blob as BlobRecord,
    BlobSafety,
    Container,
    ContainerCrdt,
    ContainerPage,
    ContainerText,
    CreateContainerRequest,
    MoveContainerRequest,
    PluginIdentity,
    SecretValues,
    SetSecretsRequest,
    TriggerFiredRequest,
    TriggerFiredResponse,
    UpdateContainerRequest,
    UploadTicket,
    WriteContainerCrdtRequest,
    WriteContainerCrdtResponse,
    WriteContentRequest,
    WriteContentResponse
} from "@note/protocol";
import { backoffDelay, defaultBackoff, parseRetryAfter, sleep, type BackoffOptions } from "./backoff.js";
import { PluginApiError, isRetryableStatus } from "./errors.js";
import { silentLogger, type Logger } from "./logger.js";

/**
 * The HTTP half of a plugin service (Note.md D9). A plugin never touches Postgres or object storage;
 * it holds a scoped service token and asks the platform for everything, which is what keeps the
 * platform the single writer and the single enforcer of ACLs.
 *
 * Unlike the browser client this holds a **static** token: there is no refresh, no cookie and no
 * session to lose. A 401 here is a configuration error, not a stale access token, so it is reported
 * rather than retried. What this half does have, and the browser does not, is the obligation to
 * survive a platform restart without human help — hence the retry policy below.
 */

/** Narrow enough that a test can pass a two-line stub, wide enough that global `fetch` satisfies it. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * `CreateContainerRequest` is the *parsed* shape, so zod's defaults make `title`, `icon` and `config`
 * required in the inferred type even though the wire contract fills them in. Callers send the input
 * shape, which is what this is.
 */
export type CreateContainerInput = Pick<CreateContainerRequest, "type" | "parentId"> &
    Partial<Omit<CreateContainerRequest, "type" | "parentId">>;

export interface RetryPolicy extends BackoffOptions {
    /** Total attempts per request, including the first. 1 disables retrying. */
    attempts: number;
    /**
     * Longest `Retry-After` this client is willing to honour. A platform asking for longer is telling
     * us it is not coming back soon; holding a request open for minutes serves nobody, so the call
     * fails and the caller (or the service's own scheduler) decides what to do about it.
     */
    maxRetryAfterMs: number;
}

export const defaultRetryPolicy: RetryPolicy = {
    ...defaultBackoff,
    attempts: 4,
    maxRetryAfterMs: 60_000
};

export interface PluginServiceClientOptions {
    /** Platform origin, e.g. `https://note.example.com`. A trailing slash is tolerated. */
    baseUrl: string;
    /** The scoped service token, shown once at issue time (`pluginServiceTokenSchema`). */
    token: string;
    /** Expected plugin id. When set, {@link PluginServiceClient.whoami} asserts the platform agrees. */
    pluginId?: string;
    fetch?: FetchLike;
    logger?: Logger;
    retry?: Partial<RetryPolicy>;
    /** Per-attempt deadline. A hung connection must not pin a request forever. */
    timeoutMs?: number;
}

interface RequestSpec {
    method?: string;
    body?: unknown;
    /**
     * Overrides the method's default retry safety. Defaults to `method !== "POST"`. Set true for the
     * platform's action-shaped POSTs (`/move`, `/restore`) — those are POSTs because they are not
     * CRUD, not because repeating them creates anything.
     */
    idempotent?: boolean;
    query?: Record<string, string | number | boolean | undefined>;
    signal?: AbortSignal;
    /** Bytes sent as-is, for the one route that takes a file rather than JSON. */
    rawBody?: Uint8Array;
    /** Content type for {@link rawBody}. Ignored for a JSON body, which is always `application/json`. */
    contentType?: string;
}

/** A plugin service's client for the platform API, under its service token, with timeouts and retries. */
export class PluginServiceClient {
    private readonly baseUrl: string;
    private readonly token: string;
    private readonly fetchImpl: FetchLike;
    private readonly logger: Logger;
    private readonly retry: RetryPolicy;
    private readonly timeoutMs: number;

    readonly pluginId: string | undefined;

    constructor(options: PluginServiceClientOptions) {
        this.baseUrl = options.baseUrl.replace(/\/+$/, "");
        this.token = options.token;
        this.pluginId = options.pluginId;
        this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
        this.logger = options.logger ?? silentLogger;
        this.retry = { ...defaultRetryPolicy, ...options.retry };
        this.timeoutMs = options.timeoutMs ?? 15_000;
    }

    // --- identity ---------------------------------------------------------------------------------

    async whoami(signal?: AbortSignal): Promise<PluginIdentity> {
        const identity = await this.request<PluginIdentity>("/api/plugins/me", { signal });
        if (this.pluginId && identity.pluginId !== this.pluginId) {
            // Almost always a token pasted into the wrong deployment. Catching it at startup is the
            // difference between one clear error and a stream of confusing 403s later.
            throw new PluginApiError(
                "forbidden",
                `Service token belongs to ${identity.pluginId}, not ${this.pluginId}`,
                403
            );
        }
        return identity;
    }

    // --- container endpoints ----------------------------------------------------------------------

    async getContainer(id: string, signal?: AbortSignal): Promise<Container> {
        return this.request<Container>(`/api/containers/${encodeURIComponent(id)}`, { signal });
    }

    /**
     * A container, or `undefined` when the platform says there is none (404): the read for code to
     * which "gone" is an answer. Every other failure — a 403, a 5xx past the retries, no answer at
     * all — still throws, because an outage is not an empty tree, and code that took one for the
     * other acted on something that was there.
     */
    async findContainer(id: string, signal?: AbortSignal): Promise<Container | undefined> {
        try {
            return await this.getContainer(id, signal);
        } catch (error) {
            if (error instanceof PluginApiError && error.status === 404) {
                return undefined;
            }
            throw error;
        }
    }

    /** One keyset-paged level of children. `after` is the id of the last item of the previous page. */
    async listChildren(
        id: string,
        options: {
            after?: string;
            limit?: number;
            includeDeleted?: boolean;
            /** `desc` answers newest first — what a service looking for something it just wrote wants. */
            dir?: "asc" | "desc";
            signal?: AbortSignal;
        } = {}
    ): Promise<ContainerPage> {
        return this.request<ContainerPage>(`/api/containers/${encodeURIComponent(id)}/children`, {
            query: {
                after: options.after,
                limit: options.limit,
                includeDeleted: options.includeDeleted,
                dir: options.dir
            },
            signal: options.signal
        });
    }

    /**
     * Every child, page by page. A service that reconciles a mirror wants the whole level and has no
     * UI to page for it, so the cursor handling lives here instead of in every plugin.
     */
    async *iterateChildren(
        id: string,
        options: { limit?: number; includeDeleted?: boolean; signal?: AbortSignal } = {}
    ): AsyncGenerator<Container> {
        let after: string | undefined;
        do {
            const page: ContainerPage = await this.listChildren(id, { ...options, after });
            yield* page.items;
            after = page.nextCursor ?? undefined;
        } while (after);
    }

    /**
     * Every container of one of this service's own types, across the whole instance.
     *
     * What a stateless service reconciles from after a restart: events say what changed while it was
     * connected, and this says what is there. Paged like everything else; {@link iterateByType} is the
     * form that hides the cursor.
     */
    async listByType(
        type: string,
        options: { after?: string; limit?: number; signal?: AbortSignal } = {}
    ): Promise<ContainerPage> {
        return this.request<ContainerPage>("/api/containers/by-type", {
            query: { type, after: options.after, limit: options.limit },
            signal: options.signal
        });
    }

    async *iterateByType(
        type: string,
        options: { limit?: number; signal?: AbortSignal } = {}
    ): AsyncGenerator<Container> {
        let after: string | undefined;
        do {
            const page: ContainerPage = await this.listByType(type, { ...options, after });
            yield* page.items;
            after = page.nextCursor ?? undefined;
        } while (after);
    }

    async createContainer(request: CreateContainerInput, signal?: AbortSignal): Promise<Container> {
        return this.request<Container>("/api/containers", { method: "POST", body: request, signal });
    }

    async updateContainer(id: string, patch: UpdateContainerRequest, signal?: AbortSignal): Promise<Container> {
        return this.request<Container>(`/api/containers/${encodeURIComponent(id)}`, {
            method: "PATCH",
            body: patch,
            signal
        });
    }

    async moveContainer(id: string, request: MoveContainerRequest, signal?: AbortSignal): Promise<Container> {
        return this.request<Container>(`/api/containers/${encodeURIComponent(id)}/move`, {
            method: "POST",
            body: request,
            // Moving twice lands the container in the same place; a retried move cannot duplicate it.
            idempotent: true,
            signal
        });
    }

    /** Soft delete: the container and its subtree go to the trash. */
    async deleteContainer(id: string, signal?: AbortSignal): Promise<void> {
        await this.request<void>(`/api/containers/${encodeURIComponent(id)}`, { method: "DELETE", signal });
    }

    /**
     * Destroys every child of `parentId` of one of `types`, with its subtree — no trash (ADR 0069).
     *
     * For a mirror about to write the same children again. `deleteContainer` is the wrong instrument
     * for that: it is an offer to change your mind, and it would leave a second copy of the room in
     * somebody's trash listing for a week. Only this plugin's own types are accepted.
     */
    async discardChildren(parentId: string, types: string[], signal?: AbortSignal): Promise<number> {
        const answer = await this.request<{ discarded: number }>(
            `/api/containers/${encodeURIComponent(parentId)}/discard`,
            { method: "POST", body: { types }, signal }
        );
        return answer.discarded;
    }

    // --- content and credentials (ADR 0010) --------------------------------------------------------

    /**
     * Writes markdown into a container's content document.
     *
     * A service holds no CRDT documents — it is not a peer, and the gateway refuses binary frames from
     * it on purpose — so this is how anything a service mirrors actually gets *into* the container it
     * created for it. The platform performs the write as a full peer, which means everyone with the
     * container open sees it arrive rather than on the next reload.
     *
     * Only types whose CRDT layout is `document@1` can be written this way; anything else belongs to
     * its plugin's own format and the platform refuses rather than guessing.
     */
    async writeContent(
        id: string,
        text: string,
        mode: "replace" | "append" = "replace",
        signal?: AbortSignal
    ): Promise<number> {
        const response = await this.request<WriteContentResponse>(`/api/containers/${encodeURIComponent(id)}/content`, {
            method: "PUT",
            body: { text, mode } satisfies WriteContentRequest,
            // Replacing twice leaves the same text; appending twice does not, so only one is safe to
            // retry after a timeout with no answer.
            idempotent: mode === "replace",
            signal
        });
        return response.written;
    }

    /**
     * Another container's **text projection** (ADR 0036), for a service composing an answer.
     *
     * The case this exists for: a service is answering `container.toText` for something that embeds
     * or points at another container — an event whose agenda is a page, a drawing with a document
     * pinned into it — and no plugin may import another (§2.5). Asking the platform means whichever
     * plugin owns *that* type answers it, and neither has to know the other exists.
     *
     * `ticket` is the one in the `container.toText` payload, and passing it is not optional in that
     * situation: it is what says which projection this read belongs to, and therefore what is left of
     * the depth and the character budget the platform is holding for it. Without one, this is an
     * ordinary read of a container the service's own plugin owns.
     */
    async getContainerText(
        id: string,
        ticket?: string,
        signal?: AbortSignal
    ): Promise<{ text: string; source: string; truncated: boolean }> {
        const query = ticket ? `?ticket=${encodeURIComponent(ticket)}` : "";
        return this.request<ContainerText>(`/api/containers/${encodeURIComponent(id)}/text${query}`, { signal });
    }

    /**
     * A container's CRDT snapshot, for the service whose plugin owns its type.
     *
     * The counterpart of {@link writeContent}, and the thing that was missing: a service could put
     * markdown into a container and could not read back a layout of its own, so a table's service had
     * no way to see the cells it is being asked to describe. Decoded from base64 here, so the caller
     * gets bytes to hand to `LoroDoc.import`.
     */
    async getContainerCrdt(
        id: string,
        kind: "content" | "tree" = "content",
        signal?: AbortSignal
    ): Promise<{ snapshot: Uint8Array; schema: string | null }> {
        const response = await this.request<ContainerCrdt>(
            `/api/containers/${encodeURIComponent(id)}/crdt?kind=${kind}`,
            { signal }
        );
        return {
            snapshot: Uint8Array.from(Buffer.from(response.snapshot, "base64")),
            schema: response.schema
        };
    }

    /**
     * A Loro **update** this service produced, applied to one of its own containers.
     *
     * The write that {@link getContainerCrdt} had no counterpart for. Until it existed, a layout the
     * platform does not own could be read by a service and written by a browser only — which is why
     * the assistant could create a table and not fill it, and why `table.fromCells` had to live in a
     * page. The platform applies it as a peer's changes and publishes it, so somebody with the
     * container open sees the write arrive.
     *
     * **An update, not a snapshot.** Export what *this* document did — `doc.export({ mode: "update",
     * from })` against the version you imported, or `{ mode: "update" }` on a document you built from
     * nothing — and never the whole state as a substitute. A snapshot applied as a change is one
     * peer's whole opinion of the document, which merges cleanly and quietly undoes anybody who was
     * editing at the same time.
     *
     * Only the service's **own** container types: the wider rule that lets one reach a child two
     * manifests agreed on does not extend to raw bytes, because what those bytes mean belongs to
     * whoever declared the layout. And only the **content** document: where a container sits is an
     * access-control decision the platform makes through `moveContainer` (ADR 0112).
     */
    async writeContainerCrdt(id: string, update: Uint8Array, signal?: AbortSignal): Promise<number> {
        const response = await this.request<WriteContainerCrdtResponse>(
            `/api/containers/${encodeURIComponent(id)}/crdt`,
            {
                method: "PUT",
                body: {
                    kind: "content",
                    update: Buffer.from(update).toString("base64")
                } satisfies WriteContainerCrdtRequest,
                // A CRDT update is idempotent by construction: applying the same changes twice leaves
                // the document saying exactly what it said after the first time.
                idempotent: true,
                signal
            }
        );
        return response.applied;
    }

    /**
     * The credentials stored against a configured container — the mailbox password behind this
     * account, the token for that chat server.
     *
     * Readable only by the plugin that owns the container's type, and by no browser at all. Fetch them
     * when a connection is opened rather than caching them for the lifetime of the process: a user
     * changing their password is a normal event, and the socket will say the container changed.
     */
    async getSecrets(id: string, signal?: AbortSignal): Promise<Record<string, string>> {
        const response = await this.request<SecretValues>(`/api/containers/${encodeURIComponent(id)}/secrets`, {
            signal
        });
        return response.secrets;
    }

    /**
     * Stores bytes against a container: a mail attachment, a mirrored file.
     *
     * Two steps, the same two a browser takes (ADR 0005): claim the upload with the digest, then
     * send the bytes. A service must pass `safety: "unsafe"` for anything a person did not choose,
     * which is everything a mirror produces (§3.4) — unless the account it mirrors says its files are
     * trusted, as a RocketChat server's `trustFiles` does.
     *
     * **The bytes are sent even when the instance already holds them**, and that is the half this got
     * wrong. A digest is a claim about a file and not possession of one, so the platform records the
     * ticket's reference *unverified* and promotes it only when the bytes arrive and match what is
     * stored — and an unverified reference is served to nobody, for any reason. Returning early on a
     * `ready` blob therefore left a container pointing at a file it could not read: the second step
     * was skipped exactly in the case where the first step had proved nothing.
     *
     * It is not a rare case. A mirror re-uploads what this instance has just sent: an `invite.ics`
     * posted to a chat room came back through the mirror byte-for-byte, its reference stayed a claim,
     * and the message that should have drawn the appointment drew a file called `invite.ics` because
     * reading those bytes 404ed. The same shape hit any mail attachment the instance had seen before.
     *
     * So every ticket names somewhere to send them and the bytes always go. `blob.status` says
     * something else entirely — whether *somebody* has these bytes — and reading it as "nothing to
     * do" is the bug above.
     */
    async uploadBlob(
        containerId: string,
        bytes: Uint8Array,
        options: { contentType?: string; role?: string; safety?: BlobSafety; signal?: AbortSignal } = {}
    ): Promise<BlobRecord> {
        const digest = createHash("sha256").update(bytes).digest("hex");
        const ticket = await this.request<UploadTicket>("/api/blobs", {
            method: "POST",
            body: {
                containerId,
                sha256: digest,
                size: bytes.byteLength,
                contentType: options.contentType ?? "application/octet-stream",
                role: options.role ?? "content",
                safety: options.safety ?? "unsafe"
            },
            signal: options.signal
        });
        return this.request<BlobRecord>(
            `/api/blobs/${encodeURIComponent(ticket.blob.id)}/content?containerId=${encodeURIComponent(containerId)}`,
            {
                method: "PUT",
                rawBody: bytes,
                contentType: options.contentType ?? "application/octet-stream",
                // The digest is checked as the bytes are written, so a repeat that arrives after a
                // timeout is either identical or refused. Nothing is duplicated either way.
                idempotent: true,
                signal: options.signal
            }
        );
    }

    /**
     * Sets a blob's `safe`/`unsafe` flag (§3.4), the same switch a person's "Mark it safe" is. For a
     * mirror whose account says its files are to be trusted, catching up the ones it stored before.
     * `containerId` is the home the blob is reached through, as for {@link readBlob}.
     */
    async setBlobSafety(
        blobId: string,
        containerId: string,
        safety: BlobSafety,
        signal?: AbortSignal
    ): Promise<BlobRecord> {
        return this.request<BlobRecord>(`/api/blobs/${encodeURIComponent(blobId)}`, {
            method: "PATCH",
            query: { containerId },
            body: { safety },
            signal
        });
    }

    /**
     * Reads stored bytes back: an attachment to forward, an export to post somewhere else.
     *
     * Its own path rather than {@link request}, which parses every response as JSON — and one attempt
     * rather than the retry loop, because the caller is holding the whole file in memory and a
     * platform that is down will still be down in eight seconds. `containerId` is the container the
     * blob is *reached through*, which is what the ACL guard understands: deduplication means one
     * object can belong to several containers and a blob has no permissions of its own.
     */
    async readBlob(blobId: string, containerId: string, signal?: AbortSignal): Promise<Uint8Array> {
        const path = `/api/blobs/${encodeURIComponent(blobId)}/content?containerId=${encodeURIComponent(containerId)}`;
        const timeout = AbortSignal.timeout(this.timeoutMs * 4);
        const response = await this.fetchImpl(this.baseUrl + path, {
            method: "GET",
            headers: { authorization: `Bearer ${this.token}` },
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout
        });
        if (!response.ok) {
            throw new PluginApiError(
                response.status === 404 ? "not_found" : response.status === 403 ? "forbidden" : "internal",
                `The platform answered ${response.status} for a blob read`,
                response.status
            );
        }
        return new Uint8Array(await response.arrayBuffer());
    }

    /** Stores or replaces credentials — for a token the service obtained itself, such as a refresh token. */
    async setSecrets(id: string, secrets: Record<string, string | null>, signal?: AbortSignal): Promise<void> {
        await this.request<unknown>(`/api/containers/${encodeURIComponent(id)}/secrets`, {
            method: "PUT",
            body: { secrets } satisfies SetSecretsRequest,
            idempotent: true,
            signal
        });
    }

    // --- workflow triggers (§8.2, ADR 0037) -------------------------------------------------------
    //
    // There is no `notify` here (ADR 0053). A plugin that has something worth telling somebody fires a
    // trigger, and the person decides with a workflow whether that is a notification.

    /**
     * Reports that one of this plugin's declared triggers has fired.
     *
     * The service says **what happened and to whom** — never which workflow should hear it. Who is
     * subscribed is the platform's business, and a service that could name a workflow could start one
     * its own user cannot see. The platform matches the subscriptions, checks that the owner may read
     * the container, and starts the runs; the answer is how many it started, and **zero is the
     * ordinary case**, not an error.
     *
     * Two refusals are worth knowing about, because both are 403 rather than a silent no-op: a plugin
     * may only fire a trigger **its own manifest declares**, and no plugin may fire one the platform
     * raises (`container.changed`, `schedule`).
     *
     * `dedupeKey` is what makes this safe to call from a mirror. A mirror re-reads after a reconnect
     * and re-reports messages it has already seen; without a key, every reconnection would run every
     * matching workflow again over the same mail. Use the upstream system's own id for the thing that
     * happened — a message uid, not a timestamp.
     */
    async fireTrigger(request: TriggerFiredRequest, signal?: AbortSignal): Promise<TriggerFiredResponse> {
        return this.request<TriggerFiredResponse>("/api/plugin/triggers", {
            method: "POST",
            body: request,
            // Only with a key. Retrying an unkeyed fire would start the same workflows twice, and the
            // platform has nothing to collapse them by.
            idempotent: request.dedupeKey !== undefined,
            signal
        });
    }

    // --- the retry loop ---------------------------------------------------------------------------

    /**
     * Escape hatch for endpoints this SDK has not grown a method for yet — plugin settings, blobs,
     * search. Same auth, same retry policy, so a plugin never hand-rolls either.
     */
    async request<T>(path: string, spec: RequestSpec = {}): Promise<T> {
        const url = this.baseUrl + path + toQueryString(spec.query);
        const method = spec.method ?? "GET";
        // One key for the whole logical request, deliberately not regenerated per attempt. The
        // platform ignores it today; it is sent so that the moment it keeps a store of completed
        // mutations keyed by it, `mayRetry` can drop its POST exception without a wire change.
        const idempotencyKey = method === "GET" ? undefined : randomId();
        const idempotent = spec.idempotent ?? method !== "POST";

        for (let attempt = 1; ; attempt += 1) {
            const last = attempt >= this.retry.attempts;
            let response: Response;

            try {
                response = await this.send(url, method, spec, idempotencyKey);
            } catch (error) {
                const failure = this.toTransportError(error, spec.signal);
                // Status 0: we never learned whether the platform applied it, which is exactly the
                // case `mayRetry` refuses for POST.
                if (last || spec.signal?.aborted || !mayRetry(idempotent, 0)) {
                    throw failure;
                }
                this.logger.debug(`${method} ${path} failed (${failure.code}); retrying`, attempt);
                await this.wait(backoffDelay(attempt, this.retry), spec.signal);
                continue;
            }

            if (response.status === 204) {
                return undefined as T;
            }

            const payload = await parseJson(response);

            if (response.ok) {
                return payload as T;
            }

            const failure = toApiError(response, payload);
            if (!mayRetry(idempotent, response.status) || last || spec.signal?.aborted) {
                throw failure;
            }

            const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
            if (retryAfter !== undefined && retryAfter > this.retry.maxRetryAfterMs) {
                this.logger.warn(`${method} ${path} asked to wait ${retryAfter}ms; giving up`);
                throw failure;
            }

            // An explicit Retry-After is honoured as given — the platform knows when it will be back
            // and second-guessing it with our own jitter only makes us early.
            const delay = retryAfter ?? backoffDelay(attempt, this.retry);
            this.logger.debug(`${method} ${path} returned ${response.status}; retrying in ${Math.round(delay)}ms`);
            await this.wait(delay, spec.signal);
        }
    }

    private async send(
        url: string,
        method: string,
        spec: RequestSpec,
        idempotencyKey: string | undefined
    ): Promise<Response> {
        const headers: Record<string, string> = {
            authorization: `Bearer ${this.token}`,
            accept: "application/json"
        };
        if (spec.body !== undefined) {
            headers["content-type"] = "application/json";
        } else if (spec.rawBody) {
            headers["content-type"] = spec.contentType ?? "application/octet-stream";
        }
        if (idempotencyKey) {
            headers["idempotency-key"] = idempotencyKey;
        }

        // A fresh timeout per attempt, combined with the caller's signal so either can end the call.
        const timeout = AbortSignal.timeout(this.timeoutMs);
        const signal = spec.signal ? AbortSignal.any([spec.signal, timeout]) : timeout;

        return this.fetchImpl(url, {
            method,
            headers,
            signal,
            ...(spec.body !== undefined
                ? { body: JSON.stringify(spec.body) }
                : spec.rawBody
                  ? // A fresh view per attempt: a retried request must not send a stream somebody has
                    // already read.
                    { body: spec.rawBody.slice() as unknown as BodyInit }
                  : {})
        });
    }

    private toTransportError(error: unknown, callerSignal: AbortSignal | undefined): PluginApiError {
        const cause = error instanceof Error ? error.message : String(error);
        if (callerSignal?.aborted) {
            return new PluginApiError("network", "Request aborted by caller", 0, { cause });
        }
        if (error instanceof Error && error.name === "TimeoutError") {
            return new PluginApiError("timeout", `Request timed out after ${this.timeoutMs}ms`, 0, { cause });
        }
        return new PluginApiError("network", "Cannot reach the platform", 0, { cause });
    }

    private async wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
        await sleep(ms, signal);
    }
}

// --- helpers --------------------------------------------------------------------------------------

/**
 * Whether this method may be repeated after this status. Retryability is not a property of the
 * failure alone: it is the failure *and* what repeating the request would do.
 *
 * `POST` is the one non-idempotent method the platform exposes — it creates a container. A 5xx or a
 * transport failure leaves us not knowing whether the create landed, so retrying risks a duplicate
 * container that nothing will ever clean up; one honest failure the caller can act on is the better
 * trade.
 *
 * The platform *does* dedupe on `Idempotency-Key` since ADR 0042, but only on the plugin RPC route,
 * which is the one a queued send is replayed against. Container creation is not covered, so nothing
 * here changes yet: a `POST` that could carry a key is still one this client does not retry. The other verbs are
 * naturally idempotent here: `PATCH` sets fields to given values, `DELETE` is a soft delete, and a
 * move sets a parent — repeating any of them converges on the same state.
 *
 * 408 and 429 are the exception for `POST` too: both say the request was *refused* rather than
 * possibly applied, so nothing can have been created, and both are what `Retry-After` rides on.
 *
 * When the platform grows an idempotency store keyed on the header this client already sends, the
 * `POST` exception can be deleted outright.
 */
function mayRetry(idempotent: boolean, status: number): boolean {
    if (!isRetryableStatus(status)) {
        return false;
    }
    if (status === 408 || status === 429) {
        return true;
    }
    return idempotent;
}

function toQueryString(query: RequestSpec["query"]): string {
    if (!query) {
        return "";
    }
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) {
            params.set(key, String(value));
        }
    }
    return params.size > 0 ? `?${params.toString()}` : "";
}

async function parseJson(response: Response): Promise<unknown> {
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

function toApiError(response: Response, payload: unknown): PluginApiError {
    const error = payload as ApiError | null;
    return new PluginApiError(
        error?.error?.code ?? (response.status >= 500 ? "internal" : "bad_request"),
        error?.error?.message ?? `Request failed with ${response.status}`,
        response.status,
        error?.error?.details
    );
}

/** `crypto.randomUUID` is global in Node 24; keeping the call in one place documents the assumption. */
function randomId(): string {
    return crypto.randomUUID();
}
