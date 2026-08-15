#!/usr/bin/env node
/**
 * Puts a working calendar into a running development instance: this month, so the three views have
 * something to draw, and **fourteen months of history**, so the year/month folders have something to
 * organise.
 *
 * ```
 * npm run dev                       # the instance this writes into
 * node scripts/seed-calendar.mjs    # signs in as the admin account and writes
 * ```
 *
 * The near entries are chosen so that every part of the three views is exercised:
 *
 * - **a standup every weekday**, fifteen minutes at 09:30 — the case that shows whether a short block
 *   is still legible, and the reason the week view has a minimum height per event;
 * - **two meetings that overlap** on the same afternoon, which is what a day column looks like when
 *   it is wrong;
 * - **an all-day, multi-day trip**, which lives in the band above the hours rather than as a column
 *   of blocks, and spans a week boundary so the month grid has to draw it as two flagged halves;
 * - **a public holiday**, a one-day all-day entry;
 * - **an evening event** late enough to be below the fold when the grid opens on the working day;
 * - **one with a location and notes**, since those are the two fields an embedded event shows.
 *
 * The history is there for a different reason: a calendar's entries are its children, so without the
 * folders a year-old calendar is a tree row that opens into a thousand appointments. It writes a
 * weekly meeting, a monthly close, quarterly reviews and a scattering of one-offs back through last
 * year — enough that the sidebar shows `2025 → November → …` and that paging backwards lands on
 * something.
 *
 * **Everything is filed** under `calendar / year / month`, the same way the plugin files what the
 * views create: the folders carry `{ period, year, month }` in their config, which is what the plugin
 * matches on — never the title, which is a label in whatever locale wrote it.
 *
 * Dates are relative to the day it runs — a fixture pinned to 2026 is a fixture nobody can see — and
 * everything lands in one calendar container, so deleting that row undoes the whole run. Re-running
 * is safe: entries are matched by title and starting day across the whole subtree, and an existing
 * one is left alone.
 */

const BASE = (process.env.SEED_NOTE_URL ?? "http://127.0.0.1:4242").replace(/\/+$/, "");
const EMAIL = process.env.SEED_NOTE_EMAIL ?? "admin@note.local";
const PASSWORD = process.env.SEED_NOTE_PASSWORD ?? "admin";
/** Only the folder *labels*; the plugin matches folders on their config, not on these. */
const LOCALE = process.env.SEED_NOTE_LOCALE ?? "en-US";

/** The calendar everything below goes into. */
const CALENDAR = "Work calendar";
const PERIOD = "calendar-period";
const EVENT = "calendar-event";

let accessToken = "";

async function api(path, init = {}) {
    const response = await fetch(`${BASE}${path}`, {
        ...init,
        headers: {
            authorization: `Bearer ${accessToken}`,
            ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
            ...init.headers
        }
    });
    if (!response.ok) {
        throw new Error(`${init.method ?? "GET"} ${path} -> ${response.status} ${await response.text()}`);
    }
    return response.status === 204 ? undefined : response.json();
}

