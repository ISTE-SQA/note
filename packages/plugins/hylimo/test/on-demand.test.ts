import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireLanguageServer, languageServerRunning } from "../src/lib/language-server.js";

/**
 * "Started on demand" is a claim about a page with no diagram on it, so it is checked from that end:
 * importing the module must start nothing, and the workers must go away again when the last diagram
 * closes. Both are easy to lose — a module-level `new HylimoLanguageServer()` would look identical
 * from inside any component — and neither shows up in a browser except as two workers holding an
 * interpreter each for a directory listing.
 *
 * The workers are stubbed rather than run: what is being tested is the lease, not the server.
 */

const started: unknown[] = [];

class StubWorker {
    constructor() {
        started.push(this);
    }
    postMessage(): void {}
    addEventListener(): void {}
    terminate(): void {}
}

Object.defineProperty(globalThis, "Worker", { value: StubWorker, configurable: true, writable: true });

afterEach(() => {
    vi.useRealTimers();
    started.length = 0;
});

describe("the language server's lifetime", () => {
    it("is not running until something asks for it", () => {
        expect(languageServerRunning()).toBe(false);
        expect(started).toHaveLength(0);
    });

    it("starts once for any number of diagrams", () => {
        const first = acquireLanguageServer();
        const second = acquireLanguageServer();
        expect(first.server).toBe(second.server);
        expect(started).toHaveLength(2); // one primary, one secondary — for both diagrams
        first.release();
        second.release();
    });

    it("stays up while one diagram is still open", () => {
        vi.useFakeTimers();
        const first = acquireLanguageServer();
        const second = acquireLanguageServer();
        first.release();
        vi.advanceTimersByTime(120_000);
        expect(languageServerRunning()).toBe(true);
        second.release();
        vi.advanceTimersByTime(120_000);
        expect(languageServerRunning()).toBe(false);
    });

    it("survives the gap between one diagram closing and the next opening", () => {
        vi.useFakeTimers();
        // Switching tabs unmounts one view and mounts another in the same frame. A server that shut
        // down in between would be a fresh interpreter and a blank pane for what was one click.
        const first = acquireLanguageServer();
        first.release();
        const second = acquireLanguageServer();
        vi.advanceTimersByTime(120_000);
        expect(languageServerRunning()).toBe(true);
        expect(second.server).toBe(first.server);
        second.release();
        vi.advanceTimersByTime(120_000);
        expect(languageServerRunning()).toBe(false);
    });

    it("ignores a second release from the same view", () => {
        vi.useFakeTimers();
        const first = acquireLanguageServer();
        const second = acquireLanguageServer();
        first.release();
        first.release();
        vi.advanceTimersByTime(120_000);
        expect(languageServerRunning()).toBe(true);
        second.release();
        vi.advanceTimersByTime(120_000);
        expect(languageServerRunning()).toBe(false);
    });

    it("starts a fresh one after a shutdown", () => {
        vi.useFakeTimers();
        const first = acquireLanguageServer();
        first.release();
        vi.advanceTimersByTime(120_000);
        expect(languageServerRunning()).toBe(false);

        const second = acquireLanguageServer();
        expect(second.server).not.toBe(first.server);
        expect(languageServerRunning()).toBe(true);
        second.release();
    });
});
