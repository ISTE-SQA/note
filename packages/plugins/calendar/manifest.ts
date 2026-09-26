import type { PluginManifestInput } from "@note/protocol";
import { leadTimes } from "./src/lib/upcoming.js";

/**
 * The calendar (`Note.md` §7.9): a calendar container, and its entries as children.
 *
 * **Local only.** Nothing here talks to Exchange, CalDAV or Google — §7.9 says so, and it is what
 * makes this the one integration in Milestone 9 with no backend service: a calendar the user owns is
 * rows in this platform's own database, and the only thing that ever writes them is this plugin,
 * the agent, or somebody else's plugin through the capability below.
 *
 * **An event's fields live in `container.config`, not in a CRDT.** A start, an end and a location are
 * four short values that one person sets, and the platform's own conflict rule for such things is
 * last-write-wins (CLAUDE.md §4.3); a `LoroText` per field would buy character-level merging of a
 * date nobody types collaboratively, and would cost the thing that actually matters here — being
 * able to read every event of a month out of one `children` page instead of opening one CRDT
 * document per entry to find out when it is.
 *
 * **The notes are the exception, and they are a container rather than a field** (ADR 0021). They are
 * the one part of an appointment that is prose — an agenda, what to bring, the paper being discussed
 * — so they are an ordinary `document` filed under the event, made the first time somebody writes
 * one and visible in the tree from then on. That is not the "two mechanisms in one container" ADR
 * 0021 turned down: the event's own storage is still one row of configuration, and the page beside it
 * is a page like any other, searched and indexed by the platform because it is a document.
 *
 * What that costs is written down where it bites: the server indexes an event by **title only**
 * (`SearchService.body` knows `document@1`, files and chats), so a location or a date written into a
 * field is not findable. The agent reads the fields through `toText()` in the browser.
 */
/**
 * The argument shape of `calendar.createEvent`, declared once: the manifest advertises it to the
 * platform and `src/index.ts` attaches it to the implementation, and the two being one constant is
 * what stops them describing different calls.
 */
export const createEventArgs = {
    type: "object",
    required: ["title", "start"],
    properties: {
        calendarId: { type: "string", description: "The calendar to add to." },
        title: { type: "string" },
        start: { type: "string", description: "An ISO instant, or YYYY-MM-DD for an all-day event." },
        end: { type: "string", description: "Same shape as `start`. Defaults to an hour." },
        allDay: { type: "boolean" },
        location: { type: "string" },
        notes: { type: "string" },
        priority: {
            type: "string",
            enum: ["low", "medium", "high"],
            description: "How much it matters. Omit for none."
        },
        source: { type: "string", description: "The container this event came from — a mail, a document." },
        /**
         * The guest list (§7.9). Writing one is *not* sending to it: an invitation leaves only when a
         * person presses the button on the event, which is what keeps §8's rule — the agent may draft
         * a message and must never send one — true of invitations as well.
         */
        invitees: {
            type: "array",
            description: "Who to invite. Written down only; nothing is sent until somebody presses send.",
            items: {
                type: "object",
                required: ["address"],
                properties: {
                    channel: { type: "string", enum: ["mail", "chat"], description: "Defaults to mail." },
                    address: { type: "string", description: "A mail address, or a chat handle." },
                    name: { type: "string" }
                }
            }
        }
    }
} as const;

/**
 * The argument shape of `calendar.readInvitation`.
 *
 * Reading an invitation is a *calendar* thing to know, so it is offered as a capability rather than
 * left for each caller to reimplement: mail has an `.ics` attachment and a body full of dates, and
 * the next caller (a chat message, a document) will have exactly the same two. Neither of them may
 * import this plugin (`CLAUDE.md` §4, §2.5), and neither should carry a second iCalendar parser.
 */
export const readInvitationArgs = {
    type: "object",
    properties: {
        ics: { type: "string", description: "iCalendar text, e.g. the bytes of a text/calendar part." },
        text: { type: "string", description: "Prose to look for a date in when there is no iCalendar." }
    }
} as const;

/**
 * `calendar.applyResponse` takes one thing: the iCalendar of a message that arrived (ADR 0029).
 *
 * Not the event id, deliberately — the `UID` inside the invitation is what names the event, and a
 * caller that could pass an id of its own choosing would be a caller that could write an answer onto
 * an event the message was never about.
 */