async function signIn() {
    const response = await fetch(`${BASE}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: EMAIL, password: PASSWORD })
    });
    if (!response.ok) {
        throw new Error(`could not sign in as ${EMAIL}: ${response.status} ${await response.text()}`);
    }
    accessToken = (await response.json()).accessToken;
}

async function children(id) {
    const items = [];
    let cursor;
    do {
        const page = await api(`/api/containers/${id}/children?limit=200${cursor ? `&after=${cursor}` : ""}`);
        items.push(...page.items);
        cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return items;
}

// --- dates, relative to today --------------------------------------------------------------------

const today = new Date();
today.setHours(0, 0, 0, 0);

/** `offset` days from today, at a local time of day. */
function at(offset, hours, minutes = 0) {
    const date = new Date(today);
    date.setDate(date.getDate() + offset);
    date.setHours(hours, minutes, 0, 0);
    return date.toISOString();
}

/** `offset` days from today as `YYYY-MM-DD`, which is how an all-day entry is stored. */
function day(offset) {
    const date = new Date(today);
    date.setDate(date.getDate() + offset);
    return stamp(date);
}

function stamp(date) {
    const month = `${date.getMonth() + 1}`.padStart(2, "0");
    return `${date.getFullYear()}-${month}-${`${date.getDate()}`.padStart(2, "0")}`;
}

/** The offsets of this week's weekdays, Monday to Friday, counted from today. */
function weekdayOffsets() {
    const monday = -((today.getDay() + 6) % 7);
    return [0, 1, 2, 3, 4].map((index) => monday + index);
}

function event(title, fields) {
    return { title, config: { allDay: false, location: "", notes: "", source: null, ...fields } };
}

/** An instant on a given date, for the history, which counts in months rather than in days. */
function on(date, hours, minutes = 0) {
    const copy = new Date(date);
    copy.setHours(hours, minutes, 0, 0);
    return copy.toISOString();
}

// --- this month ----------------------------------------------------------------------------------

const near = [
    ...weekdayOffsets().map((offset) =>
        event("Standup", { start: at(offset, 9, 30), end: at(offset, 9, 45), location: "Jitsi" })
    ),
    event("Review: export pipeline", {
        start: at(0, 14),
        end: at(0, 15, 30),
        location: "Raum 1.204",
        notes: "Bring the ADR and the numbers from the last run.\n\nOpen question: who owns pagination?"
    }),
    event("Interview (overlaps the review on purpose)", { start: at(0, 15), end: at(0, 16) }),
    event("Sprint planning", { start: at(3, 11), end: at(3, 12, 30), location: "Raum 0.108" }),
    event("Bibliothek: Rückgabe", { start: day(1), end: day(1), allDay: true, notes: "Zwei Bücher." }),
    event("Konferenzreise", {
        start: day(4),
        end: day(7),
        allDay: true,
        location: "Karlsruhe",
        notes: "Zug 07:12 ab Stuttgart Hbf."
    }),
    event("Konzert", { start: at(2, 20), end: at(2, 22, 30), location: "Theaterhaus" }),
    event("Retro (last week)", { start: at(-4, 16), end: at(-4, 17) }),
    event("Semesterbeginn", { start: day(34), end: day(34), allDay: true }),
    event("Zahnarzt", { start: at(9, 8, 15), end: at(9, 9), location: "Königstraße 3" })
];

// --- the past ------------------------------------------------------------------------------------

/** How far back the history goes. Fourteen months, so it crosses a new year whenever this is run. */
const historyMonths = 14;

const oneOffs = [
    "Jahresgespräch",
    "Umzug Serverraum",
    "Workshop: Barrierefreiheit",
    "Betriebsversammlung",
    "Kundentermin Nord",
    "Schulung: Datenschutz",
    "Hausarzt",
    "Elternabend",
    "Weihnachtsfeier",
    "Inventur",
    "Zahnreinigung",
    "Vortrag: CRDTs in der Praxis",
    "Optiker",
    "Fahrradwerkstatt"
];

const trips = ["Klausurtagung", "Messe Frankfurt", "Kundenbesuch München"];

function history() {
    const entries = [];
    const first = new Date(today.getFullYear(), today.getMonth() - historyMonths, 1);

    // A weekly team meeting, every Monday from then until last week: the backbone that makes a month
    // folder look like a month somebody actually lived.
    const monday = new Date(first);
    monday.setDate(monday.getDate() + ((8 - monday.getDay()) % 7));
    for (let week = 0; ; week += 1) {
        const date = new Date(monday);
        date.setDate(date.getDate() + week * 7);
        if (date >= today) {
            break;
        }
        entries.push(event("Team-Meeting", { start: on(date, 10), end: on(date, 11), location: "Raum 1.204" }));
    }

    for (let month = 0; month < historyMonths; month += 1) {
        const when = new Date(today.getFullYear(), today.getMonth() - historyMonths + month, 1);

        // The 25th, or thereabouts: a monthly close, so every folder has at least one thing in it.
        const close = new Date(when.getFullYear(), when.getMonth(), 25);
        entries.push(event("Monatsabschluss", { start: on(close, 16), end: on(close, 17, 30) }));

        // A quarterly review, and a trip in the same quarter.
        if (when.getMonth() % 3 === 0) {
            const review = new Date(when.getFullYear(), when.getMonth(), 12);
            entries.push(
                event("Quartalsbericht", { start: on(review, 9), end: on(review, 12), location: "Raum 0.108" })
            );
            const trip = trips[(when.getMonth() / 3) % trips.length];
            const leaves = new Date(when.getFullYear(), when.getMonth(), 18);
            const returns = new Date(when.getFullYear(), when.getMonth(), 20);
            entries.push(
                event(trip, {
                    start: stamp(leaves),
                    end: stamp(returns),
                    allDay: true,
                    location: trip.split(" ")[1] ?? ""
                })
            );
        }

        // And one thing that only happened once, so the months are not identical.
        const oneOff = oneOffs[month % oneOffs.length];
        const when8 = new Date(when.getFullYear(), when.getMonth(), 8);
        entries.push(event(oneOff, { start: on(when8, 14), end: on(when8, 15), location: "" }));
    }

    return entries;
}

// --- filing --------------------------------------------------------------------------------------

/**
 * `calendar / 2026 / August`, created on demand and put in its chronological place.
 *
 * The same rule the plugin uses, and deliberately the same shape: the folder carries the period in
 * its config, and the position is worked out from the folders already there rather than appended,
 * because the history is written oldest-first but a re-run may add a year before an existing one.
 */
const folders = new Map();

async function folderFor(parentId, period, siblingsOf) {
    const key = `${parentId}:${period.year}:${period.month ?? "-"}`;
    const cached = folders.get(key);
    if (cached) {
        return cached;
    }

    const siblings = await siblingsOf();
    const periods = siblings
        .filter((child) => child.type === PERIOD && typeof child.config?.year === "number")
        .map((child) => ({ child, year: child.config.year, month: child.config.month ?? -1 }));

    const rank = (a) => a.year * 100 + a.month;
    const mine = rank({ year: period.year, month: period.month ?? -1 });
    const match = periods.find((entry) => rank(entry) === mine);
    if (match) {
        folders.set(key, match.child);
        return match.child;
    }

    const title =
        period.month === undefined
            ? String(period.year)
            : new Intl.DateTimeFormat(LOCALE, { month: "long" }).format(new Date(period.year, period.month, 1));

    let created = await api("/api/containers", {
        method: "POST",
        body: JSON.stringify({
            type: PERIOD,
            parentId,
            title,
            config:
                period.month === undefined
                    ? { period: "year", year: period.year }
                    : { period: "month", year: period.year, month: period.month }
        })
    });

    const index = periods.filter((entry) => rank(entry) < mine).length;
    if (index < periods.length) {
        created = await api(`/api/containers/${created.id}/move`, {
            method: "POST",
            body: JSON.stringify({ parentId, index })
        });
    }

    folders.set(key, created);
    return created;
}

async function main() {
    await signIn();
    const [root] = await api("/api/containers/roots");

    const top = await children(root.id);
    const calendar =
        top.find((child) => child.title === CALENDAR && child.type === "calendar") ??
        (await api("/api/containers", {
            method: "POST",
            body: JSON.stringify({ type: "calendar", parentId: root.id, title: CALENDAR })
        }));

    // What is already there, wherever it is: loose in the calendar, or filed under a year and month.
    const seen = new Set();
    const loose = [];
    const years = await children(calendar.id);
    for (const child of years) {
        if (child.type === EVENT) {
            seen.add(`${child.title}@${String(child.config?.start ?? "").slice(0, 10)}`);
            loose.push(child);
            continue;
        }
        if (child.type !== PERIOD) {
            continue;
        }
        for (const month of await children(child.id)) {
            const inside = month.type === PERIOD ? await children(month.id) : [month];
            for (const entry of inside) {
                if (entry.type === EVENT) {
                    seen.add(`${entry.title}@${String(entry.config?.start ?? "").slice(0, 10)}`);
                }
            }
        }
    }

    const entries = [...history(), ...near].sort((a, b) =>
        String(a.config.start).localeCompare(String(b.config.start))
    );

    let added = 0;
    for (const entry of entries) {
        const key = `${entry.title}@${String(entry.config.start).slice(0, 10)}`;
        if (seen.has(key)) {
            continue;
        }
        const begins = new Date(entry.config.start);
        const year = await folderFor(calendar.id, { year: begins.getFullYear() }, () => children(calendar.id));
        const month = await folderFor(year.id, { year: begins.getFullYear(), month: begins.getMonth() }, () =>
            children(year.id)
        );
        await api("/api/containers", {
            method: "POST",
            body: JSON.stringify({ type: EVENT, parentId: month.id, ...entry })
        });
        seen.add(key);
        added += 1;
    }

    // Anything left lying directly in the calendar goes into a folder too. An earlier run of this
    // script wrote entries before the folders existed, and a fixture calendar whose tree opens with
    // fourteen loose entries above the years demonstrates the opposite of the point. Only this
    // calendar, which is entirely this script's own doing — the plugin's "File loose entries" action
    // is the deliberate, confirmed version for a calendar somebody actually keeps.
    let filed = 0;
    for (const child of loose) {
        const begins = new Date(child.config?.start ?? "");
        if (Number.isNaN(begins.getTime())) {
            continue;
        }
        const year = await folderFor(calendar.id, { year: begins.getFullYear() }, () => children(calendar.id));
        const month = await folderFor(year.id, { year: begins.getFullYear(), month: begins.getMonth() }, () =>
            children(year.id)
        );
        await api(`/api/containers/${child.id}/move`, {
            method: "POST",
            body: JSON.stringify({ parentId: month.id })
        });
        filed += 1;
    }

    console.log(`${CALENDAR}: ${added} new ${added === 1 ? "entry" : "entries"} across ${folders.size} folders.`);
    if (filed > 0) {
        console.log(`Filed ${filed} that were lying loose in the calendar from an earlier run.`);
    }
    console.log("Expand it in the sidebar: years, then months. The month view opens on today.");
}

await main();
