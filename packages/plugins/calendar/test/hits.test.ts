import { manifest } from "../manifest";
import { calendarOfHit } from "../src/lib/hits";
import plugin from "../src/index";
import { describe, expect, it } from "vitest";

/**
 * What a search result for an appointment says, and where clicking it goes (ADR 0060, ADR 0064).
 *
 * Both halves were missing and both were the same omission: the platform's index finds an event
 * perfectly well, and everything downstream of the finding treated it as a container with a name
 * rather than as a date in a calendar.
 */

const home = { id: "root", title: "Home", type: "directory" };
const work = { id: "cal", title: "Work calendar", type: "calendar" };
const year = { id: "y", title: "2026", type: "calendar-period" };
const month = { id: "m", title: "August", type: "calendar-period" };

/** As the shell hands it over: already cut below the scope and at the capturing calendar. */
function location(entries: { id: string; title: string; type: string }[]) {
    return { entries, text: entries.map((entry) => entry.title).join(" / "), here: false };
}

describe("calendarOfHit", () => {
    it("names the calendar and not the folders this plugin files entries under", () => {
        // "It is in August, in 2026, in my work calendar" is not a thing anybody says, and the month
        // is spelled out on the row already — as the date, which is what the reader came for.
        expect(calendarOfHit(location([work, year, month]))).toBe("Work calendar");
    });

    it("says nothing inside the calendar's own panel", () => {
        // The shell has cut everything at or above the searched container, which for a `Ctrl+F` in a
        // calendar is the calendar. What is left is filing, and filing is not a place.
        expect(calendarOfHit(location([year, month]))).toBe("");
    });

    it("keeps whatever is above a calendar the capture did not reach", () => {
        // An ancestry the ACL trimmed, or a hit whose calendar is not in the path at all: the row
        // still says where it is rather than deciding it knows better and saying nothing.
        expect(calendarOfHit(location([home, work, year]))).toBe("Home / Work calendar");
    });
});

/**
 * The claim `searchCapture` makes, checked against the code that has to keep it — the same check the
 * mail and rocketchat packages make, and here for the same reason: the server holds the manifest and
 * has never seen a `ContainerTypeImpl`, so only a package with both halves in scope can make it.
 */
describe("search capture", () => {
    const declared = manifest.containerTypes.filter(
        (type) => (type as { searchCapture?: boolean }).searchCapture === true
    );

    it("is declared by the calendar and by nothing else", () => {
        // Not the periods: the outermost capturing ancestor wins, so August would change nothing, and
        // that it would change nothing is the reason it is wrong — a month is a shelf, not a calendar.
        expect(declared.map((type) => type.type)).toEqual(["calendar"]);
    });

    it("is backed by a reveal on every type that declares it", () => {
        for (const type of declared) {
            const impl = plugin.containerTypes.find((candidate) => candidate.type === type.type);
            expect(impl, `${type.type} declares searchCapture but has no implementation`).toBeDefined();
            expect(impl?.reveal, `${type.type} declares searchCapture without a reveal`).toBeTypeOf("function");
        }
    });

    it("draws an event's own row, wherever it was found", () => {
        // Declared on the event rather than on the calendar: a row is drawn by whoever declared the
        // hit's type, so a hit from a folder's panel or from the palette gets this one too.
        expect(plugin.containerTypes.find((type) => type.type === "calendar-event")?.renderHit).toBeDefined();
    });
});
