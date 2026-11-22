import { createHash } from "node:crypto";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit, { normalizeIP } from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import { registerTransport } from "./transport.js";
import { LogController, fastify, type FastifyInstance, type FastifyRequest } from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { z } from "zod";
import { ChatService } from "../agent/chats.js";
import { LiteLlmProvider } from "../agent/litellm.js";
import { MockProvider } from "../agent/mock.js";
import type { LlmProvider } from "../agent/provider.js";
import { registerAgentRoutes } from "../agent/routes.js";
import { ApprovalService } from "../agent/approvals.js";
import { MemoryStore } from "../agent/memory.js";
import type { OperationDeps } from "../agent/operations/index.js";
import { AgentRuntime } from "../agent/runtime.js";
import { AgentTurns } from "../agent/turns.js";
import { authPlugin } from "../auth/plugin.js";
import { registerAuthRoutes } from "../auth/routes.js";
import { PasskeyService } from "../auth/passkeys.js";
import { AuthService } from "../auth/service.js";
import { registerBlobRoutes } from "../blobs/routes.js";
import { BlobService } from "../blobs/service.js";
import { BlobStorage } from "../blobs/storage.js";
import type { Config } from "../config.js";
import { AclService } from "../containers/acl.js";
import { ContentWriter } from "../containers/content.js";
import { SecretBox } from "../crypto/secretbox.js";
import { DocumentProjection } from "../containers/projection.js";
import { TextProjectionService } from "../containers/text.js";
import { UpstreamSearchService } from "../containers/upstream.js";
import { ContainerTypeRegistry } from "../containers/registry.js";
import { registerContainerRoutes } from "../containers/routes.js";
import { registerOperationRoutes } from "./operations.js";
import { SharingService } from "../containers/sharing.js";
import { ContainerService } from "../containers/service.js";
import { SecretStore } from "../containers/secrets.js";
import { TreeService } from "../containers/tree.js";
import { TrashService } from "../containers/trash.js";
import { registerStorageRoutes } from "../storage/routes.js";
import { StorageService } from "../storage/service.js";
import { ChangeFeed } from "../containers/changes.js";
import { CrdtService } from "../crdt/service.js";
import { createDatabase, type Database } from "../db/index.js";
import { registerExportRoutes } from "../exports/routes.js";
import { ExportService } from "../exports/service.js";
import { BullJobs, type Jobs } from "../jobs/queue.js";
import { loggerOptions } from "../logger.js";
import { PluginRegistry } from "../plugins/registry.js";
import { registerPluginRoutes } from "../plugins/routes.js";
import { registerReleaseRoutes } from "../releases/routes.js";
import { ReleaseService } from "../releases/service.js";
import { registerTokenRoutes } from "../tokens/routes.js";
import { ApiTokenService } from "../tokens/service.js";
import { registerSearchRoutes } from "../search/routes.js";
import { SearchService } from "../search/service.js";
import { NotificationService } from "../shell/notifications.js";
import { WorkflowAuthoring } from "../workflows/authoring.js";
import { registerWorkflowRoutes, Workflows } from "../workflows/index.js";
import { registerInstanceRoutes } from "../instance/routes.js";
import { InstanceSettingsService } from "../instance/settings.js";
import { registerShellRoutes } from "../shell/routes.js";
import { FcmTransport, serviceAccount } from "../push/fcm.js";
import { registerPushRoutes } from "../push/routes.js";
import { PushService } from "../push/service.js";
import { ViewGroupService } from "../shell/view-groups.js";
import { AgentHub } from "../ws/agent.js";
import { RedisBus, type Bus } from "../ws/bus.js";
import { ConnectionRegistry, registerWebSocketGateway } from "../ws/gateway.js";
import { BlobPush } from "../ws/blobs.js";
import { ContainerPush } from "../ws/containers.js";
import { NotifyHub } from "../ws/notify.js";
import { SyncHub } from "../ws/sync.js";
import { registerErrorHandler } from "./error-handler.js";

export interface App {
    server: FastifyInstance;
    connections: ConnectionRegistry;
    close(): Promise<void>;
}

/** Identifies this process on the fan-out bus. Regenerated per boot; it is not persisted anywhere. */
const instanceId = `note-${process.pid}-${Date.now().toString(36)}`;

export interface BuildOptions {
    /** Injected by tests so they can run against a transaction-scoped database. */
    db?: Database;
    /**
     * Told about each route as it is registered, for the catalogue check (ADR 0107).
     *
     * `onRoute` is a Fastify hook that only fires for routes registered *after* it is added, so there
     * is exactly one moment it can be attached and it is before the first `register` below. A test
     * cannot reach that moment from outside, and what a route is registered with — its guards, not
     * the `preHandler:` written in a file — is the only thing that decides what it answers.
     */
    onRoute?: (route: { method: string | string[]; url: string; preHandler?: unknown }) => void;
}

/**
 * The two services some constructors need a reference to before they can exist.
 *
 * The sync hub needs the websocket plugin and the workflow service needs the sync hub's content
 * writer, so both are built long after the services whose closures name them. Those closures run per
 * request, after `buildApp` has filled this in; nothing reads it during construction.
 */
interface LateBound {
    sync?: SyncHub;
    /**
     * A late-bound reference to the workflow service, which is built much further down because it
     * needs the sync hub's content writer. The text projection needs one thing from it — the node
     * catalogue, to name the steps of a graph — and reaching for it through a thunk is what keeps a
     * projection of a container from having to know how workflows are executed.
     */
    workflows?: Workflows;
}

type DataServices = Awaited<ReturnType<typeof buildDataServices>>;
type ReadServices = ReturnType<typeof buildReadServices>;
type IdentityServices = ReturnType<typeof buildIdentityServices>;
/** Every service built before the HTTP plugins are registered, in one object. */
type CoreServices = DataServices & ReadServices & IdentityServices;
/** The services built once the sync hub exists, because they publish through it. */
type LiveServices = ReturnType<typeof buildLiveServices>;
type AgentServices = ReturnType<typeof buildAgent>;

