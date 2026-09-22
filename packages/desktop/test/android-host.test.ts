import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir } from "./harness/tmp.js";

/**
 * The Android app's Node (ADR 0211), driven the way the Kotlin side drives it: a child process, a
 * launch line on stdin, JSON lines back on stdout, and the bridge over HTTP on the origin it serves.
 *
 * No phone is involved, which is the point of testing it here: everything this process does is
 * ordinary Node, and the one thing a phone adds — a different binary — is covered by the pins in
 * `packages/android/scripts/node-runtime.json` rather than by this file.
 */

const entry = join(import.meta.dirname, "..", "src", "android", "main.ts");
const tsx = join(import.meta.dirname, "..", "..", "..", "node_modules", ".bin", "tsx");
const shell = join(import.meta.dirname, "..", "..", "client", "dist");

let child: ChildProcessWithoutNullStreams | undefined;

afterEach(() => {
    child?.kill();
    child = undefined;
});

function host(userData: string) {
    const running = spawn(tsx, [entry], { stdio: ["pipe", "pipe", "pipe"] });
    child = running;
    const messages: Record<string, unknown>[] = [];
    const waiters: { test: (m: Record<string, unknown>) => boolean; resolve: (m: Record<string, unknown>) => void }[] =
        [];
    createInterface({ input: running.stdout }).on("line", (line) => {
        const message = JSON.parse(line) as Record<string, unknown>;
        messages.push(message);
        for (const waiter of [...waiters]) {
            if (waiter.test(message)) {
                waiters.splice(waiters.indexOf(waiter), 1);
                waiter.resolve(message);
            }
        }
    });
    const send = (message: Record<string, unknown>) => running.stdin.write(`${JSON.stringify(message)}\n`);
    const next = (type: string, timeout = 20_000) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
            const seen = messages.find((message) => message.type === type);
            if (seen) {
                messages.splice(messages.indexOf(seen), 1);
                return resolve(seen);
            }
            const timer = setTimeout(() => reject(new Error(`no ${type} within ${timeout} ms`)), timeout);
            waiters.push({
                test: (message) => message.type === type,
                resolve: (message) => {
                    clearTimeout(timer);
                    messages.splice(messages.indexOf(message), 1);
                    resolve(message);
                }
            });
        });
    send({
        userData,
        bundledShell: shell,
        key: randomBytes(32).toString("base64"),
        isPackaged: false,
        version: "0.0.0-test",
        device: "Test phone"
    });
    return { send, next, running };
}

describe("the Android host", () => {
    /** A command that got in ahead of the launch once died on `join(undefined)` (host test 8). */
    it("says what it got when the first line is not a launch", async () => {
        const running = spawn(tsx, [entry], { stdio: ["pipe", "pipe", "pipe"] });
        child = running;
        let stderr = "";
        running.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
        running.stdin.write(`${JSON.stringify({ type: "foreground", value: true })}\n`);
        const code = await new Promise<number | null>((resolve) => running.on("exit", resolve));
        expect(code).toBe(1);
        expect(stderr).toContain('not a launch (a "foreground" command)');
    });

    it("serves the origin, answers the bridge behind the launch secret, and stops in order", async () => {
        const dir = tempDir("android-host");
        const { send, next } = host(dir);
        const ready = await next("ready", 60_000);
        const url = new URL(String(ready.url));
        const secret = url.searchParams.get("__note_desktop")!;
        const base = `http://127.0.0.1:${String(ready.port)}`;
        const call = async (channel: string, payload?: unknown) => {
            const response = await fetch(`${base}/__native/invoke`, {
                method: "POST",
                headers: { "x-note-desktop": secret },
                body: JSON.stringify({ channel, payload })
            });
            return (await response.json()) as Record<string, unknown>;
        };

        // The setting the background job is scheduled by, said at once: no, by default.
        expect(await next("settings")).toMatchObject({ meteredSync: false });

        // A page anywhere else on the phone that finds the port hears nothing.
        const refused = await fetch(`${base}/__native/invoke`, {
            method: "POST",
            body: JSON.stringify({ channel: "info" })
        });
        expect(refused.status).toBe(403);

        expect(await call("info")).toMatchObject({ platform: "android", version: "0.0.0-test" });
        // A call with nothing, as the page's shim makes it: `null` on the wire is "tell me", not a setting.
        expect(await call("offline", null)).toMatchObject({ ok: true, available: true });
        // Nothing the phone cannot do is answered as though it could.
        expect(await call("survival", { action: "snapshot" })).toMatchObject({ ok: false });

        // Metered, as Android says, holds the background copying back — until somebody allows it.
        send({ type: "metered", value: true });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect((await call("offline")).metered).toEqual({ allowed: false, now: true, paused: true });
        expect((await call("offline", { meteredSync: true })).metered).toEqual({
            allowed: true,
            now: true,
            paused: false
        });
        // The network changing says the setting again too; the last word is what the job is scheduled by.
        let said = await next("settings");
        while (said.meteredSync !== true) {
            said = await next("settings");
        }
        expect(said).toMatchObject({ meteredSync: true });

        // A notification the shell announces is drawn by the app, under the notification's own id.
        expect(await call("notify", { id: "n-1", title: "Hello", body: "There" })).toEqual({ shown: true });
        expect(await next("notify")).toMatchObject({ notification: { id: "n-1", title: "Hello", body: "There" } });

        send({ type: "stop" });
        await next("stopped");

        // Written down, so the next launch schedules the job the same way.
        const session = join(dir, "session.json");
        expect(existsSync(session)).toBe(true);
        expect(JSON.parse(readFileSync(session, "utf8"))).toMatchObject({ meteredSync: true });
    }, 90_000);

    it("runs a background pass with no copy to work on, and says so", async () => {
        const { send, next } = host(tempDir("android-pass"));
        await next("ready", 60_000);
        send({ type: "pass", id: "p-1", budgetMs: 10_000 });
        expect(await next("pass-done")).toMatchObject({ id: "p-1", outcome: "no-copy" });
        send({ type: "stop" });
        await next("stopped");
    }, 90_000);
});
