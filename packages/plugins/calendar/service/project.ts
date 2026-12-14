import type { PluginServiceClient } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";
import { notesUnder, type ExportReader } from "../src/lib/export.js";
import { eventToText, readEvent } from "../src/lib/model.js";

/** What the service reads an event through: the platform client, narrowed to the three calls used. */
export type EventClient = Pick<PluginServiceClient, "getContainer" | "iterateChildren" | "getContainerText">;

/** Every child of a container, as the service lists them — the {@link ExportReader}'s `children`. */
export function childrenOf(client: Pick<PluginServiceClient, "iterateChildren">): ExportReader["children"] {
    return async (containerId) => {
        const all: Container[] = [];
        for await (const child of client.iterateChildren(containerId)) {
            all.push(child);
        }
        return all;
    };
}

/**
 * An event's text projection: what `eventToText` says about it, then its notes.
 *
 * **Only notes filed under the event, and only inside a walk** (14 December review, M1 and M2).
 * `notesId` is a string in the config that anybody who can edit the event can set, and the read of it
 * is composed into a projection the indexer derives at the owner's authority. Read as given, it put
 * any document the owner can read into the event's text. Notes are created as a child of their event
 * (ADR 0021), so the id is resolved among the event's children, as the export does (`notesUnder`).
 * With no ticket the platform did not ask, and the event's own text is the whole answer: a read
 * without one goes out as the service rather than as the reader.
 */
export async function eventProjection(
    client: EventClient,
    containerId: string,
    ticket: string | undefined,
    locale: string
): Promise<string> {
    const container = await client.getContainer(containerId);
    const fields = readEvent(container.config);
    const text = eventToText(container.title, fields, locale);
    if (!fields.notesId || !ticket) {
        return text;
    }
    // The notes are a `document` container of their own since ADR 0021, owned by a plugin this one
    // may not import. Asking the platform is how the two meet: whoever owns `document` answers, and
    // the ticket keeps the whole thing inside one bounded walk.
    const read = notesUnder(
        childrenOf(client),
        async (id) => (await client.getContainerText(id, ticket).catch(() => undefined))?.text ?? ""
    );
    const notes = (await read(fields.notesId, containerId)).trim();
    return notes ? `${text}\n\n${notes}` : text;
}