/**
 * Builds the whole API process: services, plugins, routes and the background work that follows
 * documents and containers.
 *
 * The order of the steps below is load-bearing — each one needs what the previous built, the
 * `onRoute` hook must precede every route, and the transport and plugins must precede the routes.
 */
export async function buildApp(config: Config, options: BuildOptions = {}): Promise<App> {
    const server = createServer(config, options);

    const owned = options.db ? undefined : createDatabase(config);
    const db = options.db ?? owned!.db;

    const late: LateBound = {};
    const data = await buildDataServices(server, config, db);
    const read = buildReadServices(server, config, db, data, late);
    const core: CoreServices = { ...data, ...read, ...buildIdentityServices(server, config, db, data, late) };
    decorateCoreServices(server, config, db, core);

    await registerHttpPlugins(server, config);
    await server.register(authPlugin);

    const { connections, bus, sync } = await buildSyncHub(server, config, core);
    late.sync = sync;
    const live = buildLiveServices(server, config, db, core, connections, sync, bus);
    const agentServices = buildAgent(server, config, db, core, live, connections, sync, bus);
    const workflows = buildWorkflows(server, db, core, agentServices.operationDeps);
    late.workflows = workflows;
    const stopWorkflowTick = workflows.start();

    closeSocketsOnRevocation(server, core, connections);

    const background = startBackgroundWork(server, core, live, sync, workflows);
    await ensureDevelopmentBucket(config, core);
    const stopAnnouncing = wireChangeFanout(server, core, live, sync, workflows);

    registerHealthRoutes(server, db, connections);
    await registerRoutes(server, connections, sync, agentServices.agent, live);

    // Awaited so a development or e2e instance has its plugins before the first request arrives.
    // Every failure inside is logged and swallowed, and every fetch has a deadline, so the worst case
    // is one timeout's delay — never a boot that does not finish.
    await core.pluginRegistry.bootstrap(config.PLUGIN_BOOTSTRAP_URLS);
    schedulePluginRefresh(server, config, core.pluginRegistry);

    return {
        server,
        connections,
        async close() {
            await server.close();
            background.stopProjection();
            background.stopIndexing();
            background.stopForgetting();
            background.stopAnnouncingDocuments();
            stopWorkflowTick();
            agentServices.stopAgentTick();
            background.stopSyncingTriggers();
            background.stopMirroringTree();
            stopAnnouncing();
            sync.stop();
            live.notify.stop();
            await core.crdt.stop();
            await core.jobs.close();
            core.storage.close();
            await bus.close();
            await owned?.close();
        }
    };
}

/** The socket registry, the fan-out bus connected for this instance, and the sync hub over both. */
async function buildSyncHub(
    server: FastifyInstance,
    config: Config,
    core: CoreServices
): Promise<{ connections: ConnectionRegistry; bus: Bus; sync: SyncHub }> {
    const connections = new ConnectionRegistry();
    const bus: Bus = await RedisBus.connect(config, server.log, instanceId);
    const sync = new SyncHub(connections, core.crdt, core.acl, core.containerTypes, bus, server.log);
    return { connections, bus, sync };
}

/** Makes revoking every session of an account close that account's open sockets too. */
function closeSocketsOnRevocation(server: FastifyInstance, core: CoreServices, connections: ConnectionRegistry): void {
    // Revoking every session of an account closes its open sockets too (see `AuthService`). Wired
    // here because this is where the registry and the service meet; neither knows about the other.
    core.authService.onSessionsRevoked = (userId, reason) => {
        const closed = connections.closeUser(userId, reason);
        if (closed > 0) {
            server.log.info({ userId, closed, reason }, "closed open sockets for a revoked account");
        }
    };
}

/** Creates the blob bucket in development and test; elsewhere does nothing. */
async function ensureDevelopmentBucket(config: Config, core: CoreServices): Promise<void> {
    if (config.NODE_ENV === "development" || config.NODE_ENV === "test") {
        // A fresh checkout has no bucket. Production provisions one with policies this cannot express.
        await core.storage.ensureBucket();
    }
}

/** The bare Fastify instance: logger, proxy trust, body limit, zod compilers and the error handler. */
function createServer(config: Config, options: BuildOptions): FastifyInstance {
    const server = fastify({
        logger: loggerOptions(config),
        // **Named proxies, not `true` and not a hop count.** `trustProxy: true` makes `request.ip`
        // the leftmost entry of `X-Forwarded-For`, a header the client writes, so every
        // address-keyed limit here — login included — would be one forged header away from being
        // unlimited while looking from the outside exactly like a limit that worked. This was a hop
        // count for the same reason and it was not enough: a count never asks *who is connecting*,
        // so a client reaching this process directly has its own forged entries skipped back through
        // exactly as if a proxy had written them (fastify GHSA-3m5p-2c4r-xxw2, which disabled the
        // mode). A list validates the immediate peer, which is the property the other two lack.
        //
        // `false` for an empty list rather than `[]`: an empty array is a list that matches nothing,
        // which is the same answer, but `false` is the one fastify documents for "there is no proxy"
        // and is what the default configuration means.
        trustProxy: config.TRUSTED_PROXIES.length > 0 ? config.TRUSTED_PROXIES : false,
        bodyLimit: 1024 * 1024,
        logController: new LogController({
            // Health probes fire every few seconds forever; logging them buries everything else.
            // Everything other than the probes is logged, in every environment.
            disableRequestLogging: (request: FastifyRequest) => request.url.startsWith("/api/health")
        })
    });

    server.setValidatorCompiler(validatorCompiler);
    server.setSerializerCompiler(serializerCompiler);
    registerErrorHandler(server);

    if (options.onRoute) {
        // Before the first `register`: the hook only sees routes added after it.
        server.addHook("onRoute", options.onRoute);
    }
    return server;
}

