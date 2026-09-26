import { parseIcs, writeIcs } from "../src/lib/ics";
import { emptyFields, inviteeKey, readEvent, type EventFields } from "../src/lib/model";
import { typedContact } from "../src/lib/invitations";
import { describe, expect, it } from "vitest";

/**
 * The invitation half of §7.9: what goes out on the wire, and what a guest list tolerates coming
 * back off a `config` somebody else wrote.
 */

const now = new Date("2026-08-16T18:00:00.000Z");

/** What a parser reads: folded continuations joined back up (RFC 5545 §3.1). */
const unfold = (ics: string): string => ics.replace(/\r\n /g, "");

const timed: EventFields = {
    ...emptyFields,
    start: "2026-08-20T12:00:00.000Z",
    end: "2026-08-20T13:00:00.000Z",
    location: "Raum 1.204"
};

describe("writeIcs", () => {
    it("writes a request an ordinary mail client would recognise", () => {
        const ics = writeIcs({ uid: "event-1", title: "Sprint planning", fields: timed, now });

        expect(ics).toContain("METHOD:REQUEST");
        expect(ics).toContain("UID:event-1");
        expect(ics).toContain("DTSTAMP:20260816T180000Z");
        expect(ics).toContain("DTSTART:20260820T120000Z");
        expect(ics).toContain("DTEND:20260820T130000Z");
        expect(ics).toContain("LOCATION:Raum 1.204");
        // CRLF, because RFC 5545 says so and because the strict parsers are the ones that matter.
        expect(ics.endsWith("END:VCALENDAR\r\n")).toBe(true);
    });

    it("names the organizer and everybody who was asked", () => {
        const ics = writeIcs({
            uid: "event-2",
            title: "Retro",
            fields: timed,
            organizer: { name: "Niklas Krieger", address: "niklas@example.org" },
            attendees: [
                { name: "Anna Weiss", address: "anna@example.org" },
                { name: "Chris Lindqvist", address: "chris@example.org" }
            ],
            now
        });

        expect(unfold(ics)).toContain('ORGANIZER;CN="Niklas Krieger":mailto:niklas@example.org');
        expect(unfold(ics)).toContain("RSVP=TRUE:mailto:anna@example.org");
        expect(unfold(ics)).toContain("RSVP=TRUE:mailto:chris@example.org");
        expect(unfold(ics)).toContain("PARTSTAT=NEEDS-ACTION");
    });

    it("survives a comma in a name, which is where quoting usually breaks", () => {
        const ics = writeIcs({
            uid: "event-3",
            title: "Lunch, and a walk",
            fields: timed,
            attendees: [{ name: "Krieger, Niklas", address: "n@example.org" }],
            now
        });

        expect(unfold(ics)).toContain("SUMMARY:Lunch\\, and a walk");
        expect(unfold(ics)).toContain('CN="Krieger, Niklas"');
    });

    it("sends an all-day event as exclusive dates and reads it back inclusive", () => {
        const allDay: EventFields = { ...emptyFields, allDay: true, start: "2026-08-20", end: "2026-08-22" };
        const ics = writeIcs({ uid: "event-4", title: "Konferenzreise", fields: allDay, now });

        expect(ics).toContain("DTSTART;VALUE=DATE:20260820");
        // The 22nd inclusive is the 23rd exclusive — the conversion this plugin owns in both directions.
        expect(ics).toContain("DTEND;VALUE=DATE:20260823");

        const [parsed] = parseIcs(ics);
        expect(parsed.title).toBe("Konferenzreise");
        expect(parsed.fields.allDay).toBe(true);
        expect(parsed.fields.start).toBe("2026-08-20");
        expect(parsed.fields.end).toBe("2026-08-22");
    });

    it("folds a long line so a strict parser will take it", () => {
        const ics = writeIcs({ uid: "event-5", title: "x".repeat(200), fields: timed, now });
        const summary = ics.split("\r\n").filter((line) => line.startsWith("SUMMARY") || line.startsWith(" "));

        expect(summary.length).toBeGreaterThan(1);
        expect(summary.every((line) => line.length <= 76)).toBe(true);
    });
});

