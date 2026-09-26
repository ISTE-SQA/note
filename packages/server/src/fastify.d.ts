import type { TokenScope } from "@note/protocol";
import type { preHandlerHookHandler } from "fastify";
import type { ChatService } from "./agent/chats.js";
import type { LlmProvider } from "./agent/provider.js";
import type { AuthPrincipal, ServicePrincipal } from "./auth/principal.js";
import type { PasskeyService } from "./auth/passkeys.js";
import type { AuthService } from "./auth/service.js";
import type { BlobService } from "./blobs/service.js";
import type { BlobStorage } from "./blobs/storage.js";
import type { Config } from "./config.js";
import type { AclService } from "./containers/acl.js";
import type { DocumentProjection } from "./containers/projection.js";
import type { ApprovalService } from "./agent/approvals.js";
import type { AgentTurns } from "./agent/turns.js";
import type { MemoryStore } from "./agent/memory.js";
import type { TextProjectionService } from "./containers/text.js";
import type { UpstreamSearchService } from "./containers/upstream.js";
import type { InstanceSettingsService } from "./instance/settings.js";
import type { ContainerTypeRegistry } from "./containers/registry.js";
import type { ContentWriter } from "./containers/content.js";
import type { SharingService } from "./containers/sharing.js";
import type { SecretStore } from "./containers/secrets.js";
import type { ContainerService } from "./containers/service.js";
import type { TreeService } from "./containers/tree.js";
import type { TrashService } from "./containers/trash.js";
import type { ContainerPush } from "./ws/containers.js";
import type { NotifyHub } from "./ws/notify.js";
import type { ChangeFeed } from "./containers/changes.js";
import type { CrdtService } from "./crdt/service.js";
import type { Database } from "./db/index.js";
import type { ExportService } from "./exports/service.js";
import type { Jobs } from "./jobs/queue.js";
import type { PluginRegistry } from "./plugins/registry.js";
import type { ReleaseService } from "./releases/service.js";
import type { SearchService } from "./search/service.js";
import type { ApiTokenService, TokenPrincipal } from "./tokens/service.js";
import type { SyncHub } from "./ws/sync.js";
import type { NotificationService } from "./shell/notifications.js";
import type { PushService } from "./push/service.js";
import type { ViewGroupService } from "./shell/view-groups.js";
import type { WorkflowAuthoring } from "./workflows/authoring.js";
import type { Workflows } from "./workflows/index.js";

declare module "fastify" {
    interface FastifyInstance {
        config: Config;
        db: Database;
        authService: AuthService;
        /** Public-key credentials (ADR 0068). Separate from `authService`: a different credential. */
        passkeys: PasskeyService;
        aclService: AclService;
        crdtService: CrdtService;
        containerService: ContainerService;
        /** Who a container is shared with, and the rules about who may change that (ADR 0116). */
        sharing: SharingService;
        treeService: TreeService;
        /** The trash, its listing and the sweep that ends it (ADR 0123). */
        trash: TrashService;
        /** What an account stores, by container type (ADR 0163). */
        storage: StorageService;
        /** What changed since a watermark, over the instance's own clock (ADR 0124). */
        changes: ChangeFeed;
        /** Containers, pushed to open sockets (ADR 0137). */
        containerPush: ContainerPush;
        /** What is pushed to one person rather than to the readers of a container (Note.md §9). */
        notify: NotifyHub;
        containerTypes: ContainerTypeRegistry;
        /** Markdown written into a container by the server itself — the agent, a plugin service (ADR 0010). */
        contentWriter: ContentWriter;
        /** Credentials belonging to configured containers. No route returns one to a browser. */
        secrets: SecretStore;
        documentProjection: DocumentProjection;
        textProjection: TextProjectionService;
        approvals: ApprovalService;
        /** Turns in flight, and the job that carries them (ADR 0049). */
        agentTurns: AgentTurns;
        /** The document the assistant keeps what it was told to remember in (ADR 0050). */
        agentMemory: MemoryStore;
        pluginRegistry: PluginRegistry;
        /** The CRDT fan-out, so a server-side write reaches whoever has the container open. */
        syncHub: SyncHub;
        jobs: Jobs;
        blobStorage: BlobStorage;
        blobService: BlobService;
        searchService: SearchService;
        /** The other search door: what a mirror has and this instance has not fetched (ADR 0062). */
        upstreamSearch: UpstreamSearchService;
        instanceSettings: InstanceSettingsService;
        /** Personal access tokens: minting, listing, revoking and verifying them (ADR 0100). */
        apiTokens: ApiTokenService;
        /** The desktop installers this instance serves, and the feed the app updates from (ADR 0101). */
        releases: ReleaseService;
        exportService: ExportService;
        /** Per-user view groups and their pane layouts (§6.1, §6.3). */
        viewGroups: ViewGroupService;
        notifications: NotificationService;
        push: PushService;
        /** The agent's chats: the message tree behind every `chat` container (§8.1). */
        chats: ChatService;
        /** Whatever answers a turn — LiteLLM in a deployment, the mock provider in development. */
        llmProvider: LlmProvider;
        /** The runner, the subscriptions and the node catalogue (§8.2, ADR 0037). */
        workflows: Workflows;
        /** Writing a graph from a description of one (ADR 0057) — the assistant's door onto a canvas. */
        workflowAuthoring: WorkflowAuthoring;
        /** preHandler: rejects with 401 unless a valid access token is present. */
        requireUser: preHandlerHookHandler;
        /** preHandler: `requireUser` plus an admin role check. */
        requireAdmin: preHandlerHookHandler;
        /** preHandler: rejects with 401 unless a valid plugin service token is present (D9). */
        requirePluginService: preHandlerHookHandler;
        /**
         * preHandler: accepts either an access token or a plugin service token, and populates
         * `principal` or `service` accordingly. For the container routes both a browser and a plugin
         * backend call (D9).
         */
        requireUserOrService: preHandlerHookHandler;
        /**
         * preHandler factory: rejects with 401/403 unless a personal access token carrying `scope`
         * is present. Never sets `principal` — a token is not a session (ADR 0100).
         */
        requireTokenScope: (scope: TokenScope) => preHandlerHookHandler;
    }

    interface FastifyRequest {
        /** Populated by `requireUser` / `requireAdmin`, or by `requireUserOrService` for a user. */
        principal?: AuthPrincipal;
        /**
         * Populated by `requirePluginService`, or by `requireUserOrService` for a service. Never set
         * at the same time as `principal`.
         */
        service?: ServicePrincipal;
        /**
         * Populated by `requireTokenScope`. A personal access token is never a session, so this is
         * set instead of `principal`, never alongside it (ADR 0100).
         */
        token?: TokenPrincipal;
    }
}
