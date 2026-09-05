import CalendarExport from "./views/CalendarExport.vue";
import CalendarHitRow from "./components/CalendarHitRow.vue";
import CalendarView from "./views/CalendarView.vue";
import EventEmbed from "./views/EventEmbed.vue";
import EventExport from "./views/EventExport.vue";
import EventView from "./views/EventView.vue";
import { calendarToText, eventType, loadEntries, toEntry } from "./lib/events.js";
import { revealEntry } from "./lib/reveal.js";
import {
    allChildren,
    comparePeriods,
    fileFor,
    periodOf,
    periodType,
    readPeriod,
    refile,
    type Period
} from "./lib/periods.js";
import { findEventInText, looksLikeIcs, parseIcs, writeIcs, type IcsEvent, type ParsedEvent } from "./lib/ics.js";
import {
    addDays,
    compareEvents,
    eventConfig,
    eventToText,
    formatDay,
    formatWhen,
    isDateOnly,
    localMidnightOf,
    movedToToday,
    occurrenceKey,
    occurrencesIn,
    readEvent,
    type EventFields
} from "./lib/model.js";
import { overrideFields } from "./lib/series.js";
import "./style.css";
import { applyResponseArgs, createEventArgs, manifest, readInvitationArgs } from "../manifest.js";
import { proseText, type ContainerContext, type ContainerTypeImpl, type NotePlugin } from "@note/plugin-api";
import { TEXT_CALENDAR, defaultExportOffers, type ExportOffer } from "@note/protocol";
import type { Container, RenderMode } from "@note/protocol";
import type { Component } from "vue";

/**
 * The calendar plugin (`Note.md` §7.9).
 *
 * Three types: a `calendar`, which is what the three views draw; a `calendar-period`, which is the
 * year or month an entry is filed under; and a `calendar-event`, which is one entry. Everything else
 * in the platform reaches an event through the capability below rather than through this module —
 * mail does, the agent will (M10), and a workflow will after that.
 *
 * The periods exist because a calendar accumulates without limit and its entries are its children:
 * a year in and the tree row for a calendar opens into a thousand appointments. They also make the
 * reading cheap, which was the unexpected half — a view that knows its own dates asks for three
 * folders rather than for everything (`events.ts`).
 */

