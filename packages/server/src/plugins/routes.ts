import {
    apiErrorSchema,
    permissionAtLeast,
    installPluginRequestSchema,
    pluginBundleSchema,
    pluginIdentitySchema,
    pluginRpcRequestSchema,
    pluginRpcResponseSchema,
    pluginRuntimeSchema,
    pluginSchema,
    pluginServiceTokenSchema,
    updatePluginRequestSchema,
    updatePluginUserSettingsRequestSchema
} from "@note/protocol";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { forbidden } from "../http/errors.js";
import { registerAssetProxy } from "./assets.js";
import { IdempotencyStore } from "./idempotency.js";

/**
 * The registry's REST surface. Everything administrative needs the admin role — installing a plugin
 * is installing code — with two exceptions: `runtime`, which every signed-in user needs in order to
 * load anything at all, and the asset proxy, which is unauthenticated for the reasons set out in
 * `assets.ts`.
 */

/** Plugin ids are reverse-DNS strings, not UUIDs, so `idSchema` is the wrong shape here. */
const paramsSchema = z.object({ id: z.string().min(1).max(200) });

/** What an idempotency record is *for*, so one key cannot answer for two different requests. */
const rpcRoute = "POST /api/plugins/:id/rpc";

export async function registerPluginRoutes(app: FastifyInstance): Promise<void> {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const registry = app.pluginRegistry;
    const idempotency = new IdempotencyStore(app.db, app.log);

    routes.get(
        "/api/plugins/runtime",
        {
            preHandler: app.requireUser,
            schema: { tags: ["plugins"], response: { 200: z.array(pluginRuntimeSchema) } }
        },
        async (request) => registry.runtime(request.principal!.userId)
    );

    /**
     * What each enabled plugin's bundle is made of (ADR 0131). `requireUser`, not `requireAdmin`:
     * this is the route the desktop app's copy asks before deciding whether to look at its files, and
     * it used to ask `GET /api/plugins` — the administrative list — which answered `403` to everybody
     * who is not an administrator. Their copy then held no plugin code at all and the settings panel
     * said it was waiting for a signed-in window, which was true of nothing.
     *
     * It says no more than the asset proxy already serves to anybody who asks: which files a bundle
     * is made of, for bundles the browser downloads unauthenticated by design (§2.3).
     */
    routes.get(
        "/api/plugins/bundles",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["plugins"],
                querystring: z.object({
                    /**
                     * Comma-separated plugin ids whose file lists are wanted. Empty — the ordinary
                     * case — answers fingerprints alone, which is the whole point of asking.
                     */
                    files: z.string().max(4000).optional()
                }),
                response: { 200: z.array(pluginBundleSchema) }
            }
        },
        async (request) =>
            registry.bundles(
                (request.query.files ?? "")
                    .split(",")
                    .map((id) => id.trim())
                    .filter((id) => id.length > 0)
            )
    );

    /**
     * A user's own settings for one plugin. `requireUser`, not `requireAdmin`: these are theirs, and
     * the id in the path is the plugin's, never another person's.
     */
    routes.patch(
        "/api/plugins/:id/user-settings",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["plugins"],
                params: paramsSchema,
                body: updatePluginUserSettingsRequestSchema,
                response: { 200: updatePluginUserSettingsRequestSchema, 404: apiErrorSchema }
            }
        },
        async (request) => ({
            settings: await registry.setUserSettings(
                request.principal!.userId,
                request.params.id,
                request.body.settings
            )
        })
    );

    routes.get(
        "/api/plugins",
        {
            preHandler: app.requireAdmin,
            schema: { tags: ["plugins"], response: { 200: z.array(pluginSchema), 403: apiErrorSchema } }
        },
        async (request) => registry.list(request.principal!.userId)
    );

    routes.post(
        "/api/plugins",
        {
            preHandler: app.requireAdmin,
            schema: {
                tags: ["plugins"],
                body: installPluginRequestSchema,
                response: {
                    201: pluginSchema,
                    400: apiErrorSchema,
                    403: apiErrorSchema,
                    409: apiErrorSchema
                }
            }
        },
        async (request, reply) => {
            const plugin = await registry.install(request.body.url, request.body.enabled);
            return reply.status(201).send(plugin);
        }
    );

    routes.patch(
        "/api/plugins/:id",
        {
            preHandler: app.requireAdmin,
            schema: {
                tags: ["plugins"],
                params: paramsSchema,
                body: updatePluginRequestSchema,
                response: { 200: pluginSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => {
            // Settings first, then the enable flag, so the returned DTO is the final state either way.
            let plugin = await registry.get(request.params.id, request.principal!.userId);
            if (request.body.settings !== undefined) {
                plugin = await registry.setSettings(request.params.id, request.body.settings);
            }
            if (request.body.enabled !== undefined) {
                plugin = await registry.setEnabled(request.params.id, request.body.enabled);
            }
            return plugin;
        }
    );

    routes.post(
        "/api/plugins/:id/refresh",
        {
            preHandler: app.requireAdmin,
            schema: {
                tags: ["plugins"],
                params: paramsSchema,
                response: { 200: pluginSchema, 400: apiErrorSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => registry.refresh(request.params.id)
    );

    routes.delete(
        "/api/plugins/:id",
        {
            preHandler: app.requireAdmin,
            schema: {
                tags: ["plugins"],
                params: paramsSchema,
                response: { 204: z.null(), 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request, reply) => {
            await registry.uninstall(request.params.id);
            return reply.status(204).send(null);
        }
    );

    // --- service tokens (D9) --------------------------------------------------------------------------

    routes.post(
        "/api/plugins/:id/token",
        {
            preHandler: app.requireAdmin,
            schema: {
                tags: ["plugins"],
                params: paramsSchema,
                response: { 201: pluginServiceTokenSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request, reply) => {
            const issued = await registry.issueServiceToken(request.params.id);
            // The one response in the API that carries a secret. Never logged, never stored in plain.
            return reply.status(201).send(issued);
        }
    );

    /** How a plugin service confirms its token works and learns what it is allowed to touch. */
    routes.get(
        "/api/plugins/me",
        {
            preHandler: app.requirePluginService,
            schema: {
                tags: ["plugins"],
                response: { 200: pluginIdentitySchema, 401: apiErrorSchema }
            }
        },
        async (request) => ({
            pluginId: request.service!.pluginId,
            containerTypes: request.service!.containerTypes
        })
    );

    // --- calling a plugin service (ADR 0010) ----------------------------------------------------------

    /**
     * A plugin's frontend asking its own service to do something: send this mail, refresh this folder.
     *
     * Two things happen here and neither belongs to the plugin. The **permission check** — may this
     * user do this to that container — goes through the same guard as every other one; and the
     * **forwarding**, because the browser is held to `connect-src 'self'` (D4) and could not reach the
     * service's origin even if it were trusted to.
     *
     * The plugin id in the path is not taken on faith: the container's own type must belong to that
     * plugin, so a frontend cannot use one plugin's service to act on another's containers.
     */
    routes.post(
        "/api/plugins/:id/rpc",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["plugins"],
                params: paramsSchema,
                body: pluginRpcRequestSchema,
                response: {
                    200: pluginRpcResponseSchema,
                    400: apiErrorSchema,
                    403: apiErrorSchema,
                    404: apiErrorSchema
                }
            }
        },
        async (request) => {
            const userId = request.principal!.userId;
            // A key means "I may have asked this before". Answered from the memo when so, before any
            // permission walk and long before the plugin's service hears about it — the point is that
            // nothing happens a second time, and the cheapest way to guarantee that is to do nothing.
            const idempotencyKey = IdempotencyStore.keyOf(request.headers as Record<string, unknown>);
            if (idempotencyKey) {
                const remembered = await idempotency.recall(userId, idempotencyKey, rpcRoute);
                if (remembered !== undefined) {
                    return remembered as { result?: unknown };
                }
            }
            const row = await app.containerService.row(request.body.containerId);
            const descriptor = await app.containerTypes.describeType(row.type);
            if (descriptor.pluginId !== request.params.id) {
                throw forbidden("That container does not belong to that plugin");
            }
            // What the action needs is the **manifest's** answer, not the caller's. The request may
            // ask for a stricter check than the manifest declares — a plugin frontend narrowing its
            // own call — and it may not ask for a looser one, which is what `permission` in the body
            // used to be: a member with `view` on a mailbox could send `{action: "send",
            // permission: "view"}` and have the platform authorise it, then forward the call over the
            // plugin's own service token. An action the manifest does not declare gets `edit`, so a
            // plugin that adds one without saying what it costs does not get the cheapest answer.
            //
            // A request that says nothing gets the declaration, and that is a fix rather than a
            // detail: the field used to *default* to `edit` in the schema, which meant the answer was
            // `edit` for every call any plugin frontend has ever made — none of them passes it — and
            // no declaration of `view` had any effect outside the agent and the context menu. What it
            // cost is in the field's own comment.
            const declared = descriptor.actions.find((action) => action.id === request.body.action)?.permission;
            const required = declared ?? "edit";
            const asked = request.body.permission;
            const level = asked && permissionAtLeast(asked, required) ? asked : required;
            await app.aclService.require(userId, request.body.containerId, level);
            const result = await registry.callBackend(request.params.id, {
                ...request.body,
                userId,
                containerType: row.type
            });
            const answer = { result };
            if (idempotencyKey) {
                await idempotency.record(userId, idempotencyKey, rpcRoute, answer);
            }
            return answer;
        }
    );

    await registerAssetProxy(app);
}
