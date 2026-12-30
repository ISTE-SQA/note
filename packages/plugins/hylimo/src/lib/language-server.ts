import { LSPClient, serverDiagnostics } from "@codemirror/lsp-client";
import type { Text } from "@codemirror/state";
import type { DynamicLanguageServerConfig, RemoteMessage } from "@hylimo/diagram-protocol";
import {
    ConfigNotification,
    DiagramActionNotification,
    PublishDocumentRevealNotification,
    RemoteNotification,
    RemoteRequest,
    SetLanguageServerIdNotification,
    UpdateEditorConfigNotification
} from "@hylimo/diagram-protocol";
import type {
    ApplyWorkspaceEditParams,
    NotificationType,
    Position,
    PublishDiagnosticsParams,
    TextDocumentEdit
} from "vscode-languageserver-protocol";
import { ApplyWorkspaceEditRequest, PublishDiagnosticsNotification } from "vscode-languageserver-protocol";
import { sanitizeHtml } from "./sanitize.js";

/**
 * One language server for the whole page, started the first time a diagram needs it.
 *
 * ### Why one, and why two
 *
 * HyLiMo wants **two** servers and one client. The *primary* holds the documents, answers the editor
 * (completion, formatting, diagnostics) and owns the graphical edit protocol; the *secondary* does
 * nothing but layout diagrams on request. The split is the reason a diagram stays interactive while
 * another one is being laid out: layouting is a synchronous interpreter run, and a primary that did
 * it itself would stop answering keystrokes for the duration. The two never speak to each other
 * directly — every `remote/*` message is relayed by this page, which is what {@link route} does, and
 * is why the secondary needs no address for the primary and vice versa.
 *
 * They are also shared by **every diagram on the page**. A document with four diagrams embedded in
 * it would otherwise hold eight workers, each with its own copy of the interpreter and its own font
 * tables, to render four pictures. The server keys everything by document URI, so sharing costs
 * nothing but the routing in this file.
 *
 * ### On demand
 *
 * Nothing here runs when the plugin loads. Two workers, an interpreter and a WASM font subsetter is
 * a real cost, and the overwhelmingly common page has no diagram on it at all — this plugin is
 * mounted for a *directory listing* that happens to contain one. {@link acquireLanguageServer} is
 * called by a view that is about to show a diagram, and the last view to {@link
 * LanguageServerLease.release} takes the workers down again after a grace period.
 */

/** A JSON-RPC message, in the shape both workers post and expect. */
interface JsonRpcMessage {
    jsonrpc: "2.0";
    id?: number | string;
    method?: string;
    params?: unknown;
    result?: unknown;
    error?: { code: number; message: string; data?: unknown };
}

/**
 * Notifications this page answers itself and must not pass to the LSP client.
 *
 * `@codemirror/lsp-client` logs anything it does not recognise, so a method missing from this set is
 * a console warning per rendered frame of a drag. They are named through the protocol package's own
 * constants rather than as strings, so a method HyLiMo renames does not silently stop being routed.
 */
const routedNotifications: ReadonlySet<string> = new Set([
    DiagramActionNotification.type.method,
    UpdateEditorConfigNotification.type.method,
    PublishDocumentRevealNotification.type.method
]);

/** How long the workers stay up after the last diagram closes. */
const idleShutdownDelay = 60_000;

/**
 * How long the editor waits for an answer from the primary, `initialize` included.
 *
 * `@codemirror/lsp-client` gives up after three seconds, which is meant for a server that is already
 * running. Here the first answer comes after the worker has loaded five megabytes of script and
 * started an interpreter: 1.3 s on an idle machine (measured 2026-12-30), and more than three on a
 * busy one, where the late answer was then dropped and the diagram stayed blank until a reload.
 */
const answerTimeout = 30_000;

/** What a subscriber to one of HyLiMo's notifications is handed. */
type NotificationHandler<P> = (params: P) => void;

/**
 * The part of `Worker` this file uses.
 *
 * Named so that the routing can be exercised without a browser. Every message this class sends and
 * every one it relays goes through a `postMessage`, and the relaying — which request id belongs to
 * whose id space, which notification must not reach the LSP client, what a `workspace/applyEdit`
 * turns into — is the half most likely to break silently and the half a browser test would report
 * as "the diagram did not appear".
 */
export interface MessagePort {
    postMessage(message: unknown): void;
    addEventListener(type: "message", listener: (event: { data: JsonRpcMessage }) => void): void;
    terminate(): void;
}

/** The Hylimo language servers in workers, and the LSP client every open diagram's editor talks to. */
export class HylimoLanguageServer {
    /** The LSP half: completion, diagnostics and formatting for every open diagram's editor. */
    readonly client: LSPClient;

