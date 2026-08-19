import { serveTextProjection, type Logger } from "@note/plugin-sdk-server";
import { LoroDoc } from "loro-crdt";

/**
 * The drawing plugin's backend service, and it does one thing (ADR 0036): say what is written on a
 * canvas.
 *
 * **A drawing is not text, and this does not pretend otherwise.** What it returns is the labels — the
 * text elements, the frame names, the link targets — in reading order, and nothing about the shapes,
 * the arrows or the layout. That is a real limitation and stating it is the point: the useful thing a
 * diagram contributes to a search index or an answer is the words on it, and a sentence invented
 * about "three rectangles connected by arrows" would be a description of the file format rather than
 * of the drawing.
 *
 * Excalidraw's own `elements` map is the store (`src/scene.ts`), one entry per element keyed by id,
 * and z-order is the fractional `index` string that every element since 0.17 carries.
 */

const level = process.env.LOG_LEVEL ?? "info";
const quiet = level === "silent";

const logger: Logger = {
    debug: (message, meta) => !quiet && level === "debug" && console.log(`[drawing] ${message}`, meta ?? ""),
    info: (message, meta) => !quiet && console.log(`[drawing] ${message}`, meta ?? ""),
    warn: (message, meta) => !quiet && console.warn(`[drawing] ${message}`, meta ?? ""),
    error: (message, meta) => !quiet && console.error(`[drawing] ${message}`, meta ?? "")
};

interface StoredElement {
    index?: string;
    isDeleted?: boolean;
    type?: string;
    text?: string;
    name?: string;
    link?: string | null;
}

/**
 * The labels, in z-order.
 *
 * Z-order rather than position, because it is what the document actually stores: a fractional index
 * that sorts as a plain string. Reading order on a canvas is a question with no answer — there are no
 * lines and no columns — and drawing order is at least the order somebody made them in.
 */
function labels(elements: Record<string, StoredElement>): string {
    const live = Object.values(elements).filter((element) => !element.isDeleted);
    live.sort((a, b) => (a.index ?? "").localeCompare(b.index ?? ""));

    const lines: string[] = [];
    for (const element of live) {
        const text = (element.text ?? "").trim();
        if (text) {
            lines.push(text);
            continue;
        }
        // A frame is a titled region of the canvas — the closest thing a drawing has to a heading.
        if (element.type === "frame" && element.name?.trim()) {
            lines.push(`## ${element.name.trim()}`);
            continue;
        }
        if (element.link) {
            lines.push(element.link);
        }
    }
    return lines.join("\n");
}

const service = serveTextProjection({
    pluginId: "dev.note.excalidraw",
    env: "DRAWING",
    defaultPort: 4316,
    logger,
    async project({ containerId, client }) {
        const { snapshot } = await client.getContainerCrdt(containerId);
        if (snapshot.length === 0) {
            return "";
        }
        const doc = new LoroDoc();
        doc.import(snapshot);
        const elements = doc.getMap("elements").toJSON() as Record<string, StoredElement>;
        return labels(elements);
    }
});

const port = await service.rpc.listening;
logger.info(`drawing projection service listening on ${port}`);
