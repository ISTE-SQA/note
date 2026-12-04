import { createServer, type Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { LocalOrigin, launchHeader, type RunningOrigin } from "../src/origin.js";
import { Session } from "../src/session.js";
import { ShellSource } from "../src/shell-source.js";
import { loadKey } from "../src/store/crypto.js";
import { LocalStore } from "../src/store/store.js";
import { Outbox } from "../src/store/outbox.js";
import { Courier } from "../src/sync/courier.js";
import { tempDir } from "./harness/tmp.js";

/**
 * The outbox (ADR 0042): pressing Send with no network.
 *
 * The behaviour being pinned is the whole of what a person is promised — that the message is written
 * down, that it goes out on its own when there is a network, that it goes out **once**, and that a
 * refusal is shown rather than retried for ever.
 */

const log = createLogger({ level: "error", console: false });
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8").replace(/^enc:/, "")
};

/** The registry the shell fetched while there was a server, with the plugin's own declaration in it. */
const registry = JSON.stringify([
    { id: "dev.note.mail", deferrable: ["send", "sendInvitation"] },
    { id: "dev.note.document", deferrable: [] }
]);

let dir: string;
let session: Session;
let store: LocalStore;
let outbox: Outbox;
let origin: LocalOrigin;
let running: RunningOrigin;
let courier: Courier;
let upstream: Server | undefined;
/** Every RPC the stand-in platform received, so a test can count sends rather than infer them. */
let calls: { key: string | undefined; body: string }[] = [];
let answer = 200;
/** Every DELETE the stand-in platform received, by path. */
let deletes: string[] = [];

async function startServer(port: number): Promise<void> {
    calls = [];
    deletes = [];
    upstream = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
            if (request.url?.endsWith("/rpc")) {
                calls.push({
                    key: request.headers["idempotency-key"] as string | undefined,
                    body: Buffer.concat(chunks).toString("utf8")
                });
                response.writeHead(answer, { "content-type": "application/json" });
                response.end(
                    answer === 200
                        ? JSON.stringify({ result: { sent: true } })
                        : JSON.stringify({ error: { code: "not_found", message: "That room is gone." } })
                );
                return;
            }
            if (request.method === "DELETE") {
                deletes.push(request.url ?? "");
                response.writeHead(answer, { "content-type": "application/json" });
                response.end(
                    answer === 200
                        ? "{}"
                        : JSON.stringify({ error: { code: "not_found", message: "No such container" } })
                );
                return;
            }
            response.writeHead(200, { "content-type": "application/json" });
            response.end("{}");
        });
    });
    await new Promise<void>((resolve) => upstream!.listen(port, "127.0.0.1", resolve));
}

async function reservePort(): Promise<number> {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const address = probe.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
}

beforeEach(async () => {
    answer = 200;
    dir = tempDir("note-outbox-");
    mkdirSync(join(dir, "bundled"), { recursive: true });
    writeFileSync(join(dir, "bundled", "index.html"), "<!doctype html>");

    session = new Session(join(dir, "session.json"), box, log);
    const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
    store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
    // As if the shell had fetched it while there was a server, which is the only way it gets here.
    store.put("/api/plugins", { status: 200, contentType: "application/json", body: Buffer.from(registry) });

    outbox = new Outbox(join(dir, "outbox.sqlite"), sealer, log);
    courier = new Courier({ session, outbox, log, token: () => "a-token", store });
    const shell = new ShellSource({ bundled: join(dir, "bundled"), cacheRoot: join(dir, "cache"), session, log });
    origin = new LocalOrigin({
        session,
        shell,
        log,
        store,
        outbox: {
            queue: outbox,
            deferrable: (pluginId, action) => {
                const plugins = JSON.parse(registry) as { id: string; deferrable: string[] }[];
                return plugins.find((plugin) => plugin.id === pluginId)?.deferrable.includes(action) ?? false;
            }
        }
    });
    running = await origin.start();
});

afterEach(async () => {
    courier.stop();
    await origin?.stop();
    outbox?.close();
    store?.close();
    await new Promise<void>((resolve) => (upstream ? upstream.close(() => resolve()) : resolve()));
    upstream = undefined;
});

const rpc = (pluginId: string, body: unknown): Promise<Response> =>
    fetch(`http://127.0.0.1:${running.port}/api/plugins/${pluginId}/rpc`, {
        method: "POST",
        headers: { [launchHeader]: running.secret, "content-type": "application/json" },
        body: JSON.stringify(body)
    });

describe("pressing send with no network", () => {
    it("writes it down and says it is waiting, not that it failed", async () => {
        session.setServerUrl("http://127.0.0.1:1");

        const response = await rpc("dev.note.mail", {
            containerId: "01a0-account",
            action: "send",
            payload: { to: "someone@example.test" }
        });

        // 202, not 200: it has been accepted and has not happened.
        expect(response.status).toBe(202);
        expect(await response.json()).toMatchObject({ result: { queued: true } });
        expect(outbox.count()).toEqual({ waiting: 1, failed: 0 });
    });

    /**
     * The narrow rule from the ADR: an action is deferrable when doing it in an hour is the same act.
     * Reading is not, and neither is anything the plugin did not declare — which is most things.
     */
    it("refuses to queue anything the plugin did not say could wait", async () => {
        session.setServerUrl("http://127.0.0.1:1");

        const response = await rpc("dev.note.mail", { containerId: "01a0-folder", action: "refresh" });
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ code: "offline" });
        expect(outbox.count().waiting).toBe(0);
    });

    it("queues nothing at all for a plugin with no deferrable actions", async () => {
        session.setServerUrl("http://127.0.0.1:1");

        const response = await rpc("dev.note.document", { containerId: "01a0-doc", action: "send" });
        expect(response.status).toBe(503);
    });

    it("goes straight to the server when there is one, and queues nothing", async () => {
        const port = await reservePort();
        await startServer(port);
        session.setServerUrl(`http://127.0.0.1:${port}`);

        const response = await rpc("dev.note.mail", { containerId: "01a0-account", action: "send" });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ result: { sent: true } });
        expect(outbox.count().waiting).toBe(0);
        expect(calls).toHaveLength(1);
    });
});

