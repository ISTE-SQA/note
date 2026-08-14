import CalendarExport from "./CalendarExport.vue";
import CalendarView from "./CalendarView.vue";
import EventEmbed from "./EventEmbed.vue";
import EventExport from "./EventExport.vue";
import EventView from "./EventView.vue";
import { calendarToText, eventType, loadEntries, toEntry } from "./events.js";
import { findEventInText, looksLikeIcs, parseIcs, type ParsedEvent } from "./ics.js";
import {
    defaultFields,
    eventConfig,
    eventToText,
    formatWhen,
    isDateOnly,
    readEvent,
    type EventFields
} from "./model.js";
import "./style.css";
import { createEventArgs, manifest, readInvitationArgs } from "../manifest.js";
import type { ContainerContext, ContainerTypeImpl, NotePlugin } from "@note/plugin-api";
import type { RenderMode } from "@note/protocol";
import type { Component } from "vue";

/**
 * The calendar plugin (`Note.md` §7.9).
 *
 * Two types: a `calendar`, which is where entries live and what the three views draw, and a
 * `calendar-event`, which is one entry. Everything else in the platform reaches an event through
 * the capability below rather than through this module — mail does, the agent will (M10), and a
 * workflow will after that.
 */

const calendar: ContainerTypeImpl = {
    type: "calendar",

    render(): Component {
        // One component for all three modes; it reads `ctx.mode` and draws an agenda when embedded.
        return CalendarView;
    },

    async toText(ctx) {
        const { entries } = await loadEntries(ctx.containers, ctx.containerId);
        return calendarToText(
            ctx.container.value.title,
            entries,
            ctx.platform.locale,
            new Date(),
            (entry) =>
                `- ${entry.title} — ${formatWhen(entry.fields, ctx.platform.locale)}` +
                (entry.fields.location ? ` — ${entry.fields.location}` : "")
        );
    },

    async toExportable(): Promise<Component> {
        return CalendarExport;
    },

    capabilities: [
        {
            name: "calendar.createEvent",
            description:
                "Creates an event in a calendar. Names the calendar with `calendarId`, or runs against " +
                "the calendar the call was made from.",
            argsSchema: createEventArgs,

            /**
             * §2.5's example, implemented: `mail→calendar` and `agent→calendar` are the same call.
             *
             * The platform has already opened a context for whatever container the caller named, and
             * checked that this user may read it — that is the ACL check, and there is no second one
             * here (see `client/src/lib/capabilities.ts`). What is left for the provider is the part
             * only it knows: whether that container is a calendar at all.
             *
             * The caller is a *plugin*, not a person, so a bad argument here is a bug in that plugin
             * and is reported as an error it can print. The one thing that is not an error is a
             * missing `end`: an invitation with a start and no end is the commonest thing a mail
             * carries, and an hour is what every other calendar assumes.
             */
            async invoke(args, ctx): Promise<{ containerId: string }> {
                const input = (args ?? {}) as Record<string, unknown>;
                const calendarId = typeof input.calendarId === "string" ? input.calendarId : ctx.containerId;

                if (calendarId === ctx.containerId && ctx.container.value.type !== "calendar") {
                    throw new Error("calendar.createEvent needs a calendar: pass { calendarId } or call it from one.");
                }

                const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : "Event";
                const start = typeof input.start === "string" ? input.start : "";
                if (!start) {
                    throw new Error("calendar.createEvent needs a start.");
                }

                const allDay = input.allDay === true || (isDateOnly(start) && input.allDay !== false);
                const fields: EventFields = readEvent(
                    {
                        start,
                        end: typeof input.end === "string" ? input.end : "",
                        allDay,
                        location: typeof input.location === "string" ? input.location : "",
                        notes: typeof input.notes === "string" ? input.notes : "",
                        source: typeof input.source === "string" ? input.source : null
                    },
                    new Date()
                );

                const container = await ctx.containers.create({
                    type: eventType,
                    parentId: calendarId,
                    title,
                    config: eventConfig(fields)
                });
                return { containerId: container.id };
            }
        },
        {
            name: "calendar.readInvitation",
            description:
                "Reads iCalendar text, or finds a date written in prose, and answers with the events " +
                "it found. Creates nothing.",
            argsSchema: readInvitationArgs,

            /**
             * The reading half of the mail pairing (§7.6): "an invite/date detected in a mail".
             *
             * It creates nothing on purpose. What a mail plugin wants is to *offer* — a bar above the
             * message saying what it thinks this is, with a button — and a capability that wrote an
             * event as a side effect of reading a message would put an appointment in somebody's
             * calendar for every newsletter with a date in it.
             */
            async invoke(args, ctx): Promise<{ events: (ParsedEvent & { label: string })[] }> {
                const input = (args ?? {}) as { ics?: unknown; text?: unknown };
                const events: ParsedEvent[] = [];

                if (typeof input.ics === "string" && looksLikeIcs(input.ics)) {
                    events.push(...parseIcs(input.ics));
                }
                // Prose is only read when the invitation itself said nothing: an `.ics` is what the
                // sender meant, and a date in the covering note is a worse copy of it.
                if (events.length === 0 && typeof input.text === "string") {
                    const found = findEventInText(input.text);
                    if (found) {
                        events.push({ title: "", fields: found });
                    }
                }

                // The caller gets the sentence as well as the fields. It has to show the reader what
                // it thinks the date is *before* they agree to it, and formatting a date is exactly
                // the knowledge it came here to borrow — a mail plugin with its own opinion about
                // what "20.08." means in this locale is the duplication this capability avoids.
                return {
                    events: events.map((event) => ({
                        ...event,
                        label: formatWhen(event.fields, ctx.platform.locale)
                    }))
                };
            }
        }
    ]
};

const event: ContainerTypeImpl = {
    type: eventType,

    render(mode: RenderMode): Component {
        return mode === "embed" ? EventEmbed : EventView;
    },

    async toText(ctx) {
        const entry = toEntry(ctx.container.value);
        return eventToText(entry.title, entry.fields, ctx.platform.locale);
    },

    async toExportable(): Promise<Component> {
        return EventExport;
    },

    actions: [
        {
            id: "calendar.event.today",
            label: "Move to today",
            icon: "calendar-clock",
            requires: "edit",
            async run(ctx: ContainerContext) {
                const fields = readEvent(ctx.container.value.config);
                const now = new Date();
                const moved = fields.allDay
                    ? defaultFields(now, true)
                    : (() => {
                          const begins = new Date(fields.start);
                          const target = new Date(now);
                          target.setHours(begins.getHours(), begins.getMinutes(), 0, 0);
                          const length = new Date(fields.end).getTime() - begins.getTime();
                          return {
                              ...fields,
                              start: target.toISOString(),
                              end: new Date(target.getTime() + (length > 0 ? length : 3_600_000)).toISOString()
                          };
                      })();
                await ctx.containers.update(ctx.containerId, { config: eventConfig(moved) });
            }
        }
    ]
};

const plugin: NotePlugin = {
    id: manifest.id,
    containerTypes: [calendar, event]
};

export default plugin;
export { eventConfig, readEvent, type EventFields } from "./model.js";
