import { readSource, sourceToText, toBibtex } from "../src/lib/model.js";
import { attachPdf } from "./attach.js";
import { lookup, searchByTitle, type LookupDeps } from "./sources.js";
import { TEXT_BIBTEX, containerExportRequestSchema, exportAction, type PluginRpcEnvelope } from "@note/protocol";
import { PluginServiceClient, serveRpc, toTextAction, type Logger } from "@note/plugin-sdk-server";

/**
 * The literature plugin's backend service (D9, §7.10).
 *
 * **The service that is only an RPC endpoint.** Mail, chat and the wiki all hold a connection to
 * something and mirror it into the tree, so each of them opens the platform's event socket and
 * follows containers. This one owns no state and watches nothing: it exists because a browser plugin
 * cannot fetch `doi.org` (D4's `connect-src 'self'`), and its whole job is to answer "what is this
 * identifier?" while the user waits. No event stream, no poll loop, nothing to reconcile.
 *
 * It does write, though — `attachPdf` puts a file container under a source — so it holds a platform
 * client as well as answering on the RPC port. A client without an event stream is the whole of the
 * difference between this and a mirror.
 *
 * It still needs the service token, because the platform authenticates *to it* with that token
 * (ADR 0010), `serveRpc` refuses anything else, and the same token is what the client authenticates
 * *with* on the way back.
 */

const level = process.env.LOG_LEVEL ?? "info";
const quiet = level === "silent";

const logger: Logger = {
    debug: (message, meta) => !quiet && level === "debug" && console.log(`[literature] ${message}`, meta ?? ""),
    info: (message, meta) => !quiet && console.log(`[literature] ${message}`, meta ?? ""),
    warn: (message, meta) => !quiet && console.warn(`[literature] ${message}`, meta ?? ""),
    error: (message, meta) => !quiet && console.error(`[literature] ${message}`, meta ?? "")
};

const baseUrl = process.env.NOTE_URL ?? "http://127.0.0.1:8080";
const token = process.env.LITERATURE_SERVICE_TOKEN ?? process.env.NOTE_SERVICE_TOKEN ?? "";
const port = Number(process.env.LITERATURE_SERVICE_PORT ?? 4314);
/**
 * The largest paper this will fetch by itself.
 *
 * Most are under ten; a thesis with plates in it can be a hundred, and pulling that down because
 * somebody pasted an identifier is a surprise rather than a service. Past the bound the source keeps
 * its link and says so, and the file can still be dropped on the view by hand.
 */
const maxPdfBytes = Number(process.env.LITERATURE_MAX_PDF_MB ?? 64) * 1_000_000;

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
const client = new PluginServiceClient({ baseUrl, token, pluginId: "dev.note.literature", logger });

