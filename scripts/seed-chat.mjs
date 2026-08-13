#!/usr/bin/env node
/**
 * Fills the development RocketChat with the things a chat client has to get right, so the plugin can
 * be looked at against a real conversation rather than against three lines of text.
 *
 * ```
 * docker compose -f infra/docker-compose.test.yaml up -d     # if the targets are not up
 * node scripts/seed-chat.mjs                                 # http://localhost:3000, admin/adminpass
 * ```
 *
 * What it puts there, and why each one is here:
 *
 * - **people**, with display names that differ from their usernames — a client that shows only one of
 *   the two is wrong in a way you cannot see until somebody is called `bo` and `Ben Okafor`;
 * - a **thread**, because a reply that is not in the transcript is the thing RocketChat's own client
 *   spends a whole panel on, and a mirror that flattens it says two people answered each other when
 *   they did not;
 * - a **discussion**, which is a room with a parent room and belongs under it rather than beside it;
 * - **direct messages**, which have no name of their own and are titled after whoever is in them;
 * - a **private channel**, so the three sections of the sidebar all have something in them;
 * - **reactions** by several people on one message, which is how the count and the tooltip get tested;
 * - **uploads**, because RocketChat's retention deletes them and keeping them is the point (§7.7);
 * - a message that is nothing but **formatting**, which is what proves the composer's markdown
 *   survives the round trip through RocketChat's own dialect.
 *
 * Re-running it is safe. Users and rooms that exist are left alone, and a message is posted only if
 * that room does not already contain one with the same text — so the second run adds nothing, and a
 * run after somebody deleted half of it puts back the half that is missing.
 */

import { deflateSync } from "node:zlib";

const URL_BASE = (process.env.SEED_CHAT_URL ?? "http://127.0.0.1:3000").replace(/\/+$/, "");
const ADMIN_USER = process.env.SEED_CHAT_ADMIN ?? "admin";
const ADMIN_PASS = process.env.SEED_CHAT_ADMIN_PASSWORD ?? "adminpass";
/** The password every seeded account gets. These are test accounts on a local container. */
const PASSWORD = process.env.SEED_CHAT_PASSWORD ?? "notepass";

/**
 * The people. `nik` is the account a human signs in as to talk to themselves from a second browser;
 * the other three exist so that a channel has more than one voice in it.
 */
const PEOPLE = [
    { username: "nik", name: "Nik", email: "nik@note.test" },
    { username: "anna", name: "Anna Meier", email: "anna@note.test" },
    { username: "ben", name: "Ben Okafor", email: "ben@note.test" },
    { username: "chris", name: "Chris Lindqvist", email: "chris@note.test" }
];

const EVERYONE = PEOPLE.map((person) => person.username);

/** A tiny PNG, generated rather than embedded so this file stays readable: 64×64, four coloured bands. */
function bandedPng() {
    const width = 64;
    const height = 64;
    const bands = [
        [79, 140, 255],
        [255, 138, 76],
        [72, 199, 142],
        [232, 84, 128]
    ];
    const raw = Buffer.alloc((width * 3 + 1) * height);
    for (let y = 0; y < height; y += 1) {
        const row = y * (width * 3 + 1);
        raw[row] = 0;
        const band = bands[Math.floor(y / (height / bands.length))];
        for (let x = 0; x < width; x += 1) {
            raw.set(band, row + 1 + x * 3);
        }
    }
    const chunk = (type, data) => {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(data.length);
        const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(crc32(body));
        return Buffer.concat([length, body, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // truecolour
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", ihdr),
        chunk("IDAT", deflateSync(raw)),
        chunk("IEND", Buffer.alloc(0))
    ]);
}

let crcTable;
function crc32(buffer) {
    if (!crcTable) {
        crcTable = new Int32Array(256);
        for (let n = 0; n < 256; n += 1) {
            let c = n;
            for (let k = 0; k < 8; k += 1) {
                c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
            }
            crcTable[n] = c;
        }
    }
    let crc = -1;
    for (const byte of buffer) {
        crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
    }
    return (crc ^ -1) >>> 0;
}

/** One signed-in RocketChat account. Every call this script makes goes through one of these. */
class Session {
    constructor(username, auth) {
        this.username = username;
        this.auth = auth;
    }

    /**
     * Signs in, waiting out RocketChat's own rate limiter rather than failing on it: `/login` allows a
     * handful of attempts a minute per address, and this script signs in as five people in a row.
     */
    static async login(username, password) {
        for (let attempt = 0; ; attempt += 1) {
            const response = await fetch(`${URL_BASE}/api/v1/login`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ user: username, password })
            });
            if (response.ok) {
                const body = await response.json();
                return new Session(username, { userId: body.data.userId, token: body.data.authToken });
            }
            if (response.status !== 429 || attempt >= 10) {
                throw new Error(`could not sign in as ${username}: ${response.status}`);
            }
            const wait = Number(response.headers.get("retry-after") ?? 0) * 1000 || 15_000;
            console.log(`rate limited signing in as ${username}; waiting ${Math.round(wait / 1000)}s`);
            await new Promise((resolve) => setTimeout(resolve, wait));
        }
    }

    headers(extra = {}) {
        return { "X-Auth-Token": this.auth.token, "X-User-Id": this.auth.userId, ...extra };
    }

    async get(path) {
        const response = await fetch(`${URL_BASE}/api/v1/${path}`, { headers: this.headers() });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) {
            throw new Error(`GET ${path} → ${response.status} ${body.error ?? ""}`);
        }
        return body;
    }

    /** POST, with the "already exists" family of errors handed back rather than thrown. */
    async post(path, payload) {
        const response = await fetch(`${URL_BASE}/api/v1/${path}`, {
            method: "POST",
            headers: this.headers({ "content-type": "application/json" }),
            body: JSON.stringify(payload)
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) {
            return { ok: false, error: body.error ?? body.errorType ?? String(response.status), body };
        }
        return { ok: true, ...body };
    }

    async upload(roomId, filename, contentType, bytes) {
        const form = new FormData();
        form.append("file", new Blob([bytes], { type: contentType }), filename);
        const response = await fetch(`${URL_BASE}/api/v1/rooms.upload/${roomId}`, {
            method: "POST",
            headers: this.headers(),
            body: form
        });
        if (!response.ok) {
            throw new Error(`upload to ${roomId} → ${response.status}`);
        }
        return response.json();
    }
}

