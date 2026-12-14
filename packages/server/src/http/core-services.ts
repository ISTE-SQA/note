import type { FastifyInstance } from "fastify";
import { ChatService } from "../agent/chats.js";
import { LiteLlmProvider } from "../agent/litellm.js";
import { MockProvider } from "../agent/mock.js";
import type { LlmProvider } from "../agent/provider.js";
import { ApprovalService } from "../agent/approvals.js";
import { PasskeyService } from "../auth/passkeys.js";
import { AuthService } from "../auth/service.js";
import { BlobService } from "../blobs/service.js";
import { BlobStorage } from "../blobs/storage.js";
import type { Config } from "../config.js";
import { AclService } from "../containers/acl.js";
import { SecretBox } from "../crypto/secretbox.js";
import { DocumentProjection } from "../containers/projection.js";
import { TextProjectionService } from "../containers/text.js";
import { UpstreamSearchService } from "../containers/upstream.js";
import { ContainerTypeRegistry } from "../containers/registry.js";
import { SharingService } from "../containers/sharing.js";
import { ContainerService } from "../containers/service.js";
import { SecretStore } from "../containers/secrets.js";
import { CrdtService } from "../crdt/service.js";
import type { Database } from "../db/index.js";
import { ExportService } from "../exports/service.js";
import { BullJobs, type Jobs } from "../jobs/queue.js";
import { PluginBundleCopy } from "../plugins/bundle-copy.js";
import { PluginRegistry } from "../plugins/registry.js";
import { ReleaseService } from "../releases/service.js";
import { ApiTokenService } from "../tokens/service.js";
import { SearchService } from "../search/service.js";
import { NotificationService } from "../shell/notifications.js";
import { switchOffCopy } from "../workflows/enablers.js";
import type { Workflows } from "../workflows/index.js";
import { InstanceSettingsService } from "../instance/settings.js";
import { FcmTransport, serviceAccount } from "../push/fcm.js";
import { PushService } from "../push/service.js";
import { ViewGroupService } from "../shell/view-groups.js";
import type { SyncHub } from "../ws/sync.js";

/*
 * The core services: everything `buildApp` constructs before the first HTTP plugin is registered —
 * storage, containers and their ACL, plugins, jobs and blobs; what reads a container's body; and
 * accounts with the conversation half of the agent — and their publication on the instance. A
 * module of its own because none of it needs the sync hub, which is the line `buildApp` draws.
 */

/**
 * The two services some constructors need a reference to before they can exist.
 *
 * The sync hub needs the websocket plugin and the workflow service needs the sync hub's content
 * writer, so both are built long after the services whose closures name them. Those closures run per
 * request, after `buildApp` has filled this in; nothing reads it during construction.
 */
export interface LateBound {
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
export type CoreServices = DataServices & ReadServices & IdentityServices;

/** The storage-facing services: CRDT, containers and their ACL, plugins, jobs and blobs. */
export async function buildDataServices(server: FastifyInstance, config: Config, db: Database) {
    const crdt = new CrdtService(db, server.log);
    const containerTypes = new ContainerTypeRegistry(db, server.log);
    const acl = new AclService(db, containerTypes, server.log);
    const secretStore = new SecretStore(db, config);
    const containerService = new ContainerService(db, acl, containerTypes, server.log, secretStore);
    // What a copied container's content is: the source's documents, exported whole and imported into
    // the new container's. Wired here rather than injected, so the container service keeps knowing
    // nothing about the CRDT service (and the CRDT service nothing about containment).
    // A copied workflow arrives switched off (security review 2026-12-14 M12): a copy of somebody's
    // enabled graph is not a person turning it on.
    containerService.onCopyContent(async (fromId, toId) => {
        for (const kind of ["content", "tree"] as const) {
            const snapshot = await crdt.exportFrom(fromId, kind, undefined);
            if (snapshot.length > 0) {
                await crdt.applyUpdate(toId, kind, snapshot, "server");
            }
        }
        await switchOffCopy(db, crdt, toId);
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
    pluginRegistry.bundleCopy = new PluginBundleCopy(storage, pluginRegistry, server.log);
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
export function buildReadServices(
    server: FastifyInstance,
    config: Config,
    db: Database,
    data: DataServices,
    late: LateBound
) {
    const { acl, blobService, containerService, containerTypes, pluginRegistry, jobs } = data;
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
    // A destroying delete cascades the notifications about it away; this is who it tells (2026-12-14).
    containerService.attachNotifications(notificationService);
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
export function buildIdentityServices(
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
export function decorateCoreServices(server: FastifyInstance, config: Config, db: Database, core: CoreServices): void {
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