/** The storage-facing services: CRDT, containers and their ACL, plugins, jobs and blobs. */
async function buildDataServices(server: FastifyInstance, config: Config, db: Database) {
    const crdt = new CrdtService(db, server.log);
    const containerTypes = new ContainerTypeRegistry(db, server.log);
    const acl = new AclService(db, containerTypes, server.log);
    const secretStore = new SecretStore(db, config);
    const containerService = new ContainerService(db, acl, containerTypes, server.log, secretStore);
    // What a copied container's content is: the source's documents, exported whole and imported into
    // the new container's. Wired here rather than injected, so the container service keeps knowing
    // nothing about the CRDT service (and the CRDT service nothing about containment).
    containerService.onCopyContent(async (fromId, toId) => {
        for (const kind of ["content", "tree"] as const) {
            const snapshot = await crdt.exportFrom(fromId, kind, undefined);
            if (snapshot.length > 0) {
                await crdt.applyUpdate(toId, kind, snapshot, "server");
            }
        }
    });
    const documentProjection = new DocumentProjection(db, crdt, acl, containerService, containerTypes, server.log);
    const pluginRegistry = new PluginRegistry(
        db,
        server.log,
        fetch,
        new SecretBox(config),
        config.PLUGIN_SERVICE_TOKEN_TTL_DAYS
    );
    const jobs: Jobs = await BullJobs.connect(config, server.log);
    const storage = new BlobStorage(config, server.log);
    const blobService = new BlobService(db, storage, acl, jobs, config, server.log);
    return {
        crdt,
        containerTypes,
        acl,
        secretStore,
        containerService,
        documentProjection,
        pluginRegistry,
        jobs,
        storage,
        blobService
    };
}

/** The text projection (ADR 0036) and the two search doors that read through it: the index and upstream. */
function buildSearchServices(server: FastifyInstance, db: Database, data: DataServices, late: LateBound) {
    const { acl, containerService, containerTypes, crdt, blobService, pluginRegistry, jobs } = data;
    // ADR 0036's one door. Built before the search service because that is now its only reader of a
    // container's body — the index and the agent asking different questions is what let a mail be
    // readable and unfindable at the same time.
    const textProjection = new TextProjectionService({
        db,
        acl,
        containers: containerService,
        types: containerTypes,
        crdt,
        blobs: blobService,
        plugins: pluginRegistry,
        workflowTemplates: async () => (late.workflows ? late.workflows.catalogue() : []),
        log: server.log
    });
    const searchService = new SearchService(
        db,
        acl,
        containerService,
        crdt,
        jobs,
        textProjection,
        server.log,
        containerTypes
    );
    /**
     * The other search door (ADR 0062): what a mirror has that this instance has not fetched.
     *
     * Beside `searchService` rather than inside it, because they answer different questions from
     * different places — one reads an index we own, the other asks somebody else's server through the
     * plugin holding its credentials — and folding them together would mean every search waiting for
     * the slowest participant.
     */
    const instanceSettingsService = new InstanceSettingsService(db);
    const upstreamSearch = new UpstreamSearchService({
        acl,
        containers: containerService,
        plugins: pluginRegistry,
        // The instance's own switch, read on every call rather than at construction: an administrator
        // turning it off means "stop", not "stop after the next restart" (ADR 0062).
        allowed: () => instanceSettingsService.read().then((settings) => settings.upstreamSearch),
        log: server.log
    });
    return { textProjection, searchService, instanceSettingsService, upstreamSearch };
}

/** What reads a container's body or derives from it: text, search, exports, notifications, push. */
function buildReadServices(server: FastifyInstance, config: Config, db: Database, data: DataServices, late: LateBound) {
    const { acl, blobService, containerTypes, pluginRegistry, jobs } = data;
    const search = buildSearchServices(server, db, data, late);
    const exportService = new ExportService(
        db,
        acl,
        blobService,
        jobs,
        config,
        server.log,
        containerTypes,
        pluginRegistry
    );
    const viewGroupService = new ViewGroupService(db);
    const notificationService = new NotificationService(db, acl, server.log);
    // Pushes to phones (ADR 0211). Off, not failed, without a service account: devices still register.
    const account = serviceAccount(config);
    const pushService = new PushService(
        db,
        new SecretBox(config),
        account ? new FcmTransport(account, config.FCM_ENDPOINT, server.log) : undefined,
        server.log,
        // Held for a moment and sent only if still unread, so a notification read on the device in use
        // does not ring the phone (`PushService.notified`).
        { jobs, notifications: notificationService }
    );
    return {
        ...search,
        exportService,
        viewGroupService,
        notificationService,
        pushService
    };
}

/** Accounts and the conversation half of the agent: sessions, passkeys, chats, approvals, the model. */
function buildIdentityServices(
    server: FastifyInstance,
    config: Config,
    db: Database,
    data: DataServices,
    late: LateBound
) {
    const authService = new AuthService(db, config, server.log);
    const passkeyService = new PasskeyService(db, config, server.log);
    // The transcript is the chat container's own `chat@1` document, so this needs the CRDT service and
    // a way onto the wire. `sync` is built later in `buildApp` — it needs the websocket plugin — and
    // reaching it through `late` from inside the closure is safe for the same reason `attachContent`
    // is: no chat is written before the server is listening.
    const chatService = new ChatService(
        db,
        data.acl,
        data.containerService,
        data.crdt,
        authService,
        (containerId, payload) => late.sync!.publishServerUpdate(containerId, "content", payload),
        server.log
    );
    // Stopping a turn on a person (ADR 0035). Keyed by user rather than by chat, because ADR 0037's
    // workflows have no conversation to ask in and this is the half of that decision that would have
    // been expensive to undo.
    const approvalService = new ApprovalService(db, server.log);
    const llmProvider: LlmProvider =
        config.LLM_PROVIDER === "litellm" ? new LiteLlmProvider(config, server.log) : new MockProvider();
    return { authService, passkeyService, chatService, approvalService, llmProvider };
}

