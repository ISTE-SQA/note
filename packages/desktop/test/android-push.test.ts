import type { User } from "@note/protocol";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PushRegistration, type PushSession } from "../src/android/push.js";
import { createLogger } from "../src/logger.js";

/**
 * The phone's push registration (ADR 0211) across a sign-out — security review 2026-12-14, M8. The
 * registration used to outlive the session: nothing deleted the device, and the app kept the key and
 * drew every push sealed with it.
 */
const log = createLogger({ level: "error", console: false });
const user = { id: "0193b0a0-0000-7000-8000-000000000001" } as User;

let server: Server;
let base = "";
let heard: { method: string; url: string; authorization: string | undefined }[] = [];
/** Held back until released, to put a sign-out in the middle of a registration. */
let holdRegistration: Promise<void> | undefined;

beforeEach(async () => {
    heard = [];
    holdRegistration = undefined;
    server = createServer((request, response) => {
        void (async () => {
            request.resume();
            await new Promise((resolve) => request.on("end", resolve));
            heard.push({ method: request.method!, url: request.url!, authorization: request.headers.authorization });
            if (request.method === "POST") {
                await holdRegistration;
                response.writeHead(200, { "content-type": "application/json" });
                response.end(
                    JSON.stringify({
                        device: { id: "0193b0a0-0000-7000-8000-0000000000d1" },
                        key: { id: "k1", secret: Buffer.alloc(32, 7).toString("base64") },
                        delivering: true
                    })
                );
                return;
            }
            response.writeHead(204);
            response.end();
        })();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
});

function phone(signedIn: { value: boolean }, bearer: { value: string | undefined }) {
    const told: Record<string, unknown>[] = [];
    const session: PushSession = {
        server: () => base,
        user: () => (signedIn.value ? user : undefined),
        bearer: () => bearer.value,
        networkAllowed: () => true
    };
    const push = new PushRegistration(log, "Test phone", (message) => told.push(message), session);
    push.token = "fcm-1";
    return { push, told };
}

describe("the phone's push registration", () => {
    it("deletes the device and tells the app to forget the key when the session ends", async () => {
        const signedIn = { value: true };
        const bearer: { value: string | undefined } = { value: "access-1" };
        const { push, told } = phone(signedIn, bearer);
        await push.register();
        expect(told.map((message) => message.type)).toEqual(["push-key"]);
        expect(push.status().registered).toBe(true);

        // The socket's token is gone by the time the session ends: the one it registered with is used.
        signedIn.value = false;
        bearer.value = undefined;
        await push.signedOut();
        expect(told.map((message) => message.type)).toEqual(["push-key", "push-forget"]);
        expect(heard.at(-1)).toEqual({
            method: "DELETE",
            url: "/api/push/devices/0193b0a0-0000-7000-8000-0000000000d1",
            authorization: "Bearer access-1"
        });
        expect(push.status().registered).toBe(false);

        // Signed in again in the same process, as the same person: registered again, not skipped.
        signedIn.value = true;
        bearer.value = "access-2";
        await push.register();
        expect(heard.filter((request) => request.method === "POST")).toHaveLength(2);
        expect(told.at(-1)).toMatchObject({ type: "push-key" });
    });

    it("tells the app to forget a key from an earlier launch even when this one never registered", async () => {
        const { push, told } = phone({ value: false }, { value: undefined });
        await push.signedOut();
        expect(told).toEqual([{ type: "push-forget" }]);
        expect(heard).toEqual([]);
    });

    it("does not hand the app a key that arrives after the sign-out it crossed", async () => {
        let release!: () => void;
        holdRegistration = new Promise((resolve) => (release = resolve));
        const { push, told } = phone({ value: true }, { value: "access-1" });
        const registering = push.register();
        while (heard.length === 0) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        await push.signedOut();
        release();
        await registering;
        expect(told).toEqual([{ type: "push-forget" }]);
        expect(push.status().registered).toBe(false);
    });
});