const admin = await Session.login(ADMIN_USER, ADMIN_PASS);
const sessions = new Map([[ADMIN_USER, admin]]);

/**
 * Turns RocketChat's REST rate limiter off for the duration.
 *
 * It allows ten calls a minute per endpoint by default, which is the right setting for a server on
 * the internet and makes seeding a conversation take an hour. This is a local test container that
 * exists to be filled with test data; the setting is left off, which is also what makes a re-run of
 * this script — every message re-checked against the room's history — finish in seconds.
 */
async function relaxRateLimits() {
    await admin.post("settings/API_Enable_Rate_Limiter", { value: false });
}

async function ensurePeople() {
    const existing = new Set((await admin.get("users.list?count=100")).users.map((user) => user.username));
    for (const person of PEOPLE) {
        if (!existing.has(person.username)) {
            const result = await admin.post("users.create", {
                ...person,
                password: PASSWORD,
                // Verified and not required to change it: a password prompt on first sign-in is one
                // more step between a developer and the thing they are trying to look at.
                verified: true,
                requirePasswordChange: false,
                joinDefaultChannels: true,
                roles: ["user"]
            });
            console.log(result.ok ? `created ${person.username}` : `${person.username}: ${result.error}`);
        }
        sessions.set(person.username, await Session.login(person.username, PASSWORD));
    }
}

/** A channel, private group or discussion, created if it is missing. Returns its room id. */
async function ensureRoom(kind, name, options = {}) {
    const listing = kind === "p" ? "groups.info" : "channels.info";
    const found = await admin.get(`${listing}?roomName=${encodeURIComponent(name)}`).catch(() => undefined);
    const room = found?.channel ?? found?.group;
    if (room) {
        await addMembers(kind, room._id, options.members ?? EVERYONE);
        return room._id;
    }
    const created = await admin.post(kind === "p" ? "groups.create" : "channels.create", {
        name,
        members: options.members ?? EVERYONE
    });
    if (!created.ok) {
        throw new Error(`could not create ${name}: ${created.error}`);
    }
    console.log(`created #${name}`);
    return (created.channel ?? created.group)._id;
}

async function addMembers(kind, roomId, members) {
    for (const member of members) {
        await admin.post(kind === "p" ? "groups.invite" : "channels.invite", {
            roomId,
            username: member
        });
    }
}

/** A discussion under a parent room — RocketChat's own name for a room that has a `prid`. */
async function ensureDiscussion(parentId, name, members) {
    // Looked up by parent and display name rather than by name: RocketChat gives a discussion a random
    // slug for its `name` and keeps what you typed in `fname`, so `channels.info?roomName=` never finds
    // one and the first version of this script created a fresh discussion on every run.
    const rooms = (await admin.get("rooms.get")).update ?? [];
    const found = rooms.find((room) => room.prid === parentId && room.fname === name);
    if (found) {
        return found._id;
    }
    const created = await admin.post("rooms.createDiscussion", {
        prid: parentId,
        t_name: name,
        users: members
    });
    if (!created.ok) {
        throw new Error(`could not create the discussion ${name}: ${created.error}`);
    }
    console.log(`created the discussion “${name}”`);
    return created.discussion._id;
}

async function ensureDirect(from, to) {
    const session = sessions.get(from);
    const created = await session.post("im.create", { username: to });
    if (!created.ok) {
        throw new Error(`could not open the direct message ${from} → ${to}: ${created.error}`);
    }
    return created.room._id;
}

/** Every message already in a room, so a second run of this script adds nothing. */
async function historyOf(roomId) {
    const body = await admin.get(`chat.syncMessages?roomId=${roomId}&lastUpdate=1970-01-01T00:00:00.000Z`);
    return body.result?.updated ?? [];
}

