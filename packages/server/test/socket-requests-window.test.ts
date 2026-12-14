import type { ServerMessage } from "@note/protocol";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import { describe, expect, it, vi } from "vitest";
import type { AuthPrincipal } from "../src/auth/principal.js";
import { SocketRequests } from "../src/ws/requests.js";

/**
 * Answers waiting for the socket's window are bounded (security review 2026-12-14, M7).
 *
 * The window paces what is sent; a finished answer that waits for it holds its whole body. The
 * in-flight cap used to count only running operations, so a peer that stopped acknowledging could
 * have any number of finished answers queued on one socket. The slot is now held until the answer
 * has gone, and past a ceiling of queued answer text nothing new is admitted.
 */

const bodyChars = { next: 70 * 1024 };

vi.mock("../src/http/operations.js", () => ({
    // Every operation is the same fake read: an answer of `bodyChars.next` characters.
    operations: new Proxy(
        {},
        {
            get: () => ({
                responses: {},
                run: async () => ({ status: 200, body: { text: "x".repeat(bodyChars.next) } })
            })
        }
    )
}));

/** A socket that is open and never answers a ping, so the window never reopens. */
function silentSocket(): WebSocket & { readyState: number } {
    return { readyState: 1, OPEN: 1, bufferedAmount: 0, on: () => undefined, ping: () => undefined } as never;
}

function harness() {
    const sent: ServerMessage[] = [];
    const socket = silentSocket();
    const requests = new SocketRequests(
        { config: {} } as FastifyInstance,
        { socket, send: (message) => sent.push(message) },
        () => ({ userId: "01a00000-0000-7000-8000-00000000d0w1" }) as AuthPrincipal,
        { info: () => undefined, error: () => undefined } as unknown as FastifyBaseLogger,
        { readsPerMinute: 100_000, writesPerMinute: 100_000 }
    );
    let at = 0;
    const ask = (): string => {
        const id = `call-${String((at += 1)).padStart(4, "0")}`;
        void requests.run({ channel: "system", type: "request", id, op: "container", params: { id } });
        return id;
    };
    const refusal = (id: string) =>
        sent.find((frame) => frame.type === "error" && frame.replyTo === id) as
            | Extract<ServerMessage, { type: "error" }>
            | undefined;
    const close = () => {
        socket.readyState = 3;
        requests.forget();
    };
    const pieces = () => sent.filter((frame) => frame.type === "responsePart").length;
    return { ask, refusal, close, pieces };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("answers waiting for the socket's window", () => {
    it("keep their call's slot until they have gone", async () => {
        bodyChars.next = 70 * 1024;
        const { ask, refusal, close, pieces } = harness();
        try {
            // Every call is admitted while all of them are running; once they have finished, four
            // first pieces fill the window (256 KiB) and every answer waits for it.
            for (let n = 0; n < 64; n += 1) {
                ask();
            }
            await settle();
            expect(pieces()).toBe(4);
            const over = ask();
            await settle();
            expect(refusal(over)?.code).toBe("busy");
        } finally {
            close();
        }
    });

    it("refuse a new call once the text they hold passes the ceiling", async () => {
        bodyChars.next = 17 * 1024 * 1024;
        const { ask, refusal, close } = harness();
        try {
            ask();
            await settle();
            const over = ask();
            await settle();
            expect(refusal(over)?.code).toBe("busy");
        } finally {
            close();
        }
    });
});