/** Publishes the core services on the instance, where routes and plugins reach them. */
function decorateCoreServices(server: FastifyInstance, config: Config, db: Database, core: CoreServices): void {
    server.decorate("config", config);
    server.decorate("db", db);
    server.decorate("authService", core.authService);
    server.decorate("passkeys", core.passkeyService);
    server.decorate("aclService", core.acl);
    server.decorate("crdtService", core.crdt);
    server.decorate("containerService", core.containerService);
    server.decorate("sharing", new SharingService(db, core.acl, core.containerService));
    server.decorate("containerTypes", core.containerTypes);
    server.decorate("documentProjection", core.documentProjection);
    server.decorate("textProjection", core.textProjection);
    server.decorate("approvals", core.approvalService);
    server.decorate("pluginRegistry", core.pluginRegistry);
    server.decorate("jobs", core.jobs);
    server.decorate("blobStorage", core.storage);
    server.decorate("blobService", core.blobService);
    server.decorate("searchService", core.searchService);
    server.decorate("upstreamSearch", core.upstreamSearch);
    server.decorate("instanceSettings", core.instanceSettingsService);
    server.decorate("apiTokens", new ApiTokenService(db, config, server.log));
    server.decorate("releases", new ReleaseService(db, core.storage, config, server.log));
    server.decorate("exportService", core.exportService);
    server.decorate("viewGroups", core.viewGroupService);
    server.decorate("notifications", core.notificationService);
    server.decorate("push", core.pushService);
    server.decorate("chats", core.chatService);
    server.decorate("secrets", core.secretStore);
    server.decorate("llmProvider", core.llmProvider);
}

/**
 * Helmet, CORS, cookies, the rate limiter, the transport and the websocket plugin — in that order,
 * and all before any route.
 */
async function registerHttpPlugins(server: FastifyInstance, config: Config): Promise<void> {
    await server.register(helmet, {
        // The API serves JSON and WebSocket upgrades only; the client is a separate origin in
        // development and a static bundle in production. The strict CSP that governs plugin code
        // (D4) is set on the client's own responses in Milestone 2, not here.
        contentSecurityPolicy: false,
        crossOriginResourcePolicy: { policy: "same-site" }
    });

    await server.register(cors, {
        origin: [config.PUBLIC_ORIGIN],
        credentials: true,
        methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"]
    });

    await server.register(cookie, {
        secret: config.AUTH_SECRET,
        parseOptions: { sameSite: "strict" }
    });

    await registerRateLimit(server, config);

    // Before any route, so every answer this server gives goes through it. See `transport.ts`.
    registerTransport(server);

    await server.register(websocket, {
        options: {
            maxPayload: 8 * 1024 * 1024,
            /*
             * **The socket is compressed too**, when the far end asks — and both ends of every
             * socket this server holds do: browsers always offer `permessage-deflate`, and so does
             * `ws`, which is what the desktop and Android apps connect with. A container frame is
             * JSON and a snapshot is a Loro export; both shrink severalfold.
             *
             * Below a kilobyte the deflate costs more than it saves. `serverMaxWindowBits` bounds
             * what each connection holds for its compression context — about 32 KB instead of 256 —
             * because this is kept per socket for as long as the socket lives.
             */
            perMessageDeflate: {
                threshold: 1024,
                serverMaxWindowBits: 12,
                zlibDeflateOptions: { level: 4, memLevel: 7 }
            }
        }
    });
}

/**
 * Two budgets, in two buckets: what a request **costs** decides which one it spends.
 *
 * **Global**, and it was not always. `global: false` meant the limiter applied only to routes
 * that opted in, which was six of them. Everything else — search, exports, plugin RPC, blob
 * downloads, batch content reads — had no ceiling at all, which is a fine arrangement for a
 * laptop and the wrong one for an endpoint a whole university can reach.
 *
 * **But one number over both kinds was wrong in the other direction.** A `GET` here is a
 * primary-key or index read answered out of this platform's own database and object store. The
 * expensive operations are all `POST`, because each of them creates a job or a query rather than
 * fetching a row: `/search`, `/export`, `/mirror`, a plugin RPC, a turn with a model. Six hundred
 * a minute is a sensible ceiling for those and an absurd one for reading rows — and it showed up
 * as soon as something actually read a lot of them. The desktop app's "Everything" walk
 * (ADR 0041) copies an instance at four requests per container; ten thousand containers took over
 * an hour, nearly all of it asleep waiting out windows. The limit was doing nothing about load
 * and everything about making a supported feature unusable.
 *
 * So `GET` and `HEAD` spend {@link Config.API_READ_RATE_LIMIT} — thirty thousand a minute by
 * default, against a measured capacity of 800–1380 reads a second on the development box — and
 * everything else spends {@link Config.API_RATE_LIMIT}.
 *
 * **They must be separate buckets, not one bucket with two ceilings.** `max` is consulted per
 * request against a count kept per key, so sharing a key would mean a walk that had legitimately
 * made five thousand reads then failed the next `POST` — its count is over that route's lower
 * max. Reading a lot would lock you out of writing, which is a worse bug than the one being
 * fixed. The class is therefore part of the key.
 *
 * Routes that name their own `rateLimit` — login, refresh, plugin assets, and the rest — are
 * untouched by this and are already isolated: `@fastify/rate-limit` gives each of them a child
 * store of its own, so they neither spend nor are starved by these two.
 */
