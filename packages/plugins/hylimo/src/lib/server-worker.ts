import { LanguageServer } from "@hylimo/language-server";
import type { InitializeResult } from "vscode-languageserver";
import { TextDocumentSyncKind } from "vscode-languageserver";
import { BrowserMessageReader, BrowserMessageWriter, createConnection } from "vscode-languageserver/browser.js";
import { defaultDiagramConfig, defaultEditorConfig, defaultSharedSettings } from "./defaults.js";

/**
 * One HyLiMo language server, in a worker.
 *
 * Two of these run per page (`language-server.ts`), from this one module: HyLiMo's design is that a
 * *primary* server owns the documents and answers the editor, and a *secondary* one does the
 * layouting, which is the expensive half. Which of the two a given worker becomes is decided by the
 * page, after startup, with a `remote/setId` notification — so there is nothing here to configure and
 * nothing to keep in step between two entry points.
 *
 * It runs in a worker rather than on the page because layouting a diagram is a synchronous
 * interpreter run over a script with a step budget in the millions. On the main thread that is a
 * frozen shell for as long as it takes.
 */

const connection = createConnection(new BrowserMessageReader(self), new BrowserMessageWriter(self));

/**
 * The server, told to say out loud that it accepts incremental document changes.
 *
 * HyLiMo's `LanguageServer` advertises only formatting and completion, and syncs documents through
 * `TextDocuments`, which handles both full and incremental changes — the capability was never
 * declared because the clients it was written for (VS Code, `monaco-languageclient`) send changes
 * regardless of what the server said.
 *
 * `@codemirror/lsp-client` is stricter, and correctly so: with no `textDocumentSync` in the
 * initialize result it sends **no `didChange` at all**, which is a diagram that renders the text as
 * it was when the tab opened and then never moves again. Declaring the capability the server already
 * implements is the honest fix; patching the message on the way past would be the same lie told
 * somewhere it could not be read.
 */
class NoteLanguageServer extends LanguageServer {
    protected override onInitialize(): InitializeResult {
        const result = super.onInitialize();
        return {
            ...result,
            capabilities: { ...result.capabilities, textDocumentSync: TextDocumentSyncKind.Incremental }
        };
    }
}

const server = new NoteLanguageServer({
    defaultConfig: {
        diagramConfig: defaultDiagramConfig("dark"),
        settings: defaultSharedSettings,
        editorConfig: defaultEditorConfig
    },
    connection,
    additionalInterpreterModules: [],
    /**
     * The interpreter's step budget for one render. HyLiMo's own editors use this number; a diagram
     * that exceeds it fails with an error in the pane rather than hanging, which is the behaviour a
     * runaway script should have when it is somebody's document rather than somebody's build.
     */
    maxExecutionSteps: 1_000_000
});

server.listen();