export const applyResponseArgs = {
    type: "object",
    required: ["ics"],
    properties: {
        ics: { type: "string", description: "The iCalendar text of a METHOD:REPLY or METHOD:CANCEL message." }
    }
} as const;

export const manifest = {
    id: "dev.note.calendar",
    name: "Calendar",
    description: "A local calendar with month, week and day views, and events other plugins can create.",
    icon: "calendar",
    backend: {
        // Overridden at build time by CALENDAR_SERVICE_URL; this is where `npm run dev` puts it.
        //
        // Milestone 9 shipped this plugin with no service at all, and the comment at the top of this
        // file said why: a calendar the user owns has nothing to fetch. ADR 0036 gave it the other
        // reason a plugin needs a backend — an event's content is `container.config`, and only this
        // plugin knows how to read one. It answers `container.toText`, and since ADR 0153 it also
        // fires `calendar.eventUpcoming` below — by polling its own type once a minute rather than by
        // watching changes, so it still asks for no events.
        baseUrl: process.env.CALENDAR_SERVICE_URL ?? "http://127.0.0.1:4317",
        events: []
    },
    /**
     * "Before an event" (ADR 0153): the door a reminder workflow comes in by.
     *
     * `before` is an enum and not a free number because the service cannot know what a subscription
     * asked for — it fires once per lead time in `src/lib/upcoming.ts`, and the platform matches the
     * id exactly. `parentId` is the platform's own "inside this container" filter, which is how a
     * workflow is narrowed to one calendar. Priority is deliberately **not** a filter here: it is on
     * the output, for a step after the trigger to decide on, which keeps one trigger node serving a
     * graph that treats high and low differently.
     */
    triggers: [
        {
            id: "calendar.eventUpcoming",
            name: "Before an event",
            configSchema: {
                type: "object",
                required: ["before"],
                properties: {
                    before: {
                        type: "string",
                        title: "When",
                        enum: leadTimes.map((lead) => lead.id),
                        "x-note-enum-labels": Object.fromEntries(leadTimes.map((lead) => [lead.id, lead.label])),
                        default: "1d"
                    },
                    parentId: {
                        type: "string",
                        title: "In calendar",
                        description: "Only events in this calendar. Any of yours if blank.",
                        "x-note-container": true
                    }
                }
            },
            payloadSchema: {
                type: "object",
                properties: {
                    container: { type: "string", description: "The event (the series, for a repeating one)." },
                    title: { type: "string" },
                    when: { type: "string", description: "When it is, written out: Thu 20 Aug 2026, 14:00–15:00." },
                    start: { type: "string", description: "An ISO instant, or YYYY-MM-DD for an all-day event." },
                    end: { type: "string" },
                    allDay: { type: "boolean" },
                    location: { type: "string" },
                    priority: {
                        type: "string",
                        description: "low, medium, high — or empty when the event has none."
                    },
                    before: { type: "string", description: "Which lead time fired: 1d, 1h, 0m…" }
                }
            }
        }
    ],
    /**
     * How an appointment is actually made (ADR 0057).
     *
     * The page exists for two facts that this file states correctly and that nothing carries to a
     * model: that an event is filed **in the calendar** and never in one of the period folders the
     * plugin makes for it, and that there are two doors into an event with deliberately different
     * shapes — the container type, which has no guest list, and the capability, which has one and is
     * shown to a person first.
     */
    skills: [
        {
            id: "put-something-in-the-calendar",
            name: "Put something in the calendar",
            description: "Making an appointment: where it goes, how a time is written, and who may be told about it.",
            when: { containerTypes: ["calendar", "calendar-event", "calendar-period"] },
            body: `# Making an appointment

\`create_container\` with type \`calendar-event\`, and \`parentId\` set to the **calendar**.

Not to a period. \`August 2026\` and the year above it are shelves this plugin makes as entries land;
filing an event into one by hand puts it where the plugin was about to put it anyway, and gets it
wrong the moment the date changes.

\`\`\`json
{
    "parentId": "<the calendar>",
    "type": "calendar-event",
    "title": "Coffee with Bob",
    "fields": {
        "start": "2026-09-03T14:00:00Z",
        "end": "2026-09-03T15:00:00Z",
        "location": "Café Central",
        "notes": "Bring the printed draft."
    }
}
\`\`\`

\`start\` and \`end\` are ISO instants, or \`YYYY-MM-DD\` with \`allDay: true\`. \`end\` defaults to an hour
after \`start\`. \`notes\` is prose and becomes a document under the event, so an agenda or a list of
what to bring belongs there rather than in the title.

\`priority\` is \`low\`, \`medium\` or \`high\`, and left out when the user did not say. It is what a
reminder workflow filters on ("Before an event" → "Filter by priority" → notify), so set it when the
user calls something important rather than writing "IMPORTANT" into the title.

## Guests

**You can write down who should be at a meeting. You cannot tell them.** The event you create with
\`create_container\` has no guest list field at all; adding people is \`invoke_capability\` with
\`calendar.createEvent\`, whose \`invitees\` is the one argument that puts the question to the user
before it runs — because a guest list is what turns into messages later. Delivering is a separate
thing that only a person does.

So: make the appointment, say who the user mentioned should be there, and leave the inviting to them.

## An invitation that arrived

When a mail carries an invitation, \`calendar.readInvitation\` reads the iCalendar part — or finds a
date written in prose when there is no iCalendar — and answers with what it found. It creates
nothing, so you still make the event yourself from what came back.

\`calendar.applyResponse\` is for the message *after* that: somebody's answer, or the organiser
calling it off, recorded onto an event this instance already has. It creates nothing either; if there
is no such event, there is nothing to apply.`
        }
    ],
    containerTypes: [
        {
            type: "calendar",
            name: "Calendar",
            icon: "calendar",
            // A calendar is a place a person keeps somewhere, like a directory or a mail account.
            creatableIn: ["directory"],
            // Entries are filed under a year and a month rather than heaped directly in here — see
            // `calendar-period` below. A loose event is still allowed, because one that was made
            // before the folders existed, or by a caller that did not file it, must not be a
            // container the tree refuses to hold.
            contains: ["calendar-period", "calendar-event"],
            // Not structural: it has a view of its own — the month, week and day grids are the whole
            // point — and its children are also listed under it in the tree.
            structural: false,
            /**
             * **This calendar is the application over everything under it** (ADR 0028).
             *
             * An appointment opened from anywhere — the palette, a folder's panel, a chip embedded in
             * a page of notes, a reference — opens *this*, moved to the day it is on and with the
             * entry lit where it sits. `reveal` in `src/index.ts` has done that half since ADR 0059
             * and could only ever be reached from inside the calendar; without this flag, opening an
             * appointment put it alone in a tab, which is a date with no week around it. The comment in `lib/reveal.ts` named
             * this exact failure and stopped one line short of declaring the fix.
             *
             * The periods below deliberately do **not** declare it. The outermost capturing ancestor
             * wins, so it would change nothing — and that it would change nothing is the reason it is
             * right: August is not a smaller calendar, it is a shelf in this one.
             *
             * It says nothing about what a search *covers*: `Ctrl+F` in a calendar still searches
             * that calendar, through the platform's index, exactly as before.
             */
            openCapture: true,
            referencable: true,
            // A copy of a calendar is a second calendar with the same appointments in it, which is a
            // thing nobody wants and a mirror of an obligation that only exists once.
            copyable: false,
            requiresConfiguration: false,
            capabilities: [
                {
                    name: "calendar.createEvent",
                    /**
                     * Writes one event into a calendar the caller may edit, and reaches nothing
                     * outside. Escalated to `confirm` for a call that carries `invitees` (ADR 0035):
                     * writing a guest list sends nothing — ADR 0029 keeps delivery a separate,
                     * `humanOnly` capability — but it is the part of an appointment that turns into
                     * messages later, and being shown it first costs one dialog.
                     *
                     * The agent's *other* door into an event, `calendar-event`'s `agentSchema`, has
                     * no `invitees` property at all, so the escalation only ever applies to a plugin
                     * calling this — mail, when it finds an invitation.
                     */
                    risk: "write",
                    description:
                        "Creates an event in a calendar. Names the calendar with `calendarId`, or runs " +
                        "against the calendar the call was made from.",
                    argsSchema: createEventArgs
                },
                {
                    name: "calendar.applyResponse",
                    /**
                     * Writes, and only ever what the message says: an attendee's own answer, or an
                     * organizer's own cancellation, onto an event this instance already has. It
                     * reaches nothing outside and creates nothing — the `UID` in the message is both
                     * the lookup and the permission check.
                     */
                    risk: "write",
                    description:
                        "Records what an invitation message says about an event this instance already " +
                        "has: an attendee's answer, or the organizer calling it off. Creates nothing.",
                    argsSchema: applyResponseArgs
                },
                {
                    name: "calendar.readInvitation",
                    /** Parses iCalendar text or prose. Creates nothing, contacts nobody. */
                    risk: "read",
                    description:
                        "Reads iCalendar text, or finds a date written in prose, and answers with the " +
                        "events it found. Creates nothing.",
                    argsSchema: readInvitationArgs
                }
            ],
            agentSchema: {
                create: {
                    type: "object",
                    properties: { title: { type: "string" } }
                }
            }
        },
        {
            /**
             * A year, or a month inside one: the shelf the entries stand on.
             *
             * A calendar accumulates for ever, and everything in it is a child of it — so a tree row
             * for a two-year-old calendar opens into a thousand appointments in no useful order, and
             * the sidebar stops being a way to find anything. The folders are the fix, and they are
             * made by the plugin as entries land rather than by anybody choosing to make them, which
             * is why this type is not offered in any "New…" menu (`creatableIn` names only the two
             * places the plugin itself puts them).
             *
             * **Structural**, exactly as a directory is: a month *is* the entries in it, so opening
             * one in a tab could only redraw the sidebar one level deep. Clicking expands it. What a
             * month looks like as a picture is the calendar's own month view, which is a click on the
             * calendar away and already knows how to draw it.
             */
            type: "calendar-period",
            // A year, a month, a day. The date names it, and there is nothing else it could be called.
            derived: true,
            name: "Period",
            icon: "folder-clock",
            creatableIn: ["calendar", "calendar-period"],
            contains: ["calendar-period", "calendar-event"],
            structural: true,
            // Nothing points at "August 2026"; it points at the event in it.
            referencable: false,
            // A copy would be an empty second August. The entries are the thing, and copy is shallow.
            copyable: false,
            requiresConfiguration: false,
            capabilities: [],
            // Not in the agent's vocabulary: it creates *events*, and where they are filed is this
            // plugin's business, not a decision to be handed to a model.
            agentSchema: {}
        },
        {
            type: "calendar-event",
            name: "Event",
            icon: "calendar-clock",
            /*
             * `calendar-event` is in its own `creatableIn` because one occurrence of a series that
             * happens differently is an event filed **under** that series (ADR 0029) — and the
             * platform checks both ends of that rule, so leaving either out makes the exception
             * impossible to create rather than merely undocumented.
             */
            creatableIn: ["calendar", "calendar-period", "calendar-event"],
            /**
             * One document — the notes (ADR 0021) — and the occurrences of a series that differ.
             *
             * This used to be a leaf, because an event's fields are configuration and the notes were
             * a line of characters in with them. They are the one part of an appointment that is
             * prose, though — an agenda, a list of what to bring, a link to the paper being
             * discussed — so they are a page now, filed under the event and visible in the tree once
             * there is something on it.
             *
             * **And a changed occurrence, for a reason that is about sharing rather than about
             * tidiness.** A grant reaches everything under the container it is attached to and
             * nothing stops it (ADR 0112), so an exception filed here is shared exactly when the
             * series is, moves with it and is deleted with it. Filed as a sibling — under the month,
             * where its date says it belongs — it would be outside the grant somebody made on the
             * series, and a person who was shared a repeating meeting would see the occurrence at its
             * old time for ever.
             */
            contains: ["document", "calendar-event"],
            structural: false,
            // Its iCalendar is written by the service (ADR 0006), with the `eventAsIcs` the page uses.
            exports: [{ from: "service", mimeType: "text/calendar" }],
            // An event is a natural thing to link to from the document that is about it.
            referencable: true,
            copyable: true,
            requiresConfiguration: false,
            agentSchema: {
                create: {
                    type: "object",
                    required: ["title", "start"],
                    properties: {
                        title: { type: "string" },
                        start: { type: "string" },
                        end: { type: "string" },
                        allDay: { type: "boolean" },
                        location: { type: "string" },
                        notes: { type: "string" },
                        priority: { type: "string", enum: ["", "low", "medium", "high"] }
                    }
                },
                edit: {
                    type: "object",
                    properties: {
                        title: { type: "string" },
                        start: { type: "string" },
                        end: { type: "string" },
                        allDay: { type: "boolean" },
                        location: { type: "string" },
                        notes: { type: "string" },
                        priority: { type: "string", enum: ["", "low", "medium", "high"] }
                    }
                }
            }
        }
    ]
} satisfies PluginManifestInput;
