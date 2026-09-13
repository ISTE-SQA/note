import { sql } from "drizzle-orm";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/index.js";
import { identities, users } from "../src/db/schema.js";
import { buildApp, type App } from "../src/http/app.js";

/**
 * A plugin rebuilt while the platform is running reaches everybody connected, with nobody asking
 * (ADR 0102, 0152).
 *
 * There is no refresh button and no refresh route any more, so this is the whole upgrade path and it
 * is tested as one: a real origin whose build changes underneath a real server with its **clock on**,
 * and two real sockets — two open windows — that must each be told. `plugins.integration.test.ts`
 * drives the sweep by hand with the clock off, which proves what a sweep does; only this proves that
 * one happens.
 */

const prefix = `plive-${Date.now()}`;
const password = "test-password-not-secret";
const pluginId = "dev.note.plive";
/** Short, so a tick is a wait of a fraction of a second rather than the default ten. */
const tickMs = 150;

let app: App;
let db: Database;
let close: () => Promise<void>;
let origin: Server;
let originUrl: string;
let port = 0;
const admin = { id: uuidv7(), email: `${prefix}-admin@example.test`, token: "" };
const member = { id: uuidv7(), email: `${prefix}-member@example.test`, token: "" };

/** What the origin's build currently is. A rebuild moves both, as a real one does. */
let build = { version: "aaaaaaaaaaaaaaaa", entry: "/assets/index-Aa1bC2dE.js" };

beforeAll(async () => {
    origin = createServer((request, response) => {
        const path = (request.url ?? "/").split("?")[0];
        if (path === "/plugin.json") {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(
                JSON.stringify({
                    id: pluginId,
                    version: build.version,
                    name: "Live update",
                    frontend: { entry: build.entry, css: [], assets: ["/assets/*"], files: [build.entry] }
                })
            );
            return;
        }
        if (path === build.entry) {
            response.writeHead(200, { "content-type": "text/javascript" });
            response.end(`export default {}; // ${build.version}\n`);
            return;
        }
        response.writeHead(404);
        response.end();
    });
    await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
    originUrl = `http://127.0.0.1:${(origin.address() as AddressInfo).port}`;

    const config = loadConfig({
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        AUTH_SECRET: "test-secret-that-is-long-enough-for-the-checks",
        DATABASE_URL: process.env.DATABASE_URL ?? "postgres://note:note@127.0.0.1:5432/note",
        PLUGIN_BOOTSTRAP_URLS: "",
        // On, which is the point: nothing in this file calls the sweep.
        PLUGIN_AUTO_REFRESH_MS: String(tickMs)
    } as NodeJS.ProcessEnv);
    const owned = createDatabase(config);
    db = owned.db;
    close = owned.close;
    app = await buildApp(config, { db });

    for (const [user, role] of [
        [admin, "admin"],
        [member, "member"]
    ] as const) {
        await db.insert(users).values({
            id: user.id,
            email: user.email,
            displayName: user.email,
            role,
            passwordHash: await hashPassword(password)
        });
        await db.insert(identities).values({ id: uuidv7(), userId: user.id, provider: "local", subject: user.id });
        const login = await app.server.inject({
            method: "POST",
            url: "/api/auth/login",
            payload: { email: user.email, password }
        });
        user.token = login.json().accessToken as string;
    }

    await app.server.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.server.address();
    port = typeof address === "object" && address ? address.port : 0;

    const installed = await app.server.inject({
        method: "POST",
        url: "/api/plugins",
        headers: { authorization: `Bearer ${admin.token}` },
        payload: { url: originUrl }
    });
    expect(installed.statusCode).toBe(201);
});

afterAll(async () => {
    if (db) {
        await db.execute(
            sql`delete from session where user_id in (select id from "user" where email like ${`${prefix}%`})`
        );
        await db.execute(
            sql`delete from identity where user_id in (select id from "user" where email like ${`${prefix}%`})`
        );
        await db.execute(sql`delete from "user" where email like ${`${prefix}%`}`);
        await db.execute(sql`delete from plugin where id = ${pluginId}`);
    }
    await app?.close();
    await close?.();
    await new Promise<void>((resolve) => origin.close(() => resolve()));
});

interface Frame {
    channel: string;
    type: string;
    pluginId?: string;
    change?: string;
    registryVersion?: number;
    pluginRegistryVersion?: number;
}