    /**
     * Resolves when the primary server has answered `initialize`, and rejects if it never does.
     *
     * Worth having as a separate promise rather than leaving callers to use `client.initializing`,
     * for two reasons. A view that awaits this can say *why* a diagram is blank — a worker that
     * failed to load is a 404 or a CSP refusal, not a diagram with a syntax error — and attaching a
     * handler here is what stops the rejection being an unhandled one, which is the shape the same
     * failure takes when nobody is looking.
     */
    readonly ready: Promise<void>;

    private readonly primary: MessagePort;
    private readonly secondary: MessagePort;
    /** Subscribers to `routedNotifications`, by method. */
    private readonly handlers = new Map<string, Set<NotificationHandler<never>>>();
    /** Sinks the LSP client registered on its transport. */
    private readonly listeners = new Set<(value: string) => void>();
    /** Requests this page has in flight to a worker, keyed by the id it gave them. */
    private readonly pending = new Map<string, { resolve(value: unknown): void; reject(error: unknown): void }>();
    private nextRequestId = 0;
    private disposed = false;

    constructor(startWorker: () => MessagePort = defaultWorker) {
        this.primary = startWorker();
        this.secondary = startWorker();

        this.primary.addEventListener("message", (event) => {
            void this.fromPrimary(event.data);
        });
        this.secondary.addEventListener("message", (event) => {
            void this.fromSecondary(event.data);
        });

        this.client = new LSPClient({
            timeout: answerTimeout,
            // The completion documentation a HyLiMo server sends is written in the document being
            // edited, which makes it somebody else's Markdown. See `sanitize.ts`.
            sanitizeHTML: sanitizeHtml,
            // Diagnostics only. Completion is registered by the editor itself, because the menu
            // needs both a theme and one edit to what the server answers — see `lib/completion.ts`.
            extensions: [serverDiagnostics()]
        });
        this.ready = this.client.initializing.then(() => undefined);
        // The rejection is reported through `ready`; this is only here so that a caller who does not
        // ask does not get an unhandled rejection instead.
        void this.ready.catch(() => undefined);
        this.client.connect({
            send: (message) => this.primary.postMessage(JSON.parse(message) as JsonRpcMessage),
            subscribe: (handler) => this.listeners.add(handler),
            unsubscribe: (handler) => this.listeners.delete(handler)
        });

        // Everything above this line is symmetric; this is the line that makes one of them the
        // secondary. It replaces its layouting manager with a local one, which announces itself to
        // server 0 — the notification arrives here and is relayed to the primary like any other.
        this.secondary.postMessage({
            jsonrpc: "2.0",
            method: SetLanguageServerIdNotification.type.method,
            params: 1
        } satisfies JsonRpcMessage);
    }

    /**
     * Sends one of HyLiMo's notifications to the primary server.
     *
     * Through the LSP client rather than around it, and the reason is ordering: the client holds
     * every notification until `initialize` has been answered, so a `diagram/open` sent directly
     * would overtake the `textDocument/didOpen` that has to create the document first — and the
     * server's answer to opening a diagram it has never heard of is to throw.
     */
    notify<P>(type: NotificationType<P>, params: P): void {
        this.client.notification(type.method, params);
    }

    /** Subscribes to one of HyLiMo's notifications. Returns the unsubscribe. */
    on<P>(type: NotificationType<P>, handler: NotificationHandler<P>): () => void {
        let handlers = this.handlers.get(type.method);
        if (handlers === undefined) {
            handlers = new Set();
            this.handlers.set(type.method, handlers);
        }
        handlers.add(handler as NotificationHandler<never>);
        return () => {
            handlers.delete(handler as NotificationHandler<never>);
        };
    }

    /**
     * Pushes theme, precision and editor settings to the server that renders with them.
     *
     * The primary only: the secondary is handed the config with every layout request, because a
     * request carries the source *and* the config it is to be rendered under. Sending it separately
     * would be a second copy that can be one notification out of date.
     */
    configure(config: DynamicLanguageServerConfig): void {
        this.notify(ConfigNotification.type, config);
    }

    private async fromPrimary(message: JsonRpcMessage): Promise<void> {
        if (message.method !== undefined && message.id !== undefined) {
            await this.answerPrimary(message);
            return;
        }
        if (message.method !== undefined) {
            if (message.method === RemoteNotification.type.method) {
                this.secondary.postMessage(message);
                return;
            }
            if (routedNotifications.has(message.method)) {
                this.dispatch(message);
                return;
            }
            if (message.method === PublishDiagnosticsNotification.type.method) {
                const params = message.params as PublishDiagnosticsParams;
                const doc = this.client.workspace.getFile(params.uri)?.doc;
                this.toClient(doc === undefined ? message : { ...message, params: clipDiagnostics(doc, params) });
                return;
            }
            this.toClient(message);
            return;
        }
        // A response. Ours are the ones with a string id (`this.send` mints them); the LSP client's
        // are numbers, and handing it a response to a request it never made is a console warning.
        if (typeof message.id === "string" && this.settle(message)) {
            return;
        }
        this.toClient(message);
    }