async function registerRateLimit(server: FastifyInstance, config: Config): Promise<void> {
    const reads = (request: { method: string }): boolean => request.method === "GET" || request.method === "HEAD";
    await server.register(rateLimit, {
        global: true,
        max: (request) => (reads(request) ? config.API_READ_RATE_LIMIT : config.API_RATE_LIMIT),
        timeWindow: "1 minute",
        // Rate limits are per account where we know it, per address otherwise. Without this an
        // office behind one NAT shares a single bucket.
        // Address **and** credential, rather than either alone.
        //
        // `request.principal` is set by a preHandler and this runs at `onRequest`, so keying on the
        // user id alone silently never fired — every authenticated request shared one address bucket,
        // and one office behind one NAT was one bucket for everybody in it. Hashing the bearer token
        // gives a stable per-session key this early, without verifying anything; folding the address
        // in as well means a caller cannot escape their own bucket by inventing tokens, because the
        // address half does not move.
        //
        // The class goes on the end, which is what makes the two budgets two buckets.
        //
        // The address is normalised — an IPv6 address to its /64, an IPv4-mapped one to the IPv4 —
        // because a client holds a whole /64 and could otherwise rotate through it for a fresh bucket
        // per request (GHSA-grpc-p53c-r64v, which `normalizeIP` in @fastify/rate-limit 11.2 exists to
        // close; a custom key generator does not get it unless it asks).
        keyGenerator: (request) => {
            const header = request.headers.authorization;
            const credential = header?.startsWith("Bearer ") ? createHash("sha256").update(header).digest("hex") : "";
            const address = normalizeIP(request.ip);
            const caller = credential ? `${address}:${credential}` : address;
            return `${caller}:${reads(request) ? "read" : "write"}`;
        },
        // The probes are how the orchestrator decides whether to restart this process. Rate-limiting
        // them would turn a busy minute into a restart loop.
        allowList: (request) => request.url.startsWith("/api/health")
    });
}

/**
 * The services that publish what the server itself writes, and so need the sync hub: the tree, the
 * trash, storage counts, the change feed and its push, notify, and the content writer and memory.
 */
function buildLiveServices(
    server: FastifyInstance,
    config: Config,
    db: Database,
    core: CoreServices,
    connections: ConnectionRegistry,
    sync: SyncHub,
    bus: Bus
) {
    const { crdt, acl, containerTypes, containerService, documentProjection, blobService, jobs } = core;
    // The containment tree, as a CRDT (ADR 0003). Built here because it needs the sync hub to publish
    // what the server itself changes, and attached to the container service, which from now on writes
    // the document before it writes `parent_id` and `sort_key`.
    const treeService = new TreeService({
        db,
        crdt,
        types: containerTypes,
        log: server.log,
        publish: (containerId, payload) => sync.publishServerUpdate(containerId, "tree", payload)
    });
    containerService.attachTree(treeService);
    // And the projection, which derives sections from a document's headings and has to place them
    // like anything else — the columns alone are a placement no peer can see and the next settle
    // undoes (see `DocumentProjection.arrangeSections`).
    documentProjection.attachTree(treeService);
    server.decorate("treeService", treeService);
    // How a hard delete drops the blob references of what it is about to remove (ADR 0123).
    // `blob_reference.container_id` cascades and `blob.refcount` is maintained in application code, so
    // without this a purge would leave every attachment's count where it was and its bytes billed
    // forever with nothing left in the database that names their keys.
    containerService.attachBlobDereference((tx, ids) => blobService.dereferenceContainers(tx, ids));
    /*
     * And the other direction: a file attached to or removed from a container is a change to that
     * container (ADR 0103), announced through the same fan-out a rename uses. Nothing said it before —
     * `blob_reference` carries no revision and the container row was not written — so every other
     * client kept the listing it had until something unrelated happened to that container.
     */
    blobService.attachChanged((event) => containerService.announce(event));
    // The trash and the end of it. Built here because it needs the container service to be complete —
    // the purge writes the tree document and dereferences blobs, and neither exists until now.
    const trash = new TrashService({
        db,
        acl,
        containers: containerService,
        jobs,
        config,
        log: server.log
    });
    server.decorate("trash", trash);
    // What each account stores (ADR 0163). The counting is done by triggers; this reads and folds it.
    const storageUsage = new StorageService({ db, jobs, log: server.log });
    server.decorate("storage", storageUsage);
    const changes = new ChangeFeed(db, acl, config.CHANGE_SETTLE_SECONDS);
    server.decorate("changes", changes);
    const { blobPush, containerPush, notify } = buildPush(server, core, connections, changes, sync, bus);
    const { contentWriter, memory } = buildContentAndMemory(server, core, sync);
    return { treeService, trash, storageUsage, changes, blobPush, containerPush, notify, contentWriter, memory };
}

/** The row and file push beside the change feed, the plugin-owned document fan-out, and notify. */
function buildPush(
    server: FastifyInstance,
    core: CoreServices,
    connections: ConnectionRegistry,
    changes: ChangeFeed,
    sync: SyncHub,
    bus: Bus
) {
    /*
     * Containers, pushed rather than asked for (ADR 0103).
     *
     * Built beside the feed because it is the feed's other end: the same rows, delivered without
     * being requested. It needs the connection registry and the container service, both of which
     * exist by here.
     */
    // Files ride the same socket as the rows (ADR 0103), for the peers that asked for them.
    const blobPush = new BlobPush(core.blobService, server.log);
    const containerPush = new ContainerPush(
        connections,
        changes,
        core.containerService,
        core.acl,
        server.log,
        blobPush
    );
    server.decorate("containerPush", containerPush);
    // The fan-out, for the one route that writes a document the platform does not own: a plugin
    // service putting its own layout into its own container (`PUT /api/containers/:id/crdt`).
    server.decorate("syncHub", sync);
    const notify = new NotifyHub(connections, bus);
    // For the routes that move a launch read nothing else announces (ADR 0135).
    server.decorate("notify", notify);
    return { blobPush, containerPush, notify };
}

