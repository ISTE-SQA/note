import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Database } from "../db/index.js";
import type { ConnectionRegistry } from "../ws/gateway.js";

/*
 * The health probes: the two routes the orchestrator asks whether to restart this process and
 * whether to send it traffic. A module of their own because they are the only routes `buildApp`
 * registers itself rather than through a route module.
 */

/** `GET /api/health` (liveness) and `GET /api/health/ready` (readiness, which touches Postgres). */
export function registerHealthRoutes(server: FastifyInstance, db: Database, connections: ConnectionRegistry): void {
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