const calendar: ContainerTypeImpl = {
    type: "calendar",

    render(): Component {
        // One component for all three modes; it reads `ctx.mode` and draws an agenda when embedded.
        return CalendarView;
    },

    /**
     * Clicking a search result goes **to the day**, in this calendar (ADR 0059).
     *
     * There is deliberately no `search` here: a calendar's entries are containers, so the platform's
     * index already answers "what beneath you matches", with the ACL walk and the ranking for free.
     * What it could not do is the going: an appointment opened in a tab of its own is a date with no
     * week around it, and the week is most of what somebody searching a calendar is looking for.
     *
     * Reached from a hit anywhere in the instance, because the manifest declares `openCapture` on
     * this type (ADR 0060) — the palette, the start page, a folder's own panel.
     *
     * The anchor is a view ref (ADR 0013), so this writes the same value the toolbar's own arrows do
     * and the grid redraws from it — there is no second path for "which day is on screen".
     */
    async reveal(ctx, hit) {
        return revealEntry(
            ctx,
            hit,
            { event: eventType },
            { day: ctx.view.ref<string>("anchor", formatDay(new Date())) }
        );
    },

    async toText(ctx) {
        // The same window the text itself is trimmed to, asked for rather than filtered after the
        // fact: reading four years of folders to print one quarter of them is the cost the filing
        // exists to avoid.
        const now = new Date();
        const { entries } = await loadEntries(ctx.containers, ctx.containerId, {
            from: new Date(now.getFullYear(), now.getMonth() - 1, 1),
            to: new Date(now.getFullYear(), now.getMonth() + 3, 0)
        });
        return calendarToText(
            ctx.container.value.title,
            entries,
            ctx.platform.locale,
            now,
            (entry) =>
                `- ${entry.title} — ${formatWhen(entry.fields, ctx.platform.locale)}` +
                (entry.fields.location ? ` — ${entry.fields.location}` : "")
        );
    },

    async toExportable(): Promise<Component> {
        return CalendarExport;
    },

    actions: [
        {
            id: "calendar.organise",
            label: "File loose entries",
            icon: "folder-clock",
            requires: "edit",
            /**
             * Files whatever is sitting directly in the calendar under its year and month.
             *
             * Offered rather than done on sight. Everything created since the folders exist is filed
             * already, so this is for a calendar that predates them — and moving a hundred of
             * somebody's containers is not a thing to do silently while they are looking at a month.
             * The readers handle loose entries either way, so nothing is broken until this is run.
             */
            async run(ctx: ContainerContext) {
                /*
                 * A **repeating** event is deliberately loose (ADR 0071): `loadEntries` reads only the
                 * months a view asks for, so a weekly meeting filed under the month it began in
                 * disappears from every month after that one. This action used to file them anyway —
                 * it read every loose event and moved it — which is the one gesture in the product
                 * that could make a standup vanish, and it said "Filed 12 entries" while doing it.
                 */
                const loose = (await allChildren(ctx.containers, ctx.containerId)).filter(
                    (child) => child.type === eventType && !readEvent(child.config).recurrence
                );
                if (loose.length === 0) {
                    ctx.ui.toast("Everything is filed already");
                    return;
                }
                if (!(await ctx.ui.confirm(`File ${loose.length} entries under their months?`))) {
                    return;
                }

                let filed = 0;
                for (const container of loose) {
                    try {
                        const entry = toEntry(container);
                        const parentId = await fileFor(
                            ctx.containers,
                            ctx.containerId,
                            periodOf(entry.fields),
                            ctx.platform.locale
                        );
                        await ctx.containers.move(container.id, { parentId });
                        filed += 1;
                    } catch (error) {
                        ctx.log.warn("could not file an entry", { id: container.id, error: String(error) });
                    }
                }
                ctx.ui.toast(
                    filed === loose.length
                        ? `Filed ${filed} entries`
                        : `Filed ${filed} of ${loose.length}; the rest were left where they were`
                );
            }
        }
    ],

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
                        source: typeof input.source === "string" ? input.source : null,
                        // Read through `readEvent`, which drops anything that could not be delivered
                        // to. A caller writing a guest list is not a caller sending to it (§7.9).
                        invitees: Array.isArray(input.invitees) ? input.invitees : [],
                        // What an invitation carries beyond the appointment (ADR 0071): the rule it
                        // repeats by, the identity it keeps, and who called it. Without these an
                        // event made from somebody else's `REQUEST` is a copy of the first
                        // occurrence with nobody to answer — which is what it used to be.
                        recurrence: typeof input.recurrence === "string" ? input.recurrence : "",
                        exdates: Array.isArray(input.exdates) ? input.exdates : [],
                        uid: typeof input.uid === "string" ? input.uid : "",
                        organizer: input.organizer ?? null,
                        sequence: typeof input.sequence === "number" ? input.sequence : 0,
                        // An invitation this instance did not send is one somebody is waiting for an
                        // answer to, and the event says so until they give one.
                        myPartstat: input.organizer ? "NEEDS-ACTION" : ""
                    },
                    new Date()
                );

                // Filed under its year and month like anything the views make. A caller reaching
                // this from a mail or from the agent has no idea the folders exist, and should not
                // have to: "put this in that calendar" is the whole of what it asked for.
                //
                // **Unless it repeats**, in which case loose in the calendar is where it belongs and
                // `refile` has always said so — a rule is not an event in March. An invitation to a
                // weekly meeting arriving by mail went into March's folder and was drawn in March
                // alone, which looked exactly like an import that had lost most of the series.
                let parentId = calendarId;
                if (!fields.recurrence) {
                    try {
                        parentId = await fileFor(ctx.containers, calendarId, periodOf(fields), ctx.platform.locale);
                    } catch (error) {
                        ctx.log.warn("could not file the entry under its month", { error: String(error) });
                    }
                }

                const container = await ctx.containers.create({
                    type: eventType,
                    parentId,
                    title,
                    config: eventConfig(fields)
                });
                return { containerId: container.id };
            }
        },
        {
            name: "calendar.applyResponse",
            description:
                "Records what an invitation message says about an event this instance already has: " +
                "an attendee's answer, or the organizer calling it off. Creates nothing.",
            argsSchema: applyResponseArgs,

            /**
             * The inbound half of two-way invitations (ADR 0071).
             *
             * A `METHOD:REPLY` is somebody answering an invitation *we* sent, and a `METHOD:CANCEL`
             * is an organizer calling off one we accepted. Both name the event by `UID`, both are
             * statements the sender is entitled to make about their own participation or their own
             * meeting, and neither is a guess — which is why this one *does* write, where
             * `readInvitation` deliberately does not. It is not the plugin deciding what a date in a
             * newsletter means; it is a client recording an answer to a question it asked.
             *
             * **The `UID` is the permission check**, through `containers.get`: an event id nobody may
             * edit answers nothing at all. A reply naming somebody else's event, or an event that has
             * been deleted, is one row of nothing rather than an error — it is a mail arriving late.
             *
             * Idempotent. The same mail read twice writes the same thing, and a reply older than the
             * one already recorded is ignored, which is what makes it safe to call on every render.
             */
            async invoke(args, ctx): Promise<{ applied: string; containerId?: string; detail?: string }> {
                const input = (args ?? {}) as { ics?: unknown };
                if (typeof input.ics !== "string" || !looksLikeIcs(input.ics)) {
                    return { applied: "nothing" };
                }
                const parsed = parseIcs(input.ics)[0];
                if (!parsed || (parsed.method !== "REPLY" && parsed.method !== "CANCEL")) {
                    return { applied: "nothing" };
                }

                const series = await eventFor(ctx, parsed.uid);
                if (!series || series.permission === "view") {
                    return { applied: "nothing" };
                }
                if (parsed.recurrenceRange === "THISANDFUTURE") {
                    // Read, reported, and not obeyed — `ParsedEvent.recurrenceRange` says why. The
                    // occurrence itself is still applied below, which is the part that is certainly
                    // right.
                    ctx.log.warn("a RANGE=THISANDFUTURE was applied to one occurrence only", { uid: parsed.uid });
                }
                /*
                 * **Which component the message is about** (ADR 0119). A `REPLY` or a `CANCEL` that
                 * carries a `RECURRENCE-ID` is about one occurrence, and applying it to the series is
                 * the difference between "Tuesday the 12th is off" and "the standup is off" — which
                 * is what this did until an exception was a thing that could exist.
                 */
                const event = await componentFor(ctx, series, parsed);
                if (!event) {
                    return { applied: "nothing", containerId: series.id };
                }
                const fields = readEvent(event.config);

                if (parsed.method === "CANCEL") {
                    if (fields.status === "CANCELLED") {
                        return { applied: "cancelled", containerId: event.id };
                    }
                    // Believed on the organizer's word, which is what a cancellation is. A stale one —
                    // a sequence below what we already have — is a mail arriving after an update, and
                    // the update wins.
                    if (parsed.sequence < fields.sequence) {
                        return { applied: "nothing", containerId: event.id };
                    }
                    await ctx.containers.update(event.id, {
                        config: eventConfig({ ...fields, status: "CANCELLED", sequence: parsed.sequence })
                    });
                    return { applied: "cancelled", containerId: event.id, detail: "This event has been cancelled." };
                }

                // A reply carries exactly one attendee that matters: the person answering.
                const answers = parsed.attendees.filter((attendee) => attendee.partstat);
                if (answers.length === 0) {
                    return { applied: "nothing", containerId: event.id };
                }
                const answeredAt = new Date().toISOString();
                let changed = false;
                const invitees = fields.invitees.map((invitee) => {
                    const answer = answers.find(
                        (candidate) =>
                            invitee.channel === "mail" &&
                            candidate.address.toLowerCase() === invitee.address.toLowerCase()
                    );
                    if (!answer || !answer.partstat || invitee.partstat === answer.partstat) {
                        return invitee;
                    }
                    changed = true;
                    return { ...invitee, partstat: answer.partstat, answeredAt };
                });
                if (!changed) {
                    return { applied: "nothing", containerId: event.id };
                }
                await ctx.containers.update(event.id, { config: eventConfig({ ...fields, invitees }) });
                const said = { ACCEPTED: "accepted", DECLINED: "declined", TENTATIVE: "answered maybe" };
                const first = answers[0]!;
                return {
                    applied: "answered",
                    containerId: event.id,
                    detail: `${first.name || first.address} ${said[first.partstat as keyof typeof said] ?? "answered"}.`
                };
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
            async invoke(args, ctx): Promise<{ events: (ParsedEvent & { label: string; containerId?: string })[] }> {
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
                        events.push({
                            title: "",
                            fields: found,
                            method: "",
                            uid: "",
                            recurrenceRange: "",
                            sequence: 0,
                            attendees: []
                        });
                    }
                }

                // The caller gets the sentence as well as the fields. It has to show the reader what
                // it thinks the date is *before* they agree to it, and formatting a date is exactly
                // the knowledge it came here to borrow — a mail plugin with its own opinion about
                // what "20.08." means in this locale is the duplication this capability avoids.
                // **And whether this invitation is an event we already have.** `writeIcs` puts the
                // event's container id in `UID`, which is what a `UID` is for — the identity the
                // invitation keeps for the rest of its life — so an invitation that came from this
                // instance can be recognised as *the event itself* rather than as a description of
                // one. That is what lets a mail or a chat message draw the real thing (§7.9): the
                // convention lives here, in the plugin that writes it, and callers are told the
                // answer instead of learning the rule.
                //
                // Only when the caller may read it. `containers.get` is the platform's ACL guard, so
                // a person who was sent an invitation to somebody else's event gets no id and sees
                // the ordinary offer to file it in a calendar of their own.
                const local = typeof input.ics === "string" ? await knownEvent(ctx, input.ics) : undefined;

                return {
                    events: events.map((event, index) => ({
                        ...event,
                        label: formatWhen(event.fields, ctx.platform.locale),
                        ...(index === 0 && local ? { containerId: local } : {})
                    }))
                };
            }
        }
    ]
};