/** A signed-in window's socket: the frames it has been sent, from `welcome` on. */
async function connect(token: string): Promise<{ frames: Frame[]; close: () => void }> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
    const frames: Frame[] = [];
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("handshake timed out")), 5000);
        socket.addEventListener("error", () => reject(new Error("socket error")));
        socket.addEventListener("open", () => {
            socket.send(
                JSON.stringify({
                    channel: "system",
                    type: "hello",
                    accessToken: token,
                    clientId: `live-${Math.random().toString(36).slice(2, 10)}`
                })
            );
        });
        socket.addEventListener("message", (event: MessageEvent) => {
            if (typeof event.data !== "string") {
                return;
            }
            const frame = JSON.parse(event.data) as Frame;
            frames.push(frame);
            if (frame.type === "welcome") {
                clearTimeout(timer);
                resolve();
            }
        });
    });
    return { frames, close: () => socket.close() };
}

/** Bounded: a broken sweep is a failure with the frames in it, not a hang. */
async function until<T>(get: () => T | undefined, label: string, timeoutMs = 10_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const found = get();
        if (found !== undefined) {
            return found;
        }
        if (Date.now() > deadline) {
            throw new Error(`timed out waiting for ${label}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
}

const ours = (frame: Frame) => frame.type === "pluginChanged" && frame.pluginId === pluginId;

describe("a plugin rebuilt while the platform is running", () => {
    it("says nothing to anybody while the origin has not moved", async () => {
        const window = await connect(member.token);
        try {
            // Several ticks. The clock re-reads the manifest each time and must find nothing to do.
            await new Promise((resolve) => setTimeout(resolve, tickMs * 6));
            expect(window.frames.filter(ours)).toEqual([]);
        } finally {
            window.close();
        }
    });

    it("reaches every connected window, and what they reload is the new build", async () => {
        const first = await connect(member.token);
        const second = await connect(admin.token);
        try {
            const welcomed = first.frames.find((frame) => frame.type === "welcome")!.pluginRegistryVersion ?? 0;
            const previous = build;
            build = { version: "bbbbbbbbbbbbbbbb", entry: "/assets/index-Ff3gH4iJ.js" };

            // Nobody asks. The clock notices, adopts it, and announces it on every socket.
            const toFirst = await until(() => first.frames.find(ours), "the first window to be told");
            const toSecond = await until(() => second.frames.find(ours), "the second window to be told");
            for (const frame of [toFirst, toSecond]) {
                expect(frame.change).toBe("upgraded");
                // Moved, which is all a desktop app's gateway and a service worker compare.
                expect(frame.registryVersion).toBeGreaterThan(welcomed);
            }

            // What a window does with the frame is ask for the listing again — and it names the new entry.
            const runtime = await app.server.inject({
                method: "GET",
                url: "/api/plugins/runtime",
                headers: { authorization: `Bearer ${member.token}` }
            });
            const mine = (runtime.json() as { id: string; version: string; entry: string }[]).find(
                (row) => row.id === pluginId
            )!;
            expect(mine.version).toBe(build.version);
            expect(mine.entry).toBe(`/api/plugins/${pluginId}/assets${build.entry}`);

            // The bundle a desktop copy compares has moved too, and the new file is served.
            const bundles = await app.server.inject({
                method: "GET",
                url: `/api/plugins/bundles?files=${pluginId}`,
                headers: { authorization: `Bearer ${member.token}` }
            });
            const bundle = (bundles.json() as { id: string; files?: string[] }[]).find((row) => row.id === pluginId)!;
            expect(bundle.files).toEqual([`/api/plugins/${pluginId}/assets${build.entry}`]);
            const asset = await app.server.inject({ method: "GET", url: bundle.files![0]! });
            expect(asset.statusCode).toBe(200);
            expect(asset.body).toContain(build.version);
            expect(previous.entry).not.toBe(build.entry);

            // Once. The next ticks find the origin where the last one left it.
            await new Promise((resolve) => setTimeout(resolve, tickMs * 6));
            expect(first.frames.filter(ours)).toHaveLength(1);
            expect(second.frames.filter(ours)).toHaveLength(1);
        } finally {
            first.close();
            second.close();
        }
    });

    /**
     * Two rebuilds inside one second, which a shared package produces every time it changes. The
     * registry version used to be whole seconds, so the second announcement carried the first's
     * number and a desktop app — which keys on that number moving — never heard about it.
     */
    it("gives two rebuilds in quick succession two different registry versions", async () => {
        const window = await connect(member.token);
        try {
            build = { version: "cccccccccccccccc", entry: "/assets/index-Kk5lM6nO.js" };
            await until(() => (window.frames.filter(ours).length >= 1 ? true : undefined), "the first rebuild");
            build = { version: "dddddddddddddddd", entry: "/assets/index-Pp7qR8sT.js" };
            await until(() => (window.frames.filter(ours).length >= 2 ? true : undefined), "the second rebuild");

            const [one, two] = window.frames.filter(ours);
            expect(two!.registryVersion).toBeGreaterThan(one!.registryVersion!);
        } finally {
            window.close();
        }
    });
});
