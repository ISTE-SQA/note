import { apiErrorSchema, searchQuerySchema, searchResponseSchema } from "@note/protocol";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";

/** The search API (Note.md §3.6, D6). One route: everything else about search is the index. */
export async function registerSearchRoutes(app: FastifyInstance): Promise<void> {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    /**
     * `requireUser`, not `requireUserOrService`, and that is the point of this comment. Every other
     * container route accepts a plugin service token because a plugin backend maintains the
     * containers of its own types (D9) — but search is not scoped to a container the caller already
     * names. It is a query over the whole instance, answered by filtering to what one *user* may
     * read, and a service principal has no such set: it is authorised by container type, so the
     * honest filter for it would be "every container of these types", which is a plugin reading
     * every user's content at once. A plugin that needs its own containers lists them.
     */
    routes.get(
        "/api/search",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["search"],
                querystring: searchQuerySchema,
                response: { 200: searchResponseSchema, 400: apiErrorSchema }
            }
        },
        async (request) => app.searchService.search(request.principal!.userId, request.query)
    );
}