/** The server's own writer of markdown, attached to chats and containers, and the agent's memory. */
function buildContentAndMemory(server: FastifyInstance, core: CoreServices, sync: SyncHub) {
    const { crdt, acl, containerTypes, chatService, containerService } = core;
    // Markdown written by the server rather than by a browser (ADR 0010): the agent's edits, and a
    // plugin service filling a container it mirrored. It needs the sync hub, which is why it is built
    // here rather than up with the other services — everything it writes is published live.
    const contentWriter = new ContentWriter({
        crdt,
        acl,
        types: containerTypes,
        publish: (containerId, payload, assistantFor) =>
            sync.publishServerUpdate(containerId, "content", payload, assistantFor)
    });
    server.decorate("contentWriter", contentWriter);
    // What was said in a chat, written into documents (ADR 0009). Attached rather than injected
    // because the writer above needs the sync hub and is therefore built long after the chat service.
    chatService.attachContent(contentWriter);
    // A container created with its text has it written before the event goes out.
    containerService.attachContent(contentWriter);
    /*
     * What the assistant remembers between conversations (ADR 0050) — a document in the user's own
     * tree, read into every turn and written by one operation. Built here because it needs the
     * content writer above it and is needed by both the runtime and the operations below it.
     */
    const memory = new MemoryStore({
        containers: containerService,
        content: contentWriter,
        text: core.textProjection,
        users: core.authService,
        home: (userId) => chatService.home(userId),
        shared: async (containerId) =>
            (await acl.listGrants(containerId)).length > 0 || (await acl.listInheritedGrants(containerId)).length > 0,
        log: server.log
    });
    server.decorate("agentMemory", memory);
    return { contentWriter, memory };
}

/**
 * The operation registry, workflow authoring, and the agent: runtime, durable turns and its hub.
 *
 * Starts the turn tick and recovers interrupted turns, as part of being built.
 */
function buildAgent(
    server: FastifyInstance,
    config: Config,
    db: Database,
    core: CoreServices,
    live: LiveServices,
    connections: ConnectionRegistry,
    sync: SyncHub,
    bus: Bus
) {
    const { chatService, approvalService, llmProvider } = core;
    const { operationDeps } = buildOperations(server, db, core, live, sync);
    // The agent runs *in* the platform rather than beside it: its tools are these same services, and
    // its ACL is the caller's, which is why it takes them by injection and holds no credential itself.
    const agentRuntime = new AgentRuntime({
        ...operationDeps,
        // The runtime wants the whole memory store, not the one method the operations see.
        memory: live.memory,
        chats: chatService,
        approvals: approvalService,
        provider: llmProvider,
        log: server.log,
        titleModel: config.LLM_TITLE_MODEL
    });
    /*
     * The durable half of a turn (ADR 0009). The runtime has the conversation; this owns the row, the
     * job and the park, so a restart costs the round that was in flight rather than the answer.
     */
    const agentTurns = new AgentTurns({
        db,
        chats: chatService,
        runtime: agentRuntime,
        approvals: approvalService,
        jobs: core.jobs,
        search: core.searchService,
        log: server.log
    });
    server.decorate("agentTurns", agentTurns);
    agentTurns.register();
    const stopAgentTick = agentTurns.start();
    void agentTurns.recover().catch((error: unknown) => {
        server.log.error({ err: error }, "could not pick up the turns a restart interrupted");
    });
    // An answer may land on an instance that never asked the question, so the way back into a parked
    // turn is the approval row rather than a promise somebody is holding (ADR 0009).
    approvalService.onSettled(async (approval) => {
        await agentTurns.onApprovalAnswered(approval.id);
    });
    const agent = new AgentHub(connections, agentTurns, approvalService, bus, server.log);
    return { operationDeps, stopAgentTick, agent };
}

/** The operations both the agent and workflows run, and the authoring service they reach forward to. */
function buildOperations(server: FastifyInstance, db: Database, core: CoreServices, live: LiveServices, sync: SyncHub) {
    /*
     * What the platform can be asked to do, as one object (ADR 0035).
     *
     * Built once and handed to both callers, because the agent's tools and a workflow's steps are
     * the *same* operations — "the assistant may never send a mail" is one sentence with one
     * implementation, and two literals of these fields would be two places to forget one.
     *
     * `workflows` reaches forward to a service defined below it, which is the one knot in this file
     * and an unavoidable one: authoring a graph needs the node catalogue, and the catalogue is
     * assembled out of this very object. The thunks are called per request, long after both exist.
     */
    const operationDeps: OperationDeps = {
        db,
        acl: core.acl,
        containers: core.containerService,
        types: core.containerTypes,
        projection: core.documentProjection,
        crdt: core.crdt,
        search: core.searchService,
        content: live.contentWriter,
        text: core.textProjection,
        plugins: core.pluginRegistry,
        memory: live.memory,
        upstream: core.upstreamSearch,
        workflows: {
            steps: () => workflowAuthoring.steps(),
            read: (containerId) => workflowAuthoring.read(containerId),
            write: (containerId, spec) => workflowAuthoring.write(containerId, spec)
        }
    };
    const workflowAuthoring = new WorkflowAuthoring({
        crdt: core.crdt,
        plugins: core.pluginRegistry,
        types: core.containerTypes,
        operations: operationDeps,
        publish: (containerId, payload) => sync.publishServerUpdate(containerId, "content", payload)
    });
    server.decorate("workflowAuthoring", workflowAuthoring);
    return { operationDeps };
}

