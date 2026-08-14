import { lookup, type LookupDeps } from "./sources.js";
import { serveRpc, type Logger } from "@note/plugin-sdk-server";

/**
 * The literature plugin's backend service (D9, §7.10).
 *
 * **The first service that is only an RPC endpoint.** Mail, chat and the wiki all hold a connection
 * to something and mirror it into the tree, so each of them opens the platform's event socket and
 * follows containers. This one owns no state and watches nothing: it exists because a browser plugin
 * cannot fetch `doi.org` (D4's `connect-src 'self'`), and its whole job is to answer "what is this
 * identifier?" while the user waits. No event stream, no poll loop, nothing to reconcile.
 *
 * It still needs the service token, because the platform authenticates *to it* with that token
 * (ADR 0010) and `serveRpc` refuses anything else.
 */

const level = process.env.LOG_LEVEL ?? "info";
const quiet = level === "silent";

const logger: Logger = {
    debug: (message, meta) => !quiet && level === "debug" && console.log(`[literature] ${message}`, meta ?? ""),
    info: (message, meta) => !quiet && console.log(`[literature] ${message}`, meta ?? ""),
    warn: (message, meta) => !quiet && console.warn(`[literature] ${message}`, meta ?? ""),
    error: (message, meta) => !quiet && console.error(`[literature] ${message}`, meta ?? "")
};

const token = process.env.LITERATURE_SERVICE_TOKEN ?? process.env.NOTE_SERVICE_TOKEN ?? "";
const port = Number(process.env.LITERATURE_SERVICE_PORT ?? 4314);

/**
 * Crossref and Open Library both ask callers to say who they are, and give a faster, more reliable
 * pool to those that do. `LITERATURE_CONTACT` is an address an operator can be reached at.
 */
const contact = process.env.LITERATURE_CONTACT ?? "";
const userAgent = `Note/0.1 (literature plugin${contact ? `; mailto:${contact}` : ""})`;

if (!token) {
    logger.error(
        "LITERATURE_SERVICE_TOKEN is not set. Issue one with `npm run plugin:token dev.note.literature` " +
            "and put it in .env as LITERATURE_SERVICE_TOKEN."
    );
    process.exit(1);
}

const deps: LookupDeps = { fetch: globalThis.fetch, userAgent };

const rpc = serveRpc({
    port,
    token,
    logger,
    handlers: {
        /**
         * One action. `query` is whatever was pasted — a DOI, an arXiv id, an ISBN, a URL, or a
         * BibTeX entry that needs no lookup at all — and the answer is always BibTeX text, which the
         * plugin's own parser reads exactly as it reads a paste.
         *
         * A failure comes back as a message the user can act on ("that page names no DOI"), because
         * the alternative is a spinner that stops with nothing said. `serveRpc` turns a thrown error
         * into a 500 and the platform into "the service refused that action", so the message is
         * carried deliberately rather than thrown.
         */
        async lookup(envelope) {
            const payload = (envelope.payload ?? {}) as { query?: unknown };
            const query = typeof payload.query === "string" ? payload.query.trim() : "";
            if (!query) {
                return { ok: false, message: "Nothing to look up." };
            }
            try {
                const result = await lookup(query, deps);
                logger.info(`looked up a ${result.from}`, { user: envelope.userId });
                return { ok: true, ...result };
            } catch (error) {
                const message = error instanceof Error ? error.message : "That could not be looked up.";
                logger.warn(`lookup failed: ${message}`);
                return { ok: false, message };
            }
        }
    }
});

const listening = await rpc.listening;
logger.info(`listening for platform calls on ${listening}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
        void rpc.close().then(() => process.exit(0));
    });
}