/**
 * The changed occurrences of the series in `ctx`, as components an export can carry.
 *
 * Their notes are fetched too — an exception is usually the occurrence that had something to say
 * about it, and "moved to Friday, see the agenda" with the agenda missing is the half of it nobody
 * needed. There are only ever a handful of these; a series with a hundred exceptions is a series
 * somebody should have split.
 */
async function exceptionsOf(ctx: ContainerContext): Promise<IcsEvent[]> {
    let children: Container[];
    try {
        children = await allChildren(ctx.containers, ctx.containerId);
    } catch {
        // An export that loses the exceptions is wrong; an export that fails is useless. The first is
        // recoverable by the reader noticing, and it is what the file said before this existed.
        return [];
    }
    const out: IcsEvent[] = [];
    for (const child of children) {
        if (child.type !== eventType) {
            continue;
        }
        const fields = readEvent(child.config);
        if (!fields.recurrenceId) {
            continue;
        }
        const notes = fields.notesId ? await proseText(ctx, fields.notesId) : "";
        out.push({
            title: child.title || "Untitled event",
            fields,
            ...(notes.trim() ? { description: notes.trim() } : {}),
            sequence: fields.sequence
        });
    }
    return out;
}

/**
 * The container a `REPLY` or `CANCEL` is about: the series, or the one occurrence it names (ADR 0119).
 *
 * **It may have to make one.** "The organizer has cancelled the 12th" arrives as a `CANCEL` with a
 * `RECURRENCE-ID` and nothing of ours to hang it on, and the only way to record it is an exception
 * that says that occurrence is off — so the message creates the container it is about. That is a
 * write in response to a mail, which is worth being careful about, and two things bound it:
 *
 * - **the rule has to produce the occurrence.** A stamp the series never generates is a message about
 *   a meeting that does not exist, and it answers `undefined` rather than minting an appointment
 *   somebody's calendar never had. Matched on the minute, like every other stamp from another client;
 * - **the guard is the platform's.** This runs as the user against a container they may already edit
 *   (checked by the caller), and `contains` allows exactly this shape.
 *
 * Answers the series unchanged for a message with no `RECURRENCE-ID`, which is nearly all of them.
 */