/** The workflow service, decorated and with its job handlers registered; its tick is not started. */
function buildWorkflows(
    server: FastifyInstance,
    db: Database,
    core: CoreServices,
    operationDeps: OperationDeps
): Workflows {
    /*
     * Workflows (ADR 0037). Built here, beside the agent, and out of exactly the same parts: the
     * operation registry it runs is the registry the agent runs, so "the assistant may never send a
     * mail" is one sentence with one implementation rather than a rule restated per front end.
     */
    const workflows = new Workflows({
        db,
        acl: core.acl,
        crdt: core.crdt,
        operations: operationDeps,
        approvals: core.approvalService,
        notifications: core.notificationService,
        provider: core.llmProvider,
        jobs: core.jobs,
        log: server.log
    });
    server.decorate("workflows", workflows);
    workflows.register();
    return workflows;
}

/**
 * Starts the hubs and the background work that follows uploads and settled documents, and wires the
 * notification fan-out. Returns the stop functions `close()` calls.
 */
function startBackgroundWork(
    server: FastifyInstance,
    core: CoreServices,
    live: LiveServices,
    sync: SyncHub,
    workflows: Workflows
) {
    const { crdt, notificationService, pushService } = core;
    const { notify } = live;
    crdt.start();
    sync.start();
    notify.start();
    // §9's fan-out. The service decided who may receive this; the hub only carries it, here and to the
    // other instances over the same bus every other broadcast uses.
    // And to the phones, which are the recipients the socket cannot reach (ADR 0211). Here, on the
    // instance that emitted, and not in the hub, which every instance runs: once per notification.
    notificationService.onNotification = (delivery) => {
        notify.announce(delivery);
        pushService.notified(delivery);
    };
    notificationService.onRead = (event) => {
        notify.announceRead(event);
        pushService.read(event);
    };
    notificationService.onCleared = (event) => {
        notify.announceCleared(event.userId);
        pushService.cleared(event.userId);
    };
    // Title and reference mirror follow every document that goes quiet, wherever the edits came from:
    // this is the server being a peer rather than a relay (D2).
    const stopProjection = core.documentProjection.start();
    // Background work: text extraction and orphan collection follow uploads, indexing follows the same
    // settle hook the projection does. A process with `WORKERS_ENABLED=false` still enqueues; it just
    // does not consume (the render service is one such process, in reverse).
    core.blobService.start();
    // The retention sweep. Same shape as the orphan collector beside it and for the same reasons: a
    // keyed job off an unreferenced interval, so several instances produce one sweep and a test run
    // is never held open by it.
    live.trash.start();
    // Folding the storage deltas into each account's counts, on the same keyed-interval shape.
    live.storageUsage.start();
    const stopIndexing = core.searchService.start();
    return { stopProjection, stopIndexing, ...followSettledDocuments(server, core, live, sync, workflows) };
}

/** The settle hooks: forget stale text, announce settled content, re-derive triggers, mirror the tree. */
function followSettledDocuments(
    server: FastifyInstance,
    core: CoreServices,
    live: LiveServices,
    sync: SyncHub,
    workflows: Workflows
) {
    const { crdt } = core;
    // A container's text is derived from its content, so the moment the content settles the derivation
    // is stale. The same hook already schedules the index; this drops what the index is about to
    // re-read, which is the difference between a cache and a stale answer (ADR 0036).
    const stopForgetting = crdt.onSettled(({ containerId, kind }) => {
        if (kind === "content") {
            core.textProjection.forget(containerId);
        }
    });
    /**
     * A content document went quiet: everyone who may read it is told, live (ADR 0135).
     *
     * After the text projection is forgotten above, so a reader that re-reads `/text` on hearing this
     * is composed a fresh one. Content only — a tree document's settle is mirrored into the columns
     * below, and those changes are announced as rows.
     */
    const stopAnnouncingDocuments = crdt.onSettled(async ({ containerId, kind }) => {
        if (kind !== "content") {
            return;
        }
        sync.publishDocumentSettled(containerId, kind);
        try {
            await live.containerPush.announceDocument(containerId, kind);
        } catch (error) {
            server.log.error({ err: error, containerId }, "failed to announce a settled document");
        }
    });
    /**
     * A tree document that has gone quiet: whatever a peer moved, trashed or restored in it is written
     * into the columns here, and only here. The server's own structural changes have already written
     * both, so this finds nothing to do for them — which is what makes it safe to run on every settle
     * rather than only on updates that came from somewhere else.
     */
    /**
     * A workflow's graph has gone quiet, so what it subscribes to is re-derived (ADR 0037 item 5).
     *
     * On the settle rather than on every keystroke: the subscription table is a projection of the
     * graph, and a person dragging a trigger node around would otherwise rewrite it sixty times a
     * second. It is also what makes the enable switch take effect everywhere with nothing to press.
     */
    const stopSyncingTriggers = crdt.onSettled(async ({ containerId, kind }) => {
        try {
            await workflows.onSettled(containerId, kind);
        } catch (error) {
            server.log.error({ err: error, containerId }, "failed to re-derive a workflow's triggers");
        }
    });
    const stopMirroringTree = crdt.onSettled(async ({ containerId, kind }) => {
        if (kind !== "tree") {
            return;
        }
        try {
            for (const change of await live.treeService.reconcile(containerId)) {
                core.containerService.announce(change);
            }
        } catch (error) {
            server.log.error({ err: error, containerId }, "failed to mirror a tree document into the columns");
        }
    });
    return { stopForgetting, stopAnnouncingDocuments, stopSyncingTriggers, stopMirroringTree };
}

/**
 * Carries structural and plugin changes to every socket, locally and from the bus. Returns the
 * unsubscribe for the container-change listener.
 */