/**
 * Posts `text` as `username`, unless that room already has a message with exactly this text.
 *
 * Returns the message id either way, so a thread's replies and a message's reactions can be attached
 * to what is there rather than only to what this run created.
 */
async function say(roomId, username, text, options = {}) {
    const history = options.history ?? (await historyOf(roomId));
    const existing = history.find((message) => message.msg === text && message.tmid === options.threadId);
    if (existing) {
        return existing._id;
    }
    const session = sessions.get(username);
    const result = await session.post("chat.sendMessage", {
        message: { rid: roomId, msg: text, ...(options.threadId ? { tmid: options.threadId } : {}) }
    });
    if (!result.ok) {
        throw new Error(`${username} could not post to ${roomId}: ${result.error}`);
    }
    return result.message._id;
}

async function react(messageId, username, emoji) {
    const session = sessions.get(username);
    await session.post("chat.react", { messageId, emoji, shouldReact: true });
}

async function ensureUpload(roomId, filename, contentType, bytes, description) {
    const history = await historyOf(roomId);
    if (history.some((message) => message.file?.name === filename)) {
        return;
    }
    await admin.upload(roomId, filename, contentType, bytes);
    if (description) {
        await say(roomId, "admin", description);
    }
    console.log(`uploaded ${filename}`);
}

await relaxRateLimits();
await ensurePeople();

const general = await ensureRoom("c", "general");
const deployments = await ensureRoom("c", "deployments");
const random = await ensureRoom("c", "random");
const leadership = await ensureRoom("p", "leadership", { members: ["nik", "anna"] });
const rollback = await ensureDiscussion(deployments, "Rollback plan for 4.2", ["nik", "anna", "ben"]);
const withNik = await ensureDirect(ADMIN_USER, "nik");
const withAnna = await ensureDirect(ADMIN_USER, "anna");

// #general: the formatting showcase, and enough conversation around it to look like a channel.
await say(general, "anna", "Morning! Standup in ten.");
await say(general, "ben", "On my way — the coffee machine is having a moment.");
const formatting = await say(
    general,
    "anna",
    [
        "Here is everything the composer has to survive:",
        "",
        "**bold**, *italic*, ~~struck through~~ and `inline code`.",
        "",
        "- a list item",
        "- another one, with a [link](https://example.com/handbook)",
        "",
        "> and a quotation, which people do use",
        "",
        "```js",
        "const answer = 42;",
        "```"
    ].join("\n")
);
await react(formatting, "ben", ":tada:");
await react(formatting, "chris", ":tada:");
await react(formatting, "nik", ":eyes:");

// #deployments: the thread. RocketChat shows the parent in the channel with a reply count on it and
// keeps the replies in a panel; a mirror that ignores `tmid` puts all five in the transcript.
const deploy = await say(deployments, "ben", "Deploy 4.2 is out. Watching the error rate.");
await react(deploy, "anna", ":rocket:");
await react(deploy, "nik", ":rocket:");
await react(deploy, "chris", ":thumbsup:");
const threadHistory = await historyOf(deployments);
await say(deployments, "anna", "Error rate looks flat so far.", { threadId: deploy, history: threadHistory });
await say(deployments, "chris", "Latency is up ~40ms on the search endpoint though.", {
    threadId: deploy,
    history: threadHistory
});
await say(deployments, "ben", "That is the new index warming. Should settle within the hour.", {
    threadId: deploy,
    history: threadHistory
});
await say(deployments, "nik", "Noted — I will check again after lunch.", {
    threadId: deploy,
    history: threadHistory
});
await say(deployments, "chris", "Unrelated: staging is on 4.3-rc1 now.");

await say(rollback, "anna", "If we do have to roll back, the migration is reversible up to 4.2.3.");
await say(rollback, "ben", "Agreed. Beyond that we would have to restore from a snapshot.");

// #random: an upload, because a picture in a channel is a File container here and the retention that
// deletes it upstream is the reason this plugin keeps it (§7.7).
await ensureUpload(random, "bands.png", "image/png", bandedPng(), "The palette we settled on.");
await say(random, "chris", "Lunch?");
await say(random, "nik", "Yes. Somewhere with a roof this time.");

await say(leadership, "anna", "Budget review moved to Thursday.");
await say(leadership, "nik", "Thanks — I will bring the hiring plan.");

await say(withNik, ADMIN_USER, "This is your own second account. Talk to yourself here.");
await say(withNik, "nik", "Hello from the other browser.");
await say(withAnna, "anna", "Can you look at the deploy thread when you get a moment?");
await say(withAnna, ADMIN_USER, "Reading it now.");

console.log(`\nRocketChat is at ${URL_BASE}`);
console.log(`  admin account:  ${ADMIN_USER} / ${ADMIN_PASS}`);
for (const person of PEOPLE) {
    console.log(`  ${person.username.padEnd(6)} ${person.name.padEnd(16)} ${person.username} / ${PASSWORD}`);
}