async function componentFor(
    ctx: ContainerContext,
    series: Container,
    parsed: ParsedEvent
): Promise<Container | undefined> {
    const stamp = parsed.fields.recurrenceId;
    const fields = readEvent(series.config);
    if (!stamp || !fields.recurrence) {
        return series;
    }

    const wanted = occurrenceKey(stamp, fields.allDay);
    const children = await allChildren(ctx.containers, series.id);
    const existing = children.find((child) => {
        if (child.type !== eventType) {
            return false;
        }
        const child_ = readEvent(child.config);
        return Boolean(child_.recurrenceId) && occurrenceKey(child_.recurrenceId, fields.allDay) === wanted;
    });
    if (existing) {
        return existing;
    }

    const at = isDateOnly(stamp) ? localMidnightOf(stamp) : new Date(stamp);
    if (Number.isNaN(at.getTime())) {
        return undefined;
    }
    // A day either side, because an all-day series is expanded in days and a timed one in instants,
    // and one window that covers both is simpler than two that each cover one.
    const occurrence = occurrencesIn(fields, addDays(at, -1), addDays(at, 1)).find(
        (candidate) => occurrenceKey(candidate.start, fields.allDay) === wanted
    );
    if (!occurrence) {
        return undefined;
    }

    return await ctx.containers.create({
        type: eventType,
        parentId: series.id,
        title: series.title || "Untitled event",
        config: eventConfig(overrideFields({ series: fields, occurrence, seriesUid: parsed.uid }))
    });
}