function wireChangeFanout(
    server: FastifyInstance,
    core: CoreServices,
    live: LiveServices,
    sync: SyncHub,
    workflows: Workflows
): () => void {
    const { containerPush } = live;
    // Structural changes flow from the service to every open socket. Wired here rather than by
    // constructor injection so the service stays usable in tests without a WebSocket in sight.
    const stopAnnouncing = core.containerService.onChange((event) => {
        // **The row, and then the nudge** (ADR 0103).
        //
        // Both, for the reason ADR 0103 gives: the nudge is the plugin API's published contract and
        // carries the word for *what* changed — created, moved, restored — which a row does not. But
        // in this order, and never concurrently. A plugin answers `onChanged` by re-reading the
        // window's copy (ADR 0135), so a nudge that overtakes the row it is about hands every plugin
        // the state from before the change. It did overtake it: sent side by side these two race one
        // ACL resolve against a row read, the nudge won by two to four milliseconds every time, and
        // the chat rail went on showing an unread badge for a room the reader had just opened until
        // the page was reloaded.
        void (async () => {
            try {
                await containerPush.announce(event);
            } catch (error) {
                server.log.error({ err: error, event }, "failed to push a container row");
            }
            // Sent even when the push above failed. A receiver that re-reads and finds nothing new is
            // where this was before the row existed; one that is never told is worse.
            try {
                await sync.announceContainerChange(event);
            } catch (error) {
                server.log.error({ err: error, event }, "failed to announce a container change");
            }
        })();
        // The platform's own workflow triggers (`container.created`, `container.changed`) are raised
        // from the same event every other structural consumer already sees.
        void workflows.onContainerChanged(event).catch((error: unknown) => {
            server.log.error({ err: error, event }, "failed to fire a container trigger");
        });
    });
    // A registry change moves the ground under the container-type map, so the cache is dropped before
    // anyone is told about it — locally here, and on every other instance through the bus below.
    core.pluginRegistry.onChange = (event) => {
        core.containerTypes.invalidate();
        void sync.announcePluginChange(event).catch((error: unknown) => {
            server.log.error({ err: error, event }, "failed to announce a plugin change");
        });
    };
    sync.onPluginChanged = () => core.containerTypes.invalidate();
    // The row push, for a change made on another instance. The local half is wired to
    // `containerService.onChange` below; the bus never delivers to its own publisher, so these two
    // are exactly the two halves and neither doubles the other.
    // The promise is handed back rather than dropped: the hub awaits it and sends its nudge behind
    // the row (ADR 0103), and it owns the failure.
    sync.onContainerChanged = (event) => containerPush.announce(event);
    // And a document that settled on another instance (ADR 0135).
    sync.onDocumentSettled = (containerId, kind) => containerPush.announceDocument(containerId, kind);
    return stopAnnouncing;
}

/** `GET /api/health` (liveness) and `GET /api/health/ready` (readiness, which touches Postgres). */
function registerHealthRoutes(server: FastifyInstance, db: Database, connections: ConnectionRegistry): void {
    server.get(
        "/api/health",
        {
            schema: {
                response: {
                    200: z.object({
                        status: z.literal("ok"),
                        version: z.string(),
                        connections: z.number().int().nonnegative()
                    })
                }
            }
        },
        async () => {
            // A liveness probe, not a readiness probe: it deliberately does not touch Postgres, so a
            // database blip does not cause the orchestrator to restart otherwise-healthy processes.
            return {
                status: "ok" as const,
                version: process.env.npm_package_version ?? "1.0.0",
                connections: connections.size
            };
        }
    );

    server.get(
        "/api/health/ready",
        {
            schema: {
                response: {
                    200: z.object({ status: z.literal("ready") }),
                    503: z.object({ status: z.literal("unavailable"), reason: z.string() })
                }
            }
        },
        async (_request, reply) => {
            try {
                await db.execute("select 1");
                return { status: "ready" as const };
            } catch (error) {
                server.log.error({ err: error }, "readiness probe failed");
                // Automated callers (plugin services, the orchestrator) back off by this rather than
                // by a guess of their own. Short: a database blip is usually over in seconds.
                return reply
                    .status(503)
                    .header("retry-after", "5")
                    .send({ status: "unavailable" as const, reason: "database" });
            }
        }
    );
}

/** Every route module, in registration order, ending with the websocket gateway. */
async function registerRoutes(
    server: FastifyInstance,
    connections: ConnectionRegistry,
    sync: SyncHub,
    agent: AgentServices["agent"],
    live: LiveServices
): Promise<void> {
    await registerAuthRoutes(server);
    await registerContainerRoutes(server);
    // The container operations both transports share (ADR 0138): their HTTP half.
    await registerOperationRoutes(server);
    await registerBlobRoutes(server);
    await registerSearchRoutes(server);
    await registerExportRoutes(server);
    await registerShellRoutes(server);
    await registerPushRoutes(server);
    await registerInstanceRoutes(server);
    await registerStorageRoutes(server);
    await registerTokenRoutes(server);
    await registerReleaseRoutes(server);
    await registerPluginRoutes(server);
    await registerAgentRoutes(server);
    await registerWorkflowRoutes(server);
    await registerWebSocketGateway(server, connections, sync, agent, live.containerPush, live.blobPush);
}

/**
 * Keep every installation in step with the origin it was installed from (`PLUGIN_AUTO_REFRESH_MS`).
 *
 * A plugin's bundle is content-hashed and the hash is part of its manifest, so a rebuild silently
 * invalidates the registration that names it: the shell goes on asking for files the origin has
 * deleted, and every container that plugin draws fails to mount. That was a manual `plugins:sync`
 * — or a button in the settings dialog — and there is nothing in it a human was deciding.
 *
 * Unreferenced, so it can never be the reason a process or a test run refuses to exit. Errors are
 * swallowed inside the sweep, per plugin; the catch here is for the unexpected.
 */
function schedulePluginRefresh(server: FastifyInstance, config: Config, pluginRegistry: PluginRegistry): void {
    if (config.PLUGIN_AUTO_REFRESH_MS > 0) {
        setInterval(() => {
            void pluginRegistry.syncFromOrigins("the periodic origin check").catch((error: unknown) => {
                server.log.error({ err: error }, "failed to re-read plugin manifests");
            });
        }, config.PLUGIN_AUTO_REFRESH_MS).unref();
    }
}
