import type { Logger, PluginServiceClient } from "@note/plugin-sdk-server";
import { formatWhen } from "../src/lib/model.js";
import { reminderKey, remindersBetween, type Reminder, type UpcomingSource } from "../src/lib/upcoming.js";

/**
 * Fires `calendar.eventUpcoming` (ADR 0153).
 *
 * ### A poll, not a schedule
 *
 * Once a minute this reads every event of this plugin's own type and asks `remindersBetween` which
 * reminders fell due since the last pass. Keeping a timer per event would need a list of events kept
 * current through the change stream and rebuilt on every restart — which is this same read, plus a
 * second copy of the calendar in memory to go stale. The read is one keyset page per 200 events.
 *
 * ### What it cannot do
 *
 * It does not catch up. A service that was down when a reminder fell due does not send it late on
 * restart, except inside the window {@link maxCatchUpMs} allows — a reminder for a meeting that has
 * already started is noise, and the platform only remembers delivery keys for an hour, so a longer
 * catch-up would risk sending twice.
 *
 * It fires for the event's **owner**, exactly as `container.changed` does: a calendar shared with you
 * does not start your workflows. The platform checks the owner can still read the event before any
 * run starts.
 */

const triggerId = "calendar.eventUpcoming";

/** How far back a pass may reach after a gap. Under the platform's one-hour dedupe window. */
const maxCatchUpMs = 50 * 60_000;

export interface Reminders {
    /** One pass. Answers how many reminders were reported. Exposed for tests and for a first run. */
    tick(): Promise<number>;
    stop(): void;
}

/** Starts the reminder poll (see above), once every `intervalMs`, and answers with what runs or stops it. */
export function startReminders(options: {
    client: PluginServiceClient;
    logger: Logger;
    locale: string;
    intervalMs?: number;
    now?: () => Date;
}): Reminders {
    const interval = options.intervalMs ?? 60_000;
    const now = options.now ?? (() => new Date());
    let last = new Date(now().getTime() - interval);
    let running = false;

    async function tick(): Promise<number> {
        if (running) {
            return 0;
        }
        running = true;
        try {
            const to = now();
            const from = new Date(Math.max(last.getTime(), to.getTime() - maxCatchUpMs));

            const sources = await readSources(options.client);

            const due = remindersBetween(sources, from, to);
            for (const reminder of due) {
                await report(options, reminder);
            }
            // Only once the read worked: a pass that failed leaves its window to the next one.
            last = to;
            if (due.length > 0) {
                options.logger.debug(`reported ${due.length} upcoming event reminder(s)`);
            }
            return due.length;
        } catch (error) {
            options.logger.warn("could not read events for reminders", { error: String(error) });
            return 0;
        } finally {
            running = false;
        }
    }

    const timer = setInterval(() => void tick(), interval);
    timer.unref();
    return { tick, stop: () => clearInterval(timer) };
}

/** Every owned event of this plugin's type, as the sources `remindersBetween` reads. Throws if the read fails. */
async function readSources(client: PluginServiceClient): Promise<UpcomingSource[]> {
    const sources: UpcomingSource[] = [];
    for await (const container of client.iterateByType("calendar-event")) {
        if (container.ownerId) {
            sources.push({
                id: container.id,
                title: container.title,
                ownerId: container.ownerId,
                parentId: container.parentId,
                config: container.config
            });
        }
    }
    return sources;
}

/** Fires the trigger for one due reminder; a failure is logged, never thrown. */
async function report(
    options: { client: PluginServiceClient; logger: Logger; locale: string },
    reminder: Reminder
): Promise<void> {
    const { fields } = reminder;
    try {
        await options.client.fireTrigger({
            triggerId,
            userId: reminder.ownerId,
            containerId: reminder.eventId,
            payload: {
                title: reminder.title,
                when: formatWhen(fields, options.locale),
                start: fields.start,
                end: fields.end,
                allDay: fields.allDay,
                location: fields.location,
                priority: fields.priority,
                before: reminder.lead.id
            },
            dedupeKey: reminderKey(reminder)
        });
    } catch (error) {
        options.logger.warn("could not report an upcoming event", {
            event: reminder.eventId,
            error: String(error)
        });
    }
}