const rpc = serveRpc({
    port,
    token,
    logger,
    handlers: {
        /**
         * A source's text (ADR 0036): the citation, the abstract, and then what the reader wrote
         * about it — the same three parts, in the same order, as the browser plugin's own `toText`.
         *
         * It exists twice because it has to: the browser copy is what an embed and an export render,
         * and this one is what the *server* can reach. `model.ts` is shared between them, so the two
         * cannot drift on what a citation looks like; what is duplicated is only the reading of the
         * comment, which is a container away in one case and an HTTP call away in the other.
         */
        [toTextAction]: async (envelope: PluginRpcEnvelope) => {
            const payload = (envelope.payload ?? {}) as { ticket?: string };
            const container = await client.getContainer(envelope.containerId);
            const source = readSource(container.config, container.title);
            const record = sourceToText(source, container.title);
            if (!source.commentId) {
                return { text: record };
            }
            // The comment is a `document` owned by another plugin (§2.5). The platform is the only
            // way to ask for it, and the ticket is what keeps the whole read inside one bounded walk.
            const comment = await client
                .getContainerText(source.commentId, payload.ticket)
                .then((answer) => answer.text)
                .catch(() => "");
            return { text: comment.trim() ? `${record}\n\nComment:\n${comment.trim()}` : record };
        },
        /**
         * A source as BibTeX (ADR 0006) — the `toBibtex` the page's `toExportBytes` calls, from the
         * container's own config, with no browser in between.
         */
        [exportAction]: async (envelope: PluginRpcEnvelope) => {
            const request = containerExportRequestSchema.parse(envelope.payload);
            if (envelope.containerType !== "literature" || request.mimeType !== TEXT_BIBTEX) {
                throw new Error(`literature writes a source as ${TEXT_BIBTEX}, not ${request.mimeType}`);
            }
            const container = await client.getContainer(envelope.containerId);
            const bibtex = toBibtex(readSource(container.config, container.title), container.title);
            return { data: Buffer.from(bibtex, "utf8").toString("base64") };
        },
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
        },

        /**
         * Papers whose title looks like this (ADR 0073).
         *
         * The other half of "paste anything": you remember a paper by its name, and until this
         * existed the answer to a title was "that is not a DOI". Crossref and PubMed are asked at
         * once and the answer is candidates rather than records — picking one runs `lookup` on its
         * identifier, which lands the publisher's own BibTeX exactly as pasting the DOI would have.
         *
         * A failure is an empty list with a message, like `lookup`: a search box that turns red is
         * worse than one that says it found nothing.
         */
        async searchSources(envelope) {
            const payload = (envelope.payload ?? {}) as { query?: unknown; limit?: unknown };
            const query = typeof payload.query === "string" ? payload.query.trim() : "";
            const limit = typeof payload.limit === "number" ? Math.min(Math.max(payload.limit, 1), 20) : 8;
            if (query.length < 3) {
                return { ok: true, hits: [] };
            }
            try {
                const hits = await searchByTitle(query, deps, limit);
                logger.info(`searched for “${query}”: ${hits.length} hits`, { user: envelope.userId });
                return { ok: true, hits };
            } catch (error) {
                const message = error instanceof Error ? error.message : "That search could not be made.";
                logger.warn(`search failed: ${message}`);
                return { ok: false, hits: [], message };
            }
        },

        /**
         * Fetches the paper a lookup pointed at and files it under the source.
         *
         * The address comes from the browser, which got it from `lookup` a moment earlier — so it is
         * checked here rather than trusted: `downloadPdf` goes through the same DNS-and-redirect
         * guard as a pasted URL, and answers that are not PDFs are refused. The alternative, keeping
         * the address in the service between two calls, would be state in the one service that has
         * none.
         *
         * Failure is a message, not a 500. A citation with no PDF under it is a normal outcome —
         * paywalls, sign-in walls, a publisher that answers `403` to anything without a browser — and
         * the record the user asked for has already been filled in by the time this runs.
         */
        async attachPdf(envelope) {
            const payload = (envelope.payload ?? {}) as { url?: unknown; filename?: unknown };
            const url = typeof payload.url === "string" ? payload.url.trim() : "";
            const filename = typeof payload.filename === "string" ? payload.filename : "paper.pdf";
            if (!url) {
                return { ok: false, message: "No PDF was named for this source." };
            }
            if (envelope.containerType !== "literature") {
                // The platform would refuse the child anyway — `file` names the six types it may be
                // created in (ADR 0010) — but refusing here says which end was wrong.
                return { ok: false, message: "A PDF can only be attached to a literature source." };
            }
            try {
                const result = await attachPdf(envelope.containerId, url, filename, {
                    client,
                    lookup: deps,
                    logger,
                    maxBytes: maxPdfBytes
                });
                return { ok: true, ...result };
            } catch (error) {
                const message = error instanceof Error ? error.message : "The PDF could not be fetched.";
                logger.warn(`could not attach a PDF: ${message}`, { containerId: envelope.containerId });
                return { ok: false, message };
            }
        },

        /**
         * The same thing, asked for from the source's own menu.
         *
         * An import fetches the paper as it goes; this is for every source that predates that, was
         * typed in by hand, or was imported on a day the publisher was down. It re-runs the lookup
         * from what the record already says — the arXiv id first, then the page it links to — because
         * a stored address would be a fourth copy of something the citation already holds.
         */
        async fetchPdf(envelope) {
            try {
                const container = await client.getContainer(envelope.containerId);
                const fields = ((container.config as { fields?: Record<string, string> } | null)?.fields ??
                    {}) as Record<string, string>;
                const query = fields.eprint ? `arXiv:${fields.eprint}` : (fields.url ?? "");
                if (!query) {
                    return { ok: false, message: "This source names no arXiv id and no page to look at." };
                }

                const found = await lookup(query, deps);
                if (!found.pdfUrl) {
                    return { ok: false, message: "Nothing there says where the PDF is." };
                }
                const result = await attachPdf(envelope.containerId, found.pdfUrl, found.pdfName ?? "paper.pdf", {
                    client,
                    lookup: deps,
                    logger,
                    maxBytes: maxPdfBytes
                });
                return { ok: true, ...result };
            } catch (error) {
                const message = error instanceof Error ? error.message : "The PDF could not be fetched.";
                logger.warn(`could not fetch a PDF: ${message}`, { containerId: envelope.containerId });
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