describe("the guest list", () => {
    it("keeps what it can read and drops what cannot be delivered to", () => {
        const fields = readEvent({
            start: timed.start,
            end: timed.end,
            invitees: [
                { channel: "mail", address: "anna@example.org", name: "Anna", providerId: "dev.note.mail" },
                // No address: nothing to send to, so it is not a row anybody could act on.
                { channel: "mail", name: "Nobody" },
                // The same person twice, once shouted.
                { channel: "mail", address: "ANNA@example.org", name: "Anna again" },
                { channel: "chat", address: "chris", name: "Chris", providerId: "dev.note.rocketchat" },
                "not an invitee at all"
            ]
        });

        expect(fields.invitees.map((invitee) => invitee.address)).toEqual(["anna@example.org", "chris"]);
        expect(fields.invitees[1].channel).toBe("chat");
    });

    it("falls back to the address when there is no name, rather than drawing a blank row", () => {
        const fields = readEvent({ start: timed.start, invitees: [{ address: "someone@example.org" }] });

        expect(fields.invitees[0].name).toBe("someone@example.org");
        expect(fields.invitees[0].channel).toBe("mail");
    });

    it("treats one person on two channels as two invitations", () => {
        expect(inviteeKey({ channel: "mail", address: "a@example.org" })).not.toBe(
            inviteeKey({ channel: "chat", address: "a@example.org" })
        );
    });
});

describe("typing somebody who is not in any book", () => {
    it("reads a mail address as mail and a handle as chat", () => {
        expect(typedContact("anna@example.org")).toEqual({
            channel: "mail",
            address: "anna@example.org",
            name: "anna@example.org"
        });
        expect(typedContact("@chris")).toEqual({ channel: "chat", address: "chris", name: "@chris" });
    });

    it("refuses to guess at anything that is not a way to reach somebody", () => {
        expect(typedContact("Anna")).toBeUndefined();
        expect(typedContact("anna@")).toBeUndefined();
        expect(typedContact("")).toBeUndefined();
    });
});

/**
 * **An export is not an invitation** (ADR 0006, §5.2).
 *
 * The same writer produces both, over the same `UID` space, and the difference between them is the
 * whole of whether a recipient is being *told* about an appointment or *asked* to one. These pin the
 * four properties that separate them, because every one of them was got wrong on the first attempt
 * and none of them is visible in a green build — the file is well-formed and plausible either way.
 */
