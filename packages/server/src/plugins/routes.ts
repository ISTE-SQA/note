import {
    apiErrorSchema,
    installPluginRequestSchema,
    pluginBundleSchema,
    pluginIdentitySchema,
    pluginRuntimeSchema,
    pluginSchema,
    pluginServiceTokenSchema,
    updatePluginRequestSchema,
    updatePluginUserSettingsRequestSchema
} from "@note/protocol";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { registerAssetProxy } from "./assets.js";

/**
 * The registry's REST surface. Everything administrative needs the admin role — installing a plugin
 * is installing code — with two exceptions: `runtime`, which every signed-in user needs in order to
 * load anything at all, and the asset proxy, which is unauthenticated for the reasons set out in
 * `assets.ts`.
 */

/** Plugin ids are reverse-DNS strings, not UUIDs, so `idSchema` is the wrong shape here. */
const paramsSchema = z.object({ id: z.string().min(1).max(200) });

/**
 * Registers the registry's routes — what every user needs, the administrator's, the service-token
 * ones — and then the asset proxy, in that order.
 */
export async function registerPluginRoutes(app: FastifyInstance): Promise<void> {
    registerUserPluginRoutes(app);
    registerUserSettingsRoute(app);
    registerPluginInstallRoutes(app);
    registerPluginConfigureRoutes(app);
    registerServiceTokenRoutes(app);

    // Calling a plugin service (`POST /api/plugins/:id/rpc`, ADR 0010) is a container operation and is
    // registered with the others from `http/operations.ts`, which both transports share (ADR 0138).

    await registerAssetProxy(app);
}

/** What a signed-in user needs to load plugins: the runtime list and bundle fingerprints. */
function registerUserPluginRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const registry = app.pluginRegistry;

    routes.get(
        "/api/plugins/runtime",
        {
            preHandler: app.requireUser,
            schema: { tags: ["plugins"], response: { 200: z.array(pluginRuntimeSchema) } }
        },
        async (request) => registry.runtime(request.principal!.userId)
    );

    /**
     * What each enabled plugin's bundle is made of (ADR 0102). `requireUser`, not `requireAdmin`:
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
}

/** `PATCH /api/plugins/:id/user-settings`: a signed-in user's own settings for one plugin. */
function registerUserSettingsRoute(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const registry = app.pluginRegistry;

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
        async (request) => {
            const settings = await registry.setUserSettings(
                request.principal!.userId,
                request.params.id,
                request.body.settings
            );
            // `userSettings` is part of the registry's answer to this person, and only to them.
            app.notify.readChanged(request.principal!.userId, "plugins");
            return { settings };
        }
    );
}

/** Listing and installing plugins — administrators only. */
function registerPluginInstallRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const registry = app.pluginRegistry;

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
}

/** Configuring and uninstalling a plugin — administrators only. */
function registerPluginConfigureRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const registry = app.pluginRegistry;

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
}

// --- service tokens (D9) --------------------------------------------------------------------------

/** Issuing a plugin's service token, and the service asking who it is. */
function registerServiceTokenRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const registry = app.pluginRegistry;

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
}
