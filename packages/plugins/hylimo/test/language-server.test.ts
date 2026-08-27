import { beforeEach, describe, expect, it } from "vitest";
import {
    ConfigNotification,
    DiagramActionNotification,
    RemoteNotification,
    RemoteRequest,
    SetLanguageServerIdNotification
} from "@hylimo/diagram-protocol";
import { HylimoLanguageServer, documentUri, type MessagePort } from "../src/lib/language-server.js";
import { defaultDiagramConfig, defaultEditorConfig, defaultSharedSettings } from "../src/lib/defaults.js";

/**
 * The relay.
 *
 * Two language servers that never address each other, one LSP client that must not see the traffic
 * between them, and two id spaces that must not collide. None of it is visible in a browser except
 * as "the diagram does not appear", so it is exercised here against a pair of fake workers — the
 * class takes the factory for exactly this reason.
 */

interface FakeWorker extends MessagePort {
    /** Everything the page has sent this worker. */
    readonly sent: Record<string, unknown>[];
    /** Delivers a message as if the worker had sent it. */
    receive(message: Record<string, unknown>): void;
    terminated: boolean;
}

function fakeWorker(): FakeWorker {
    const listeners: ((event: { data: never }) => void)[] = [];
    return {
        sent: [],
        terminated: false,
        postMessage(message: unknown): void {
            this.sent.push(message as Record<string, unknown>);
        },
        addEventListener(_type: "message", listener: (event: { data: never }) => void): void {
            listeners.push(listener);
        },
        receive(message: Record<string, unknown>): void {
            for (const listener of listeners) {
                listener({ data: message as never });
            }
        },
        terminate(): void {
            this.terminated = true;
        }
    };
}

/** The pair the class made, in the order it made them: primary first. */
function start(): { server: HylimoLanguageServer; primary: FakeWorker; secondary: FakeWorker } {
    const workers: FakeWorker[] = [];
    const server = new HylimoLanguageServer(() => {
        const worker = fakeWorker();
        workers.push(worker);
        return worker;
    });
    return { server, primary: workers[0]!, secondary: workers[1]! };
}

/** Answers the `initialize` the client sends on connect, so notifications stop being queued. */
async function initialize(primary: FakeWorker): Promise<void> {
    const request = primary.sent.find((message) => message.method === "initialize");
    expect(request).toBeDefined();
    primary.receive({
        jsonrpc: "2.0",
        id: request!.id,
        result: { capabilities: { textDocumentSync: 2 } }
    });
    // `LSPClient.notification` chains on the initialize promise, so anything sent before this
    // resolves lands a microtask later.
    await Promise.resolve();
    await Promise.resolve();
}

describe("the shared language server", () => {
    let started: ReturnType<typeof start>;

    beforeEach(() => {
        started = start();
    });

    it("starts exactly two servers and makes one of them the secondary", () => {
        const { primary, secondary } = started;
        expect(primary).not.toBe(secondary);
        expect(secondary.sent).toContainEqual({
            jsonrpc: "2.0",
            method: SetLanguageServerIdNotification.type.method,
            params: 1
        });
        // The primary is never told an id: it is server 0 by construction.
        expect(primary.sent.some((message) => message.method === SetLanguageServerIdNotification.type.method)).toBe(
            false
        );
    });

    it("initializes the LSP connection against the primary", () => {
        expect(started.primary.sent.some((message) => message.method === "initialize")).toBe(true);
    });

    it("relays the secondary's registration to the primary", () => {
        const { primary, secondary } = started;
        const registration = {
            jsonrpc: "2.0",
            method: RemoteNotification.type.method,
            params: { from: 1, to: 0, payload: { type: "registerRemoteLanguageServer" } }
        };
        secondary.receive(registration);
        expect(primary.sent).toContainEqual(registration);
    });

    it("relays a layout request to the secondary and its answer back, under the original id", async () => {
        const { primary, secondary } = started;
        primary.receive({
            jsonrpc: "2.0",
            id: 17,
            method: RemoteRequest.type.method,
            params: { from: 0, to: 1, payload: { type: "requestUpdateDiagram", id: "a" } }
        });

        const relayed = secondary.sent.find((message) => message.method === RemoteRequest.type.method);
        expect(relayed).toBeDefined();
        // The page's own id space is strings; the client's is numbers. A relay that reused the
        // primary's id would collide with a request the LSP client had in flight.
        expect(typeof relayed!.id).toBe("string");
        expect(relayed!.id).not.toBe(17);

        secondary.receive({ jsonrpc: "2.0", id: relayed!.id, result: { payload: { type: "replyUpdateDiagram" } } });
        await Promise.resolve();
        await Promise.resolve();

        expect(primary.sent).toContainEqual({
            jsonrpc: "2.0",
            id: 17,
            result: { payload: { type: "replyUpdateDiagram" } }
        });
    });

    it("keeps HyLiMo's own notifications away from the LSP client and hands them to subscribers", () => {
        const { server, primary } = started;
        const seen: unknown[] = [];
        server.on(DiagramActionNotification.type, (message) => seen.push(message));

        const action = { clientId: "file:///a/0.hyl", action: { kind: "setModel" } };
        primary.receive({ jsonrpc: "2.0", method: DiagramActionNotification.type.method, params: action });

        expect(seen).toEqual([action]);
        // The client answers an unknown *request* with a JSON-RPC error and logs an unknown
        // notification; either would be one line of console noise per rendered frame of a drag.
        expect(primary.sent.some((message) => message.error !== undefined)).toBe(false);
    });

    it("stops handing a notification to a handler that unsubscribed", () => {
        const { server, primary } = started;
        const seen: unknown[] = [];
        const stop = server.on(DiagramActionNotification.type, (message) => seen.push(message));
        stop();
        primary.receive({ jsonrpc: "2.0", method: DiagramActionNotification.type.method, params: { clientId: "x" } });
        expect(seen).toEqual([]);
    });

    it("sends the config to the primary, after initialization", async () => {
        const { server, primary } = started;
        server.configure({
            diagramConfig: defaultDiagramConfig("dark"),
            settings: defaultSharedSettings,
            editorConfig: defaultEditorConfig
        });
        await initialize(primary);
        const config = primary.sent.find((message) => message.method === ConfigNotification.type.method);
        expect(config).toBeDefined();
        expect((config!.params as { diagramConfig: { theme: string } }).diagramConfig.theme).toBe("dark");
    });

    it("answers a workspace edit for a document no editor holds without throwing", () => {
        const { primary } = started;
        primary.receive({
            jsonrpc: "2.0",
            id: 4,
            method: "workspace/applyEdit",
            params: {
                edit: {
                    documentChanges: [
                        {
                            textDocument: { uri: "file:///gone/0.hyl", version: 1 },
                            edits: [
                                {
                                    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                                    newText: "x"
                                }
                            ]
                        }
                    ]
                }
            }
        });
        // `applied: false` rather than an error: the document is not open here, which is a fact
        // about this page and not a failure of the request.
        expect(primary.sent).toContainEqual({ jsonrpc: "2.0", id: 4, result: { applied: false } });
    });

    it("terminates both workers when disposed", () => {
        const { server, primary, secondary } = started;
        server.dispose();
        expect(primary.terminated).toBe(true);
        expect(secondary.terminated).toBe(true);
    });
});

describe("document URIs", () => {
    it("are unique per view, so two views of one diagram do not collide", () => {
        const first = documentUri("container-a");
        const second = documentUri("container-a");
        expect(first).not.toBe(second);
        expect(first).toContain("container-a");
    });
});