describe("when there is a network again", () => {
    it("sends what was waiting, with the key it was queued with", async () => {
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        await rpc("dev.note.mail", { containerId: "01a0-account", action: "send", payload: { to: "x@y.test" } });
        expect(outbox.count().waiting).toBe(1);

        await startServer(port);
        await courier.drain();

        expect(calls).toHaveLength(1);
        expect(calls[0]?.key).toBeTruthy();
        expect(JSON.parse(calls[0]!.body)).toMatchObject({ action: "send", payload: { to: "x@y.test" } });
        expect(outbox.count()).toEqual({ waiting: 0, failed: 0 });
    });

    /**
     * The same key every time, which is what makes `Idempotency-Key` on the platform worth having: a
     * retry after an answer was lost is answered from the memo rather than sent again.
     */
    it("keeps one key across attempts, so a retry is a retry and not a second send", async () => {
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        await rpc("dev.note.mail", { containerId: "01a0-account", action: "send" });
        const queued = outbox.pending()[0]!;

        // A first attempt with nothing listening: nothing sent, nothing failed, key unchanged.
        await courier.drain();
        expect(outbox.pending()[0]?.key).toBe(queued.key);

        await startServer(port);
        await courier.drain();
        expect(calls[0]?.key).toBe(queued.key);
    });

    it("stops and shows a refusal rather than trying for ever", async () => {
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        await rpc("dev.note.mail", { containerId: "01a0-room", action: "send" });

        answer = 404;
        await startServer(port);
        await courier.drain();

        expect(outbox.count()).toEqual({ waiting: 0, failed: 1 });
        expect(outbox.all()[0]?.failure).toBe("That room is gone.");

        // And it is not tried again on the next sweep.
        await courier.drain();
        expect(calls).toHaveLength(1);
    });

    /**
     * A delete queued offline for something that went meanwhile — a RocketChat draft its service
     * deleted once the message was sent. The 404 is the delete's own end, not a refusal: it used to
     * sit in "Waiting to send" as "The server answered 404." for good.
     */
    it("counts a 404 on a delete as done, since the thing is gone", async () => {
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        outbox.add({
            method: "DELETE",
            path: "/api/containers/01a0-draft",
            payload: null,
            label: "Delete Draft message",
            containerId: "01a0-draft"
        });

        answer = 404;
        await startServer(port);
        await courier.drain();

        expect(deletes).toEqual(["/api/containers/01a0-draft"]);
        expect(outbox.count()).toEqual({ waiting: 0, failed: 0 });
    });

    it("keeps the order it was written in, per container", async () => {
        const port = await reservePort();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        for (const body of ["first", "second", "third"]) {
            await rpc("dev.note.mail", { containerId: "01a0-room", action: "send", payload: { body } });
        }

        await startServer(port);
        await courier.drain();

        expect(calls.map((call) => (JSON.parse(call.body) as { payload: { body: string } }).payload.body)).toEqual([
            "first",
            "second",
            "third"
        ]);
    });
});

/**
 * What the queue tells the window it is holding.
 *
 * The panel under "Waiting to send" is a promise being kept — somebody pressed Send with no network
 * and was told it would go — and until 2026-09-06 every line of it began with `undefined`. The label
 * was in the table the whole time; the main process sent the raw row, and the shell's type named a
 * field that has never existed. This is the shape the window is actually given.
 */
/**
 * A queue belongs to the instance it was written for (audit L16). `main.ts` empties it when the app is
 * pointed at a different server, because the courier posts what is waiting to whichever server is
 * configured when it drains — which would be this machine sending somebody's message to a room on an
 * instance it was never written for.
 */
describe("a queue the server changed under", () => {
    it("is emptied, and nothing that was waiting is sent to the next server", async () => {
        const port = await reservePort();
        session.setServerUrl("http://127.0.0.1:1");
        await rpc("dev.note.mail", { containerId: "01a0-account", action: "send", payload: { to: "x@y.test" } });
        await rpc("dev.note.mail", { containerId: "01a0-account", action: "send", payload: { to: "z@y.test" } });
        expect(outbox.count().waiting).toBe(2);

        // What `note:configure` does on a change of server, with the new server up and answering.
        outbox.clear();
        session.setServerUrl(`http://127.0.0.1:${port}`);
        await startServer(port);
        await courier.drain();

        expect(calls).toHaveLength(0);
        expect(outbox.all()).toEqual([]);
        expect(outbox.count()).toEqual({ waiting: 0, failed: 0 });
    });
});

describe("what the window is told is waiting", () => {
    it("carries the label somebody would read, and the call it will make", async () => {
        session.setServerUrl("http://127.0.0.1:1");
        await rpc("dev.note.mail", {
            containerId: "01a0-account",
            action: "send",
            payload: { to: "someone@example.test" }
        });

        const [item] = outbox.visible();
        expect(item?.label).toBe("Message");
        expect(item?.method).toBe("POST");
        expect(item?.path).toContain("dev.note.mail");
        expect(item?.state).toBe("waiting");
        expect(item?.containerId).toBe("01a0-account");

        // And not the body it is holding: the payload is somebody's message, nothing in the panel
        // reads it, and a queue of them is a copy of that content in a second process for no reason.
        expect(item).not.toHaveProperty("payload");
        expect(item).not.toHaveProperty("key");
    });
});
