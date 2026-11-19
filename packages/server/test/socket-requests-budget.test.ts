import type { ServerMessage } from "@note/protocol";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import { describe, expect, it } from "vitest";
import type { AuthPrincipal } from "../src/auth/principal.js";
import { SocketRequests } from "../src/ws/requests.js";

/**
 * A call past the account's budget is refused before anything runs, and the refusal says when to ask
 * again — the socket's form of HTTP's `429` with `x-ratelimit-reset`, which the desktop copy's walk
 * waits out (ADR 0138).
 */
describe("the socket's budget", () => {
    it("refuses past it with an error frame that says when the window turns over", async () => {
        const sent: ServerMessage[] = [];
        const socket = { readyState: 1, OPEN: 1 } as unknown as WebSocket;
        const requests = new SocketRequests(
            // Nothing past the budget check may touch the app: a refused call runs nothing.
            {} as FastifyInstance,
            { socket, send: (message) => sent.push(message) },
            () => ({ userId: "01a00000-0000-7000-8000-00000000b0d9" }) as AuthPrincipal,
            { info: () => undefined, error: () => undefined } as unknown as FastifyBaseLogger,
            { readsPerMinute: 0, writesPerMinute: 0 }
        );

        await requests.run({
            channel: "system",
            type: "request",
            id: "over-budget",
            op: "containerFirstCopy",
            query: { limit: "10" }
        });

        expect(sent).toHaveLength(1);
        const refusal = sent[0] as Extract<ServerMessage, { type: "error" }>;
        expect(refusal.type).toBe("error");
        expect(refusal.code).toBe("rate_limited");
        expect(refusal.replyTo).toBe("over-budget");
        expect(refusal.rate).toEqual({ limit: 0, remaining: 0, resetSeconds: 60 });
    });
});