/**
 * The event an invitation *is*, when it is one of ours and the reader may see it.
 *
 * `UID` is the event's container id (`writeIcs`), so this is a lookup rather than a search — and the
 * lookup is the permission check, because `containers.get` is the platform's one guard. Anything that
 * is not a readable `calendar-event` answers nothing at all, which is the right answer for an
 * invitation from a stranger's Outlook.
 */
/**
 * The event a `UID` names, when this reader may see it.
 *
 * `containers.get` is the platform's one ACL guard, so this is the permission check and the lookup at
 * once — and it is why nothing here needs to know who is asking.
 */
async function eventFor(ctx: ContainerContext, uid: string): Promise<Container | undefined> {
    if (!/^[0-9a-f-]{20,}$/i.test(uid)) {
        // A `UID` this instance did not write. There is nothing to look up: an invitation from
        // somebody else's Outlook names their event, not ours.
        return undefined;
    }
    try {
        const container = await ctx.containers.get(uid);
        return container.type === eventType ? container : undefined;
    } catch {
        return undefined;
    }
}

async function knownEvent(ctx: ContainerContext, ics: string): Promise<string | undefined> {
    // Unfolded first: a `UID` long enough to wrap is split across lines with a leading space (RFC
    // 5545 §3.1), and half a uuid resolves to nothing.
    const uid = /^UID:(.+)$/im.exec(ics.replace(/\r\n[ \t]/g, ""))?.[1]?.trim();
    if (!uid || !/^[0-9a-f-]{20,}$/i.test(uid)) {
        return undefined;
    }
    try {
        const container = await ctx.containers.get(uid);
        return container.type === eventType ? container.id : undefined;
    } catch {
        return undefined;
    }
}

/**
 * A year, or a month in one (§7.9): the shelf, not a view.
 *
 * No `render`, which the contract allows for a **structural** type and which is the honest answer
 * here: a month *is* the entries under it, the shell expands it in the tree, and a pane showing the
 * folder's contents under the folder's own name would be the sidebar again, one level deep. What a
 * month looks like as a picture is the calendar's month view.
 */
