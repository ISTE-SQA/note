/**
 * `@note/plugin-sdk-server` — what a plugin's **backend service** uses to talk to the platform.
 *
 * Plugins never hold database or object-storage credentials. A service holds a scoped service token,
 * calls the platform's REST API for every read and write, and subscribes to platform events over one
 * WebSocket. It is stateless by construction and may be restarted at any moment.
 *
 * ```ts
 * const service = definePluginService({
 *     baseUrl: process.env.NOTE_URL!,
 *     token: process.env.NOTE_SERVICE_TOKEN!,
 *     onContainerChanged: async (event, client) => {
 *         const container = await client.getContainer(event.containerId);
 *         logger.info(container.title);
 *     }
 * });
 * await service.start();
 * ```
 */
export { bundleBeside } from "./bundle.js";
export { backoffDelay, defaultBackoff, parseRetryAfter, sleep, type BackoffOptions } from "./backoff.js";
// `PluginIdentity` is deliberately not re-exported: it is protocol, and a second export path for a
// wire type is how the two copies eventually disagree. Import it from `@note/protocol`.
export {
    PluginServiceClient,
    defaultRetryPolicy,
    type CreateContainerInput,
    type FetchLike,
    type PluginServiceClientOptions,
    type RetryPolicy
} from "./client.js";
export { jsonbOrder, sameConfig } from "./config-equal.js";
export { PluginApiError, isRetryableStatus } from "./errors.js";
export { BulkJobs, JobAlreadyRunning, type BulkJobOptions, type JobControl } from "./jobs.js";
export {
    PluginEventStream,
    toWebSocketUrl,
    type ContainerChangedMeta,
    type EventStreamState,
    type PluginEventStreamOptions,
    type WebSocketFactory,
    type WebSocketLike
} from "./events.js";
export { WarnOnce, silentLogger, type Logger } from "./logger.js";
export { consoleLogger } from "./console-logger.js";
export {
    assertAllowedHost,
    assertPublicUrl,
    assertSameOrigin,
    isPrivateAddress,
    safePublicFetch,
    type SafeFetchOptions
} from "./outbound.js";
export {
    serveTextProjection,
    toTextAction,
    type ProjectionInput,
    type TextProjectionOptions,
    type TextProjectionService
} from "./projection.js";
export { canonical, courierRetryDelay, courierRetryDelays, sealHolds, sealRequest } from "./sealed.js";
export { waitForToken, type TokenWaitOptions } from "./token.js";
export { serveRpc, type RpcHandler, type RpcHandlers, type RpcServer, type RpcServerOptions } from "./rpc.js";
export {
    escapeSnippet,
    mirrorAction,
    readMirrorInput,
    readSearchInput,
    searchAction,
    snippetAround,
    type UpstreamMirrorInput,
    type UpstreamSearchAnswer,
    type UpstreamSearchInput
} from "./upstream.js";
export { definePluginService, type PluginService, type PluginServiceOptions } from "./service.js";
export { ownedOrUnder } from "./reach.js";
export { changedContainer } from "./changed.js";
export { readUpTo } from "./stream.js";
