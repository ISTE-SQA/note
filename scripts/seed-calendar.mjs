#!/usr/bin/env node
/**
 * Puts a month of plausible entries into a running development instance, so the calendar (§7.9) can
 * be looked at against a working week rather than against an empty grid.
 *
 * ```
 * npm run dev                       # the instance this writes into
 * node scripts/seed-calendar.mjs    # signs in as the admin account and writes
 * ```
 *
 * The entries are chosen so that every part of the three views has something to draw:
 *
 * - **a standup every weekday**, fifteen minutes at 09:30 — the case that shows whether a short block
 *   is still legible, and the reason the week view has a minimum height per event;
 * - **two meetings that overlap** on the same afternoon, which is what a day column looks like when
 *   it is wrong;
 * - **an all-day, multi-day trip**, which lives in the band above the hours rather than as a column
 *   of blocks, and spans a week boundary so the month grid has to draw it twice;
 * - **a public holiday**, a one-day all-day entry;
 * - **an evening event** late enough to be below the fold when the grid opens on the working day;
 * - **one in the past and one next month**, so paging backwards and forwards is not paging into
 *   nothing;
 * - **one with a location and notes**, since those are the two fields an embedded event shows.
 *
 * Dates are relative to the day it runs — a fixture pinned to 2026 is a fixture nobody can see — and
 * everything lands in one calendar container, so deleting that row undoes the whole run. Re-running
 * is safe: entries are matched by title and starting day, and an existing one is left alone.
 */

const BASE = (process.env.SEED_NOTE_URL ?? "http://127.0.0.1:4242").replace(/\/+$/, "");
const EMAIL = process.env.SEED_NOTE_EMAIL ?? "admin@note.local";
const PASSWORD = process.env.SEED_NOTE_PASSWORD ?? "admin";

/** The calendar everything below goes into. */
const CALENDAR = "Work calendar";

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
    const month = `${date.getMonth() + 1}`.padStart(2, "0");
    return `${date.getFullYear()}-${month}-${`${date.getDate()}`.padStart(2, "0")}`;
}

/** The offsets of this week's weekdays, Monday to Friday, counted from today. */
function weekdayOffsets() {
    const monday = -((today.getDay() + 6) % 7);
    return [0, 1, 2, 3, 4].map((index) => monday + index);
}

function event(title, fields) {
    return {
        title,
        config: { allDay: false, location: "", notes: "", source: null, ...fields }
    };
}

const entries = [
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

async function main() {
    await signIn();
    const [root] = await api("/api/containers/roots");

    const children = await api(`/api/containers/${root.id}/children?limit=200`);
    const calendar =
        children.items.find((child) => child.title === CALENDAR && child.type === "calendar") ??
        (await api("/api/containers", {
            method: "POST",
            body: JSON.stringify({ type: "calendar", parentId: root.id, title: CALENDAR })
        }));

    const existing = await api(`/api/containers/${calendar.id}/children?limit=500`);
    const seen = new Set(
        existing.items.map((item) => `${item.title}@${String(item.config?.start ?? "").slice(0, 10)}`)
    );

    let added = 0;
    for (const entry of entries) {
        const key = `${entry.title}@${String(entry.config.start).slice(0, 10)}`;
        if (seen.has(key)) {
            continue;
        }
        await api("/api/containers", {
            method: "POST",
            body: JSON.stringify({ type: "calendar-event", parentId: calendar.id, ...entry })
        });
        added += 1;
    }

    console.log(`${CALENDAR}: ${added} new ${added === 1 ? "entry" : "entries"}, ${seen.size} already there.`);
    console.log("Open it from the sidebar; the month view opens on today.");
}

await main();