describe("what an export writes, as opposed to an invitation", () => {
    const invited: EventFields = {
        ...timed,
        uid: "their-uid-9",
        organizer: { name: "Dana", address: "dana@example.test" },
        sequence: 3
    };

    it("publishes rather than requesting, so nobody is invited to a meeting nobody called", () => {
        const ics = writeIcs({ uid: "event-1", title: "Sprint planning", fields: timed, method: "PUBLISH", now });
        expect(ics).toContain("METHOD:PUBLISH");
        expect(ics).not.toContain("METHOD:REQUEST");
    });

    it("carries no ATTENDEE, and asks nobody to RSVP", () => {
        // RFC 5546 forbids ATTENDEE in a PUBLISH, and the guest list of a meeting is not part of
        // "here is when it is" — a copy of it in every message mentioning the meeting is a
        // disclosure nobody asked for.
        const ics = writeIcs({
            uid: "event-1",
            title: "Sprint planning",
            fields: timed,
            method: "PUBLISH",
            organizer: { name: "Alice", address: "alice@note.test" },
            now
        });
        expect(ics).not.toContain("ATTENDEE");
        expect(ics).not.toContain("RSVP=TRUE");
    });

    it("keeps the ORGANIZER, which is a different question from the guest list", () => {
        const ics = writeIcs({
            uid: "event-1",
            title: "Sprint planning",
            fields: timed,
            method: "PUBLISH",
            organizer: { name: "Alice", address: "alice@note.test" },
            now
        });
        expect(ics).toContain('ORGANIZER;CN="Alice":mailto:alice@note.test');
    });

    it("states the event's own SEQUENCE, not zero", () => {
        // A published copy at sequence 0 announces a revision *older* than the one a recipient
        // already holds under that UID — from the invitation they accepted. A client that honours
        // sequence ignores it; one that does not replaces the meeting they are in with a copy that
        // has no ATTENDEE line and therefore no them.
        const ics = writeIcs({
            uid: "their-uid-9",
            title: "Sprint planning",
            fields: invited,
            method: "PUBLISH",
            sequence: invited.sequence,
            now
        });
        expect(ics).toContain("SEQUENCE:3");
    });

    it("round-trips its method, so a reader can tell the two apart", () => {
        const published = parseIcs(
            writeIcs({ uid: "event-1", title: "Sprint planning", fields: timed, method: "PUBLISH", now })
        )[0];
        expect(published?.method).toBe("PUBLISH");
        const requested = parseIcs(writeIcs({ uid: "event-1", title: "Sprint planning", fields: timed, now }))[0];
        expect(requested?.method).toBe("REQUEST");
    });

    it("re-publishes a forwarded meeting under the organizer and UID it already has", () => {
        // Exporting an appointment somebody else called must not make us its organiser: a reply to it
        // has to reach Dana, and it is matched by her UID (ADR 0029).
        const ics = writeIcs({
            uid: invited.uid,
            title: "Sprint planning",
            fields: invited,
            method: "PUBLISH",
            organizer: invited.organizer!,
            sequence: invited.sequence,
            now
        });
        expect(ics).toContain("UID:their-uid-9");
        expect(ics).toContain('ORGANIZER;CN="Dana":mailto:dana@example.test');
    });

    it("still says CANCELLED when the meeting is off", () => {
        const ics = writeIcs({
            uid: "event-1",
            title: "Sprint planning",
            fields: { ...timed, status: "CANCELLED" },
            method: "PUBLISH",
            now
        });
        expect(ics).toContain("STATUS:CANCELLED");
    });
});

/**
 * An invitation to a **series** has to describe the series (ADR 0029).
 *
 * The same failure as an export without its exceptions, on the other producer: a rule alone tells the
 * recipient's calendar the meeting is on the Thursday it was moved off, in a message that is
 * well-formed, so neither end can detect it. `invitationFor` reads the exceptions and hands them to
 * the same `writeIcs`; these pin what that has to produce, without a container in sight.
 */
describe("a series on the wire", () => {
    const series = readEvent({
        start: "2026-08-06T08:00:00.000Z",
        end: "2026-08-06T08:15:00.000Z",
        recurrence: "FREQ=WEEKLY;BYDAY=TH"
    });
    const moved = {
        title: "Standup",
        fields: readEvent({
            start: "2026-08-21T13:00:00.000Z",
            end: "2026-08-21T13:15:00.000Z",
            recurrenceId: "2026-08-20T08:00:00.000Z",
            uid: "standup@note.test"
        })
    };

    it("carries the changed occurrences in a request", () => {
        const ics = writeIcs({
            uid: "standup@note.test",
            title: "Standup",
            fields: series,
            method: "REQUEST",
            overrides: [moved],
            attendees: [{ name: "Ada", address: "ada@example.com" }],
            now
        });

        const components = parseIcs(ics);
        expect(components).toHaveLength(2);
        // One meeting, two components: the second corrects an occurrence of the first rather than
        // adding a second standup on the Friday.
        expect(components.every((one) => one.uid === "standup@note.test")).toBe(true);
        expect(new Date(components[1]!.fields.recurrenceId).toISOString()).toBe("2026-08-20T08:00:00.000Z");
        // The guest list is on the master, where an invitation puts it; the exception is a correction
        // and does not re-ask everybody.
        expect(components[0]!.attendees).toHaveLength(1);
    });

    it("leaves them out of a cancellation, which takes the series with it", () => {
        const ics = writeIcs({
            uid: "standup@note.test",
            title: "Standup",
            fields: series,
            method: "CANCEL",
            overrides: [moved],
            now
        });

        // Cancelling the master under that `UID` cancels the whole series (RFC 5546). Listing the
        // exceptions would be components the recipient has to reconcile against a meeting that is over.
        expect(parseIcs(ics)).toHaveLength(1);
        expect(unfold(ics)).toContain("STATUS:CANCELLED");
    });
});
