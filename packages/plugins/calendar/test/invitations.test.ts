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