    /** A request *from* the primary server: a relay to the secondary, or an edit for an editor. */
    private async answerPrimary(message: JsonRpcMessage): Promise<void> {
        if (message.method === RemoteRequest.type.method) {
            try {
                const result = await this.send(this.secondary, RemoteRequest.type.method, message.params);
                this.reply(this.primary, message.id!, result);
            } catch (error) {
                this.replyError(this.primary, message.id!, error);
            }
            return;
        }
        if (message.method === ApplyWorkspaceEditRequest.type.method) {
            const applied = this.applyWorkspaceEdit(message.params as ApplyWorkspaceEditParams);
            this.reply(this.primary, message.id!, { applied });
            return;
        }
        // Anything else is the LSP client's to refuse, which it does with a proper JSON-RPC error.
        this.toClient(message);
    }

    private async fromSecondary(message: JsonRpcMessage): Promise<void> {
        if (message.method === RemoteNotification.type.method) {
            this.primary.postMessage(message);
            return;
        }
        if (message.method === RemoteRequest.type.method && message.id !== undefined) {
            // The secondary does not ask the primary for anything today. It is wired anyway: the
            // alternative to a relay that is never used is a hang the first time one is.
            try {
                const result = await this.send(this.primary, RemoteRequest.type.method, message.params);
                this.reply(this.secondary, message.id, result);
            } catch (error) {
                this.replyError(this.secondary, message.id, error);
            }
            return;
        }
        if (message.method === undefined && typeof message.id === "string") {
            this.settle(message);
        }
    }

    private dispatch(message: JsonRpcMessage): void {
        for (const handler of this.handlers.get(message.method!) ?? []) {
            (handler as NotificationHandler<unknown>)(message.params);
        }
    }

    private toClient(message: JsonRpcMessage): void {
        const text = JSON.stringify(message);
        for (const listener of this.listeners) {
            listener(text);
        }
    }

    /** A request to a worker, on this page's own id space — strings, so it cannot collide. */
    private send(worker: MessagePort, method: string, params: unknown): Promise<RemoteMessage> {
        const id = `note-${this.nextRequestId++}`;
        return new Promise<RemoteMessage>((resolve, reject) => {
            this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
            worker.postMessage({ jsonrpc: "2.0", id, method, params } satisfies JsonRpcMessage);
        });
    }

    private settle(message: JsonRpcMessage): boolean {
        const request = this.pending.get(message.id as string);
        if (request === undefined) {
            return false;
        }
        this.pending.delete(message.id as string);
        if (message.error !== undefined) {
            request.reject(new Error(message.error.message));
        } else {
            request.resolve(message.result);
        }
        return true;
    }

    private reply(worker: MessagePort, id: number | string, result: unknown): void {
        worker.postMessage({ jsonrpc: "2.0", id, result } satisfies JsonRpcMessage);
    }

    private replyError(worker: MessagePort, id: number | string, error: unknown): void {
        worker.postMessage({
            jsonrpc: "2.0",
            id,
            error: { code: -32603, message: error instanceof Error ? error.message : String(error) }
        } satisfies JsonRpcMessage);
    }

    /**
     * A graphical edit, applied to the editor that owns the document.
     *
     * This is the whole of "drag a box and the source changes": the server works out what the text
     * would have to say for the diagram to look like that, and asks the client to write it. Going
     * through `workspace.updateFile` — rather than touching the CRDT — is deliberate, because the
     * editor is the only thing that knows how to turn a change into a Loro operation, an undo step
     * and a selection all at once.
     */
    private applyWorkspaceEdit(params: ApplyWorkspaceEditParams): boolean {
        const changes = params.edit.documentChanges ?? [];
        let applied = false;
        for (const change of changes) {
            if (!("edits" in change)) {
                // A create/rename/delete. This platform has no files for those to mean anything to.
                continue;
            }
            const edit = change as TextDocumentEdit;
            const file = this.client.workspace.getFile(edit.textDocument.uri);
            const doc = file?.getView()?.state.doc;
            if (file === null || doc === undefined) {
                continue;
            }
            this.client.workspace.updateFile(edit.textDocument.uri, {
                changes: edit.edits.map((one) => ({
                    from: offsetOf(doc, one.range.start),
                    to: offsetOf(doc, one.range.end),
                    insert: one.newText
                }))
            });
            applied = true;
        }
        return applied;
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.client.disconnect();
        this.primary.terminate();
        this.secondary.terminate();
        for (const request of this.pending.values()) {
            request.reject(new Error("The HyLiMo language server was shut down"));
        }
        this.pending.clear();
    }
}

