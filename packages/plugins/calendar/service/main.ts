import { serveTextProjection, type Logger, type TextProjectionService } from "@note/plugin-sdk-server";
import { TEXT_CALENDAR, containerExportRequestSchema, exportAction } from "@note/protocol";
import type { Container } from "@note/protocol";
import { eventAsIcs, notesUnder, type ExportReader } from "../src/lib/export.js";
import { eventToText, formatWhen, readEvent } from "../src/lib/model.js";
import { startReminders } from "./reminders.js";

/**
 * The calendar plugin's backend service (ADR 0036).
 *
 * The one plugin in Milestone 9 that deliberately had no backend — a calendar the user owns needs
 * nothing fetched — and it grew one anyway, for the same reason `table` and `excalidraw` did: an
 * event's content is `container.config`, which is a shape only this plugin can read. Before the
 * projection door, "what is on my calendar next week" was answered from a list of titles with no
 * dates attached, which is the wrong half of an appointment.
 *
 * `src/model.ts` is imported directly and can be, because it was written with no imports and no
 * framework — the same functions the three views are built from produce the text here, so what the
 * agent reads is what the event screen shows. Duplicating `formatWhen` in a service would be a
 * calendar that disagrees with itself about what "the 20th to the 22nd" means.
 */

const level = process.env.LOG_LEVEL ?? "info";
const quiet = level === "silent";

const logger: Logger = {
    debug: (message, meta) => !quiet && level === "debug" && console.log(`[calendar] ${message}`, meta ?? ""),
    info: (message, meta) => !quiet && console.log(`[calendar] ${message}`, meta ?? ""),
    warn: (message, meta) => !quiet && console.warn(`[calendar] ${message}`, meta ?? ""),
    error: (message, meta) => !quiet && console.error(`[calendar] ${message}`, meta ?? "")
};

/**
 * Whose locale to format dates in.
 *
 * A projection has no browser to ask, so this is the deployment's answer rather than the reader's,
 * and it is stated out loud rather than defaulted silently to `en-US`: a date written "3/4" means two
 * different days on either side of the Atlantic, and a summary that is off by a month is worse than
 * one that is unfashionably explicit. `CALENDAR_LOCALE` overrides it.
 */
const locale = process.env.CALENDAR_LOCALE ?? "en-GB";

/**
 * Which zone those dates are written in.
 *
 * Set on the process rather than threaded through `formatWhen`, because that function is shared with
 * the three calendar views and there it is right to use the *reader's* zone — a browser knows whose
 * screen it is drawing on. A service does not: it formats for whoever reads the projection later,
 * possibly a language model summarising next week, and "whatever zone this container happens to run
 * in" is a worse answer than a stated one. An event at 09:00 UTC read as 11:00 is the exact failure
 * this projection exists to prevent.
 */
if (process.env.CALENDAR_TIMEZONE) {
    process.env.TZ = process.env.CALENDAR_TIMEZONE;
}

/** How many entries a calendar's own projection lists before it says there are more. */
const maxEntries = 60;

const service: TextProjectionService = serveTextProjection({
    pluginId: "dev.note.calendar",
    env: "CALENDAR",
    defaultPort: 4317,
    logger,
    handlers: {
        /**
         * An event as iCalendar (ADR 0171), written here rather than on a page in the render service's
         * browser. `eventAsIcs` is the page's own function; what this supplies is how a service reads
         * an event's parts — its children through the platform, its notes as their text projection.
         */
        async [exportAction](envelope) {
            const request = containerExportRequestSchema.parse(envelope.payload);
            if (envelope.containerType !== "calendar-event" || request.mimeType !== TEXT_CALENDAR) {
                throw new Error(`the calendar writes events as ${TEXT_CALENDAR}, not ${request.mimeType}`);
            }
            const client = service.client;
            const children: ExportReader["children"] = async (containerId) => {
                const all: Container[] = [];
                for await (const child of client.iterateChildren(containerId)) {
                    all.push(child);
                }
                return all;
            };
            // Only notes filed under the event: this client reads as the service, not as whoever
            // asked for the file, so an id taken from the config as given would read any document.
            const read: ExportReader = {
                children,
                notes: notesUnder(
                    children,
                    async (containerId) =>
                        (await client.getContainerText(containerId).catch(() => undefined))?.text ?? ""
                )
            };
            const container = await client.getContainer(envelope.containerId);
            const ics = await eventAsIcs(container, read, request.requestedBy);
            return { data: Buffer.from(ics, "utf8").toString("base64") };
        }
    },
    async project({ containerId, containerType, ticket, client }) {
        if (containerType === "calendar-event") {
            const container = await client.getContainer(containerId);
            const fields = readEvent(container.config);
            const text = eventToText(container.title, fields, locale);
            if (!fields.notesId) {
                return text;
            }
            // The notes are a `document` container of their own since ADR 0024, owned by a plugin
            // this one may not import (§2.5). Asking the platform is how the two meet: whoever owns
            // `document` answers, this service never learns who that is, and the ticket keeps the
            // whole thing inside one bounded walk.
            const notes = await client.getContainerText(fields.notesId, ticket).catch(() => undefined);
            return notes?.text.trim() ? `${text}\n\n${notes.text.trim()}` : text;
        }

        // A calendar, or a year or month inside one. What it *is* is what is in it, and an entry with
        // no date attached is the half of an appointment nobody needs.
        const lines: string[] = [];
        let after: string | undefined;
        for (let page = 0; page < 4 && lines.length < maxEntries; page += 1) {
            const children = await client.listChildren(containerId, { after, limit: 200 });
            for (const child of children.items) {
                if (lines.length >= maxEntries) {
                    break;
                }
                if (child.type === "calendar-event") {
                    const when = formatWhen(readEvent(child.config), locale);
                    lines.push(`- ${child.title || "Untitled event"}${when ? ` — ${when}` : ""}`);
                } else {
                    lines.push(`- ${child.title || "(untitled)"} [${child.type}]`);
                }
            }
            if (!children.nextCursor) {
                break;
            }
            after = children.nextCursor;
        }
        return lines.length >= maxEntries ? `${lines.join("\n")}\n- […more entries, not listed]` : lines.join("\n");
    }
});

const port = await service.rpc.listening;
logger.info(`calendar projection service listening on ${port}`);

// "Before an event" (ADR 0153): the one thing this service does on its own initiative.
startReminders({ client: service.client, logger, locale });
