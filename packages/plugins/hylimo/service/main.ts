import { serveTextProjection, type Logger } from "@note/plugin-sdk-server";
import { LoroDoc } from "loro-crdt";
import { readSource, writeSource } from "../src/lib/source.js";

/**
 * The HyLiMo plugin's backend service (ADR 0036), and it answers two questions.
 *
 * **What does this diagram say?** A `hylimo@1` is one Loro text container called `source`, and
 * nobody but this plugin knows that, so before this the platform's honest answer for a diagram was
 * its title. The projection is the **source**, unrendered, and that is a deliberate choice over the
 * obvious alternative of listing the labels in the picture. A HyLiMo diagram *is* its program: the
 * classes, the operations, the names of the connections and the order of the messages are all in the
 * text, structured, in a language a model reads better than it reads a bag of words scraped off a
 * canvas — and search matching `getItems` in a sequence diagram is search matching what somebody
 * wrote. It also needs no layout engine on the server, which is the difference between a projection
 * that costs a JSON parse and one that costs an interpreter run.
 *
 * **Fill this diagram in.** `hylimo.setSource` is the only door through which anything without a
 * browser writes a diagram, and it exists for the same reason `table.setCells` does: a layout the
 * platform does not own can be read by anything and, until there is a handler like this, written by
 * a page only. The assistant can write SyncScript; without this it could create a diagram and then
 * had no way to put a class in it.
 *
 * It mirrors nothing, watches nothing and holds no connection.
 */

const level = process.env.LOG_LEVEL ?? "info";
const quiet = level === "silent";

const logger: Logger = {
    debug: (message, meta) => !quiet && level === "debug" && console.log(`[hylimo] ${message}`, meta ?? ""),
    info: (message, meta) => !quiet && console.log(`[hylimo] ${message}`, meta ?? ""),
    warn: (message, meta) => !quiet && console.warn(`[hylimo] ${message}`, meta ?? ""),
    error: (message, meta) => !quiet && console.error(`[hylimo] ${message}`, meta ?? "")
};

const service = serveTextProjection({
    pluginId: "dev.note.hylimo",
    env: "HYLIMO",
    defaultPort: 4318,
    logger,
    async project({ containerId, client }) {
        const { snapshot } = await client.getContainerCrdt(containerId);
        if (snapshot.length === 0) {
            return "";
        }
        const doc = new LoroDoc();
        doc.import(snapshot);
        return readSource(doc);
    },
    handlers: {
        /**
         * `hylimo.setSource` — the diagram's program, replaced, from somewhere with no browser.
         *
         * **Read, then write, then send only what changed.** The document is imported from the
         * platform's copy and the update is exported `from` that version, so this is one peer's
         * change and not one peer's whole opinion: somebody with the diagram open watches the source
         * change and the picture redraw, rather than being disconnected from a document that was
         * replaced underneath them.
         *
         * The source is **not** checked for syntax here. It could be — `@hylimo/diagram` runs on a
         * server — but a diagram whose source does not parse is a normal state of a document
         * somebody is halfway through writing, and it is shown as an error in the pane where it can
         * be fixed. Refusing the write would be this service holding an opinion about a language its
         * only job is to store.
         */
        async "hylimo.setSource"(envelope) {
            const payload = (envelope.payload ?? {}) as { source?: unknown };
            if (typeof payload.source !== "string") {
                throw new Error("`source` must be a string containing the diagram's SyncScript");
            }

            const { snapshot } = await service.client.getContainerCrdt(envelope.containerId);
            const doc = new LoroDoc();
            if (snapshot.length > 0) {
                doc.import(snapshot);
            }
            const from = doc.version();
            writeSource(doc, payload.source);

            const update = doc.export({ mode: "update", from });
            const applied = await service.client.writeContainerCrdt(envelope.containerId, update);
            logger.info(`wrote ${envelope.containerId}`, { characters: payload.source.length, bytes: applied });
            return { characters: payload.source.length };
        }
    }
});

const port = await service.rpc.listening;
logger.info(`hylimo projection service listening on ${port}`);
