import type { FastifyInstance } from "fastify";

/**
 * Registers `routes` in their own encapsulated scope, in which a request body reaches the handler
 * unparsed, as the raw request stream: every content-type parser is removed and a catch-all hands
 * the payload over untouched. The decision reaches the routes registered in it and no other.
 */
export async function registerRawBodyScope(
    app: FastifyInstance,
    routes: (scope: FastifyInstance) => void
): Promise<void> {
    await app.register(async (scope) => {
        // Every parser, not just a catch-all: Fastify ships parsers for JSON and text, and those
        // *consume* the request before the handler runs. A `text/plain` upload would otherwise arrive
        // here already drained — which it did, and the store rejected a zero-byte body while the
        // client believed it had sent a file.
        scope.removeAllContentTypeParsers();
        scope.addContentTypeParser("*", (_request, payload, done) => {
            done(null, payload);
        });

        routes(scope);
    });
}