/**
 * An LSP position as a document offset, clamped.
 *
 * The server's document is this document as of the last sync, so a position it sends can name a
 * place that is no longer there — a line past the end after somebody else's delete arrived. Clamping
 * turns that into an edit in the wrong place, which the CRDT will settle; throwing would turn it
 * into a dead diagram.
 */
/**
 * Diagnostics, clipped to the document they are about.
 *
 * "To the end of the file" is written in LSP as a position past the end of it, and the specification
 * tells the client to clamp — HyLiMo's parser reports an unexpected end of input as ending at line
 * 2147483647, which is the usual way of saying it. `@codemirror/lsp-client` does not clamp: it asks
 * CodeMirror for line 2147483648, and the `RangeError` takes the **whole notification** with it. So
 * no error was ever underlined, and one exception was thrown per keystroke on a document that does
 * not parse — which is every document while it is being written, and exactly when a person wants to
 * be told where the mistake is.
 *
 * Clipped against the document the client will convert against: the workspace's copy is the synced
 * one, which is the same text `LSPPlugin.syncedDoc` holds, and the client maps whatever has been
 * typed since on top of the offsets this produces.
 */
export function clipDiagnostics(doc: Text, params: PublishDiagnosticsParams): PublishDiagnosticsParams {
    const at = (position: Position): Position => {
        const line = doc.line(Math.min(Math.max(position.line + 1, 1), doc.lines));
        return { line: line.number - 1, character: Math.min(Math.max(position.character, 0), line.length) };
    };
    return {
        ...params,
        diagnostics: params.diagnostics.map((diagnostic) => ({
            ...diagnostic,
            range: { start: at(diagnostic.range.start), end: at(diagnostic.range.end) }
        }))
    };
}

function offsetOf(doc: Text, position: Position): number {
    const number = Math.min(Math.max(position.line + 1, 1), doc.lines);
    const line = doc.line(number);
    return Math.min(line.from + Math.max(position.character, 0), line.to);
}

/**
 * One language server worker.
 *
 * `type: "module"` because the server's import graph is the interpreter, the layout engine and a
 * WASM font subsetter — see `vite.config.ts`, which is what makes the bundler emit a module worker
 * rather than the classic script it defaults to.
 */
function defaultWorker(): MessagePort {
    return new Worker(new URL("./server-worker.ts", import.meta.url), {
        type: "module",
        name: "hylimo-language-server"
    }) as unknown as MessagePort;
}

export interface LanguageServerLease {
    readonly server: HylimoLanguageServer;
    release(): void;
}

/** The page's one server, its users, and the timer that will end it when there are none. */
let shared: { server: HylimoLanguageServer; users: number } | undefined;
let shutdown: ReturnType<typeof setTimeout> | undefined;

/**
 * Starts the language server if it is not running, and counts one more user of it.
 *
 * The grace period matters more than it looks: switching tabs unmounts one diagram view and mounts
 * another within the same frame, and a server that shut down on the way would be a second startup —
 * a fresh interpreter, a fresh WASM instance, a blank pane — for what the person did in one click.
 */
export function acquireLanguageServer(): LanguageServerLease {
    if (shutdown !== undefined) {
        clearTimeout(shutdown);
        shutdown = undefined;
    }
    shared ??= { server: new HylimoLanguageServer(), users: 0 };
    shared.users += 1;
    const lease = shared;
    let released = false;
    return {
        server: lease.server,
        release(): void {
            if (released) {
                return;
            }
            released = true;
            lease.users -= 1;
            if (lease.users > 0 || shared !== lease) {
                return;
            }
            shutdown = setTimeout(() => {
                shutdown = undefined;
                if (shared === lease && lease.users === 0) {
                    shared = undefined;
                    lease.server.dispose();
                }
            }, idleShutdownDelay);
        }
    };
}

let documents = 0;

/**
 * A document URI for one mounted view.
 *
 * Per view rather than per container, because the same diagram can be in a tab and embedded in the
 * page beside it: the server keys documents, diagrams and clients by this string, so two views
 * sharing one would be two canvases claiming one client id. The container id is in it so that
 * anything reading a URI in a log can tell which diagram it was.
 */
export function documentUri(containerId: string): string {
    return `file:///${containerId}/${documents++}.hyl`;
}

/** Whether the page has a language server running. For tests, and for the settings panel to say so. */
export function languageServerRunning(): boolean {
    return shared !== undefined;
}