const period: ContainerTypeImpl = {
    type: periodType,

    /** What the agent is told a folder is: the period, and what is in it, in order. */
    async toText(ctx) {
        const children = await allChildren(ctx.containers, ctx.containerId);
        const nested = children
            .map((child) => ({ child, period: readPeriod(child) }))
            .filter((row): row is { child: Container; period: Period } => row.period !== null)
            .sort((a, b) => comparePeriods(a.period, b.period))
            .map((row) => `- ${row.child.title}`);
        const entries = children
            .filter((child) => child.type === eventType)
            .map(toEntry)
            .sort(compareEvents)
            .map((entry) => `- ${entry.title} — ${formatWhen(entry.fields, ctx.platform.locale)}`);

        const lines = [...nested, ...entries];
        return [`${ctx.container.value.title} (${lines.length === 0 ? "empty" : `${lines.length} entries`})`, ...lines]
            .join("\n")
            .trim();
    }
};

const event: ContainerTypeImpl = {
    type: eventType,

    render(mode: RenderMode): Component {
        return mode === "embed" ? EventEmbed : EventView;
    },

    /**
     * A search result for an appointment says **when it is** (ADR 0064).
     *
     * The shell's own row is right for anything whose hit is a container with a name, and an event is
     * the case that is not: its name is half the answer, and the half that decides whether the reader
     * cares is a field the index never sees. Drawn like the embed, because that is already how this
     * product draws an appointment inside something else.
     *
     * Declared on the *event* rather than on the calendar, because a row is drawn by whoever declared
     * the hit's own type: an event found from a folder's panel, from the palette or from the start
     * page is drawn by this, wherever the search was run.
     */
    renderHit: CalendarHitRow,

    /**
     * An appointment is the size of an appointment.
     *
     * `EventEmbed` is a date block and two lines beside it, and there is no width at which it becomes
     * more informative — given the whole of a chat room it drew a card the width of the room with a
     * date in the far left corner of it. Sized to what it drew, it reads as the object it is.
     */
    embedSize: "natural",

    /**
     * The event, and the page under it if somebody has written one (ADR 0024).
     *
     * The notes are the half of an event the agent is usually being asked about — "what did we agree
     * for this meeting" — so a projection that stopped at the location would be a projection of the
     * calendar rather than of the appointment. The old inline field is still read for events written
     * before the notes were a document.
     */
    async toText(ctx) {
        const entry = toEntry(ctx.container.value);
        const head = eventToText(entry.title, entry.fields, ctx.platform.locale);
        const notes = entry.fields.notesId ? await proseText(ctx, entry.fields.notesId) : "";
        return notes.trim() ? `${head}\n\n${notes.trim()}` : head;
    },

    /**
     * **An event is an appointment, and only then a picture of one** (§5.2).
     *
     * iCalendar is what an event *is* to every other system in the world: a recipient's client opens
     * it, offers to put it in their calendar, and threads the reply back to the organiser. A PNG of an
     * event card is a picture somebody has to read and retype.
     *
     * The plugin could already write one — `writeIcs` has existed since invitations did — but it was
     * reachable from exactly one button, through the `contacts.sendInvitation` capability, and the
     * general export pipeline had never heard of it. So an event *invited* went as an appointment and
     * the same event **embedded in a mail** went as a photograph. That gap is the whole reason the
     * export contract is a list of MIME types now rather than a three-valued enum.
     *
     * The picture stays second, and is what a chat message gets: RocketChat accepts images and PDFs,
     * so the negotiation falls through to it without anything here knowing that RocketChat exists.
     */
    async exportFormats(): Promise<ExportOffer[]> {
        return [
            { mimeType: TEXT_CALENDAR, via: "type", extension: "ics", label: "Appointment (iCalendar)" },
            ...defaultExportOffers
        ];
    },

    /**
     * The event as iCalendar — a `PUBLISH`, not the `REQUEST` an invitation carries.
     *
     * The difference is the whole of what an export is *for*, and getting it wrong would be worse than
     * having no export: a `REQUEST` asks the recipient's client to treat the sender as the organiser
     * of a meeting they are now invited to, and to send a reply back. Attaching one to a mail that
     * merely mentions an appointment would invite everybody who reads it to a meeting nobody called.
     * `PUBLISH` says "here is an appointment", which is what somebody dropping an event into a message
     * means.
     *
     * **No `ATTENDEE`, and an `ORGANIZER`** — the two are not the same call, and running them together
     * got one of them wrong. The guest list is not part of "here is when it is", and a copy of it in
     * every message that mentions the meeting is a disclosure nobody asked for; RFC 5546 agrees and
     * forbids `ATTENDEE` in a `PUBLISH` outright. It *requires* `ORGANIZER`, though, and rightly —
     * who is running an appointment is part of the appointment. For a meeting somebody else called
     * that is `fields.organizer`, read from their invitation; for one of ours it is this user, which
     * is the same pair `invitationFor` sends and the same disclosure inviting anybody already makes.
     *
     * **`SEQUENCE` is the event's, not zero.** It is the number every other client uses to tell an
     * update from a duplicate (ADR 0071), so a meeting that has been re-sent twice is at 2 — and an
     * export that said 0 was announcing a *revision older than the one the recipient already holds*
     * under the same `UID`. Best case their client ignores it; worst case it overwrites the meeting
     * they were invited to with a published copy that has no `ATTENDEE` line and therefore no them.
     */
    async toExportBytes(ctx): Promise<Blob> {
        const entry = toEntry(ctx.container.value);
        const notes = entry.fields.notesId ? await proseText(ctx, entry.fields.notesId) : "";
        const user = ctx.platform.user;
        const organizer = entry.fields.organizer ?? { name: user.displayName, address: user.email };

        /*
         * **A series goes out with its exceptions in it** (ADR 0119), which is the difference between
         * an export that is true and one that is confidently wrong. A weekly meeting with one
         * occurrence moved, written as its rule alone, tells the reader's calendar the meeting is on
         * the Thursday — on a day everybody involved knows it is on the Friday — and nothing at
         * either end can detect that, because the file is well-formed and says something definite.
         *
         * **An exception exported on its own is exported as an appointment**, with its own id for a
         * `UID` and no `RECURRENCE-ID`. This is `PUBLISH`: "here is an appointment", which is what
         * dropping one occurrence into a message means. The alternative — a component that says it
         * replaces an occurrence of a series the reader has never been sent — is a fragment, and what
         * clients do with an orphan `RECURRENCE-ID` ranges from ignoring it to filing an appointment
         * at the *original* time. Neither is what the sender meant.
         */
        const exceptions = entry.fields.recurrence ? await exceptionsOf(ctx) : [];
        const fields = entry.fields.recurrenceId ? { ...entry.fields, recurrenceId: "" } : entry.fields;

        const ics = writeIcs({
            uid: fields.uid && !entry.fields.recurrenceId ? fields.uid : ctx.containerId,
            title: entry.title || "Untitled event",
            fields,
            ...(notes.trim() ? { description: notes.trim() } : {}),
            ...(organizer.address ? { organizer } : {}),
            method: "PUBLISH",
            sequence: fields.sequence,
            ...(exceptions.length > 0 ? { overrides: exceptions } : {}),
            now: new Date()
        });
        return new Blob([ics], { type: TEXT_CALENDAR });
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
                // Stamped as a change to the appointment (ADR 0080). This action moves a meeting
                // without ever drawing the event screen — and the agent may run it, which is the case
                // the stamp is really for: it may move the meeting and it may not tell anybody (§8,
                // D14), so what it leaves behind is the offer, waiting on the event for a person.
                const moved = {
                    ...movedToToday(readEvent(ctx.container.value.config), new Date()),
                    changedAt: new Date().toISOString()
                };
                await ctx.containers.update(ctx.containerId, { config: eventConfig(moved) });
                // Today is usually a different month from wherever this was.
                await refile(ctx.containers, ctx.container.value, moved, ctx.platform.locale);
            }
        }
    ]
};

const plugin: NotePlugin = {
    id: manifest.id,
    containerTypes: [calendar, period, event]
};

export default plugin;
export { eventConfig, readEvent, type EventFields } from "./lib/model.js";
