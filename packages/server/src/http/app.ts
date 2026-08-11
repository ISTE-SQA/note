import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import { LogController, fastify, type FastifyInstance, type FastifyRequest } from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { z } from "zod";
import { authPlugin } from "../auth/plugin.js";
import { registerAuthRoutes } from "../auth/routes.js";
import { AuthService } from "../auth/service.js";
import type { Config } from "../config.js";
import { createDatabase, type Database } from "../db/index.js";
import { loggerOptions } from "../logger.js";
import { ConnectionRegistry, registerWebSocketGateway } from "../ws/gateway.js";
import { registerErrorHandler } from "./error-handler.js";

export interface App {
    server: FastifyInstance;
    connections: ConnectionRegistry;
    close(): Promise<void>;
}

export interface BuildOptions {
    /** Injected by tests so they can run against a transaction-scoped database. */
    db?: Database;
}

export async function buildApp(config: Config, options: BuildOptions = {}): Promise<App> {
    const server = fastify({
        logger: loggerOptions(config),
        // Behind the reverse proxy in production; in development the value is the loopback address
        // either way, so trusting the header costs nothing and keeps rate limiting honest.
        trustProxy: true,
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

    const owned = options.db ? undefined : createDatabase(config);
    const db = options.db ?? owned!.db;

    server.decorate("config", config);
    server.decorate("db", db);
    server.decorate("authService", new AuthService(db, config, server.log));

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

    await server.register(rateLimit, {
        global: false,
        max: 300,
        timeWindow: "1 minute",
        // Rate limits are per account where we know it, per address otherwise. Without this an
        // office behind one NAT shares a single bucket.
        keyGenerator: (request) => request.principal?.userId ?? request.ip
    });

    await server.register(websocket, {
        options: { maxPayload: 8 * 1024 * 1024 }
    });

    await server.register(authPlugin);

    const connections = new ConnectionRegistry();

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
                version: process.env.npm_package_version ?? "0.1.0",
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
                return reply.status(503).send({ status: "unavailable" as const, reason: "database" });
            }
        }
    );

    await registerAuthRoutes(server);
    await registerWebSocketGateway(server, connections);

    return {
        server,
        connections,
        async close() {
            await server.close();
            await owned?.close();
        }
    };
}
