#!/usr/bin/env node
/**
 * Puts a table and a workflow into a running development instance, so the two container types with
 * nothing to look at have something to look at.
 *
 * ```
 * npm run dev                      # the instance this writes into
 * node scripts/seed-samples.mjs    # signs in as the admin account and writes
 * ```
 *
 * `seed-mail.mjs` and `seed-wiki.mjs` fill an *external* system and let a mirror bring it in;
 * `seed-drawings.mjs` and this one have no upstream, so they speak the platform's own two protocols —
 * REST for the containers and the markdown, the `sync` WebSocket channel for the CRDT documents. The
 * frame codec and the socket dance below are the same twenty lines `seed-drawings.mjs` carries, for
 * the same reason: a seed script is not worth a build step.
 *
 * What it makes, and what each one is for:
 *
 * - **Sprint board** — the ordinary table. A header row, four columns with widths that add up, one
 *   centred column, and enough rows to see the grid behave when a pane is narrowed.
 * - **Pipes and newlines** — the same table model's one real claim, made visible: a cell holding a
 *   `|`, a cell holding three lines, and a right-aligned column of numbers. None of it is escaped,
 *   because none of it is text with separators in it. Copy any cell into a GFM table and it breaks.
 * - **Summarise arriving mail** — the worked example of ADR 0037, as a graph: mail arrives, its text
 *   is read, a model fills a shape, and a branch decides whether that is worth a notification. It is
 *   left **disabled**, because a sample that fires against somebody's real mail and their real model
 *   the moment it is seeded is not a sample.
 * - **Say when a drawing appears** — three nodes and no model at all, which is the other half of the
 *   canvas worth seeing: a trigger filtered by container type, and the expression language doing the
 *   work a whole node kind would otherwise cost. Also disabled.
 * - **About these samples** — the page the two tables live *on*, and which names the other two. A
 *   table's `creatableIn` is a document, not a directory, so this is the containment rule (§2.3)
 *   arranging the seed rather than the other way round.
 *
 * Re-running it is safe and conservative. Containers are matched by title inside the seeded
 * directory, nodes and edges are written only when their id is absent, and a cell is filled only when
 * it is empty — so a table somebody has typed into and a canvas somebody has rearranged both survive
 * a second run. To start over, delete the directory and run it again.
 */

import { LoroDoc, LoroMap, LoroMovableList, LoroText } from "loro-crdt";

const BASE = (process.env.SEED_NOTE_URL ?? "http://127.0.0.1:4242").replace(/\/+$/, "");
const EMAIL = process.env.SEED_NOTE_EMAIL ?? "admin@note.local";
const PASSWORD = process.env.SEED_NOTE_PASSWORD ?? "admin";

/** The directory everything below is created in, so one deletion undoes the whole run. */
const HOME = "Samples";

// --- the platform's REST half -------------------------------------------------------------------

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

/** The container with this title under `parentId`, created if it is not there yet. */
async function ensure(type, title, parentId) {
    const children = await api(`/api/containers/${parentId}/children?limit=200`);
    const existing = children.items.find((child) => child.title === title && child.type === type);
    if (existing) {
        return { container: existing, made: false };
    }
    return {
        container: await api("/api/containers", { method: "POST", body: JSON.stringify({ type, parentId, title }) }),
        made: true
    };
}

// --- the platform's CRDT half -------------------------------------------------------------------

/**
 * Opens the container's document over the `sync` channel, lets `write` change it, and sends what
 * changed. `write` answers whether it changed anything, and nothing is sent when it did not — an
 * empty `export` is 22 bytes rather than none, so the bytes cannot be asked.
 *
 * The socket is the only way in: a CRDT document is not a row the API can `PUT`, and the server is
 * the one holding the authoritative copy. So this does exactly what a browser does — hello, subscribe,
 * import the snapshot it is given, make its edits, and send back an update computed against the
 * version it started from.
 */
async function editDocument(containerId, write) {
    const socket = new WebSocket(`${BASE.replace(/^http/, "ws")}/api/ws`);
    socket.binaryType = "arraybuffer";
    const doc = new LoroDoc();
    try {
        await new Promise((resolve, reject) => {
            socket.addEventListener("open", resolve, { once: true });
            socket.addEventListener("error", () => reject(new Error("the socket would not open")), { once: true });
        });
        socket.send(
            JSON.stringify({ channel: "system", type: "hello", accessToken, clientId: `seed-samples-${process.pid}` })
        );
        await waitFor(socket, (message) => message.type === "welcome");
        socket.send(JSON.stringify({ channel: "sync", type: "subscribe", containerId }));

        // The snapshot arrives as a binary frame *before* the `subscribed` acknowledgement, so waiting
        // for the acknowledgement is enough to know the bytes are already in hand.
        const snapshots = [];
        const collect = (event) => {
            if (typeof event.data !== "string") {
                const frame = decodeFrame(new Uint8Array(event.data));
                if (frame?.header.containerId === containerId) {
                    snapshots.push(frame.payload);
                }
            }
        };
        socket.addEventListener("message", collect);
        await waitFor(socket, (message) => message.type === "subscribed" && message.containerId === containerId);
        socket.removeEventListener("message", collect);
        for (const payload of snapshots) {
            if (payload.length > 0) {
                doc.import(payload);
            }
        }

        const before = doc.version();
        if (!write(doc)) {
            return false;
        }
        doc.commit();
        const update = doc.export({ mode: "update", from: before });
        socket.send(encodeFrame({ channel: "sync", type: "update", containerId }, update));
        // Nothing acknowledges an update, by design (§4). A short wait is enough for the server to have
        // read the frame off the socket before it is closed under it.
        await new Promise((resolve) => setTimeout(resolve, 300));
        return true;
    } finally {
        socket.close();
    }
}

function waitFor(socket, matches, timeout = 15000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            socket.removeEventListener("message", listener);
            reject(new Error("the server said nothing in time"));
        }, timeout);
        const listener = (event) => {
            if (typeof event.data !== "string") {
                return;
            }
            const message = JSON.parse(event.data);
            if (message.type === "error" || message.type === "syncError") {
                clearTimeout(timer);
                socket.removeEventListener("message", listener);
                reject(new Error(`${message.code}: ${message.message}`));
                return;
            }
            if (matches(message)) {
                clearTimeout(timer);
                socket.removeEventListener("message", listener);
                resolve(message);
            }
        };
        socket.addEventListener("message", listener);
    });
}

/** `packages/protocol/src/frames.ts`, in the twenty lines of it this script needs. */
function encodeFrame(header, payload) {
    const headerBytes = new TextEncoder().encode(JSON.stringify(header));
    const frame = new Uint8Array(3 + headerBytes.length + payload.length);
    frame[0] = 1;
    frame[1] = (headerBytes.length >> 8) & 0xff;
    frame[2] = headerBytes.length & 0xff;
    frame.set(headerBytes, 3);
    frame.set(payload, 3 + headerBytes.length);
    return frame;
}

function decodeFrame(data) {
    if (data.length < 3 || data[0] !== 1) {
        return undefined;
    }
    const length = (data[1] << 8) | data[2];
    return {
        header: JSON.parse(new TextDecoder().decode(data.subarray(3, 3 + length))),
        payload: data.subarray(3 + length)
    };
}

// --- tables ---------------------------------------------------------------------------------------

/**
 * `packages/plugins/table/src/model.ts`, in the part that writes — with the ids handed in rather than
 * generated, which is what makes a second run recognise the grid it wrote the first time.
 *
 * Column widths are the *shares* the model asks for: percentages of the table's width, normalised so
 * they add up to a hundred, so narrowing the pane narrows every column by the same fraction.
 */
function fillTable(doc, { columns, rows, headerRow = true }) {
    let changed = false;
    const columnList = doc.getMovableList("columns");
    const rowList = doc.getMovableList("rows");
    const cells = doc.getMap("cells");

    const present = (list) => new Map((list.toJSON() ?? []).map((entry, index) => [entry.id, index]));

    const shares = columns.map((column) => column.width ?? 100 / columns.length);
    const total = shares.reduce((sum, value) => sum + value, 0);

    const existingColumns = present(columnList);
    columns.forEach((column, index) => {
        if (existingColumns.has(column.id)) {
            return;
        }
        changed = true;
        const map = columnList.insertContainer(Math.min(index, columnList.length), new LoroMap());
        map.set("id", column.id);
        map.set("width", Math.round((shares[index] / total) * 10000) / 100);
        if (column.align) {
            map.set("align", column.align);
        }
    });

    const existingRows = present(rowList);
    rows.forEach((row, index) => {
        if (!existingRows.has(row.id)) {
            rowList.insertContainer(Math.min(index, rowList.length), new LoroMap()).set("id", row.id);
            changed = true;
        }
        columns.forEach((column) => {
            const value = row.cells[column.id];
            if (value !== undefined && value !== "") {
                changed = fillCell(cells, `${row.id}/${column.id}`, value) || changed;
            }
        });
    });

    if (doc.getMap("meta").get("headerRow") !== headerRow) {
        doc.getMap("meta").set("headerRow", headerRow);
        changed = true;
    }
    return changed;
}

/**
 * Writes a cell, but only into a cell that has nothing in it.
 *
 * A seed that overwrites is a seed that undoes whatever somebody typed into the sample the last time
 * they were looking at it, which is the opposite of what a sample is for.
 */
function fillCell(cells, key, value) {
    const blocks = cells.getOrCreateContainer(key, new LoroMovableList());
    for (let index = 0; index < blocks.length; index++) {
        const block = blocks.get(index);
        if (block instanceof LoroMap && block.get("kind") === "text") {
            return false;
        }
    }
    const block = blocks.pushContainer(new LoroMap());
    block.set("id", key.replace("/", "-"));
    block.set("kind", "text");
    block.setContainer("text", new LoroText()).insert(0, value);
    return true;
}

const sprintBoard = {
    columns: [
        { id: "c-task", width: 42 },
        { id: "c-owner", width: 18 },
        { id: "c-status", width: 14, align: "center" },
        { id: "c-notes", width: 26 }
    ],
    rows: [
        ["Task", "Owner", "Status", "Notes"],
        ["Turn the projection door into a route", "Ada", "Done", "ADR 0036"],
        ["A turn survives a restart", "Grace", "Done", "The approval is a row now"],
        ["Memory is a document", "Ada", "Done", "No forget: delete the line"],
        ["Hylimo diagrams", "Alan", "In review", "The render service is the slow part"],
        ["Offline desktop sync", "Grace", "In progress", "Electron, and the schema is shared"],
        ["Search across instances", "Alan", "Next", "Waiting on the index rewrite"]
    ].map((cells, index) => ({
        id: `r-${index}`,
        cells: { "c-task": cells[0], "c-owner": cells[1], "c-status": cells[2], "c-notes": cells[3] }
    }))
};

const pipesAndNewlines = {
    columns: [
        { id: "c-case", width: 26 },
        { id: "c-cell", width: 54 },
        { id: "c-count", width: 20, align: "right" }
    ],
    rows: [
        ["What is in the cell", "The cell", "Characters"],
        ["A pipe", "a | b, and nothing is escaped", "28"],
        ["Three lines", "first\nsecond\nthird", "18"],
        ["A code fence's worth", "grep -c '|' file | wc -l", "24"],
        ["Nothing at all", "", "0"]
    ].map((cells, index) => ({
        id: `r-${index}`,
        cells: { "c-case": cells[0], "c-cell": cells[1], "c-count": cells[2] }
    }))
};

// --- workflows ------------------------------------------------------------------------------------

/**
 * `packages/container-model/src/workflow-document.ts`, in the part that writes — again with the ids
 * handed in. A node is written only when its id is absent, so a box somebody has dragged stays where
 * they put it, exactly as an element of a seeded drawing does.
 */
function fillGraph(doc, { nodes, edges, enabled = false }) {
    const nodeMap = doc.getMap("nodes");
    const edgeMap = doc.getMap("edges");
    let changed = false;
    for (const node of nodes) {
        if (nodeMap.get(node.id) === undefined) {
            const { id, ...value } = node;
            nodeMap.set(id, { config: {}, ...value });
            changed = true;
        }
    }
    for (const edge of edges) {
        const id = `${edge.from}:${edge.fromPort}->${edge.to}:${edge.toPort}`;
        if (edgeMap.get(id) === undefined) {
            edgeMap.set(id, edge);
            changed = true;
        }
    }
    if (doc.getMap("meta").get("enabled") === undefined) {
        doc.getMap("meta").set("enabled", enabled);
        changed = true;
    }
    return changed;
}

/**
 * Mail arrives, a model reads it, and a branch decides whether that was worth interrupting anybody
 * over — ADR 0037's worked example, with the one thing the mock provider cannot stand in for: an
 * `analyze` whose output schema has an `enum` in it, which is what the branch downstream is testing.
 */
const summariseMail = {
    nodes: [
        { id: "01-trigger", kind: "trigger", x: 0, y: 120, config: { trigger: "mail.received" } },
        { id: "02-read", kind: "read", x: 300, y: 120, config: {} },
        {
            id: "03-analyze",
            kind: "analyze",
            x: 580,
            y: 100,
            config: {
                prompt: "Summarise this message in one sentence, and say how soon it needs an answer.",
                model: "",
                schema: {
                    type: "object",
                    properties: {
                        summary: {
                            type: "string",
                            description: "One sentence, in the language the message was written in."
                        },
                        urgency: {
                            type: "string",
                            enum: ["routine", "soon", "now"],
                            description: "How soon a reply is needed."
                        }
                    },
                    required: ["summary", "urgency"]
                }
            }
        },
        { id: "04-branch", kind: "branch", x: 880, y: 200, label: "Urgent?", config: { condition: 'value == "now"' } },
        { id: "05-notify", kind: "notify", x: 1160, y: 100, config: {} }
    ],
    edges: [
        { from: "01-trigger", fromPort: "container", to: "02-read", toPort: "container" },
        { from: "02-read", fromPort: "text", to: "03-analyze", toPort: "text" },
        { from: "03-analyze", fromPort: "urgency", to: "04-branch", toPort: "value" },
        { from: "01-trigger", fromPort: "subject", to: "05-notify", toPort: "title" },
        { from: "03-analyze", fromPort: "summary", to: "05-notify", toPort: "body" },
        { from: "01-trigger", fromPort: "container", to: "05-notify", toPort: "container" },
        // The wire that makes it a branch rather than a decoration: `then` carries a value and `else`
        // does not, and a node whose control input never arrives is skipped along with everything
        // downstream of it. So a routine mail reaches the notify node and stops.
        { from: "04-branch", fromPort: "then", to: "05-notify", toPort: "after" }
    ]
};

/**
 * A reaction files a message, and an agent step decides where (ADR 0037, and the
 * `rocketchat.reaction` trigger).
 *
 * This is the worked example for the agent node, and it was chosen because it is the shape that
 * **cannot be drawn**. "File this under the right project" depends on what the message says and on
 * which projects exist, so there is no arrangement of `search` and `branch` that expresses it — which
 * is exactly the gap ADR 0037 says the node is for. Everything around it is still drawn, which is the
 * other half of the point: the trigger, the read, and the notification are ordinary nodes, and the one
 * step nobody can specify is one box with a bound on it.
 *
 * The bound is the part to read. `authority: "write"` and `reach: "container"` mean it may make and
 * change things **inside the folder wired into "Inside" and nowhere else** — so the worst case of a
 * model misreading a chat message is a container in the wrong place inside one folder. It is wired to
 * the *Projects* directory rather than to the message, which is the whole trick: the reach follows a
 * wire like any other input, so what confines it is visible on the canvas.
 *
 * It ships **off**. A workflow with a trigger and write authority that turned itself on at seed time
 * would start filing things the first time anybody reacted to anything.
 */
const fileOnReaction = {
    nodes: [
        {
            id: "01-trigger",
            kind: "trigger",
            x: 0,
            y: 140,
            label: "📌 in chat",
            config: { trigger: "rocketchat.reaction", config: { emoji: ":pushpin:" } }
        },
        { id: "02-read", kind: "read", x: 300, y: 140, config: {} },
        {
            id: "03-agent",
            kind: "agent",
            x: 600,
            y: 120,
            label: "File it",
            config: {
                task:
                    "This chat message was pinned by somebody who wants it kept. Look at the projects in the " +
                    "folder you have been given, decide which one it belongs to, and file a note there with the " +
                    "message and one line saying why it matters. If no project fits, make one named after the " +
                    "subject. Answer with the name of the project you filed it under.",
                model: "",
                authority: "write",
                reach: "container"
            }
        },
        // The folder it is confined to, as a box (ADR 0037). Its `container` field is filled in below,
        // once the seed knows the Projects folder's id.
        { id: "05-projects", kind: "container", x: 300, y: 460, config: { containerType: "directory" } },
        { id: "04-notify", kind: "notify", x: 920, y: 120, label: "Say where it went", config: {} }
    ],
    edges: [
        { from: "01-trigger", fromPort: "container", to: "02-read", toPort: "container" },
        { from: "02-read", fromPort: "text", to: "03-agent", toPort: "text" },
        // What confines it, and it is on the canvas: a reader can see which folder this graph may
        // write in without selecting anything.
        { from: "05-projects", fromPort: "container", to: "03-agent", toPort: "container" },
        { from: "01-trigger", fromPort: "done", to: "03-agent", toPort: "after" },
        { from: "03-agent", fromPort: "answer", to: "04-notify", toPort: "body" },
        { from: "01-trigger", fromPort: "channel", to: "04-notify", toPort: "title" },
        { from: "01-trigger", fromPort: "container", to: "04-notify", toPort: "container" }
    ]
};

/** Three nodes, no model, and the expression language doing what a whole node kind would otherwise. */
const drawingAppeared = {
    nodes: [
        {
            id: "01-trigger",
            kind: "trigger",
            x: 0,
            y: 80,
            config: { trigger: "container.created", type: "excalidraw" }
        },
        {
            id: "02-title",
            kind: "transform",
            x: 320,
            y: 80,
            label: "The line to show",
            config: { preset: "expression", expression: 'concat("A new drawing: ", title)', inputs: ["title"] }
        },
        { id: "03-notify", kind: "notify", x: 640, y: 80, config: {} }
    ],
    edges: [
        { from: "01-trigger", fromPort: "title", to: "02-title", toPort: "title" },
        { from: "02-title", fromPort: "value", to: "03-notify", toPort: "title" },
        { from: "01-trigger", fromPort: "container", to: "03-notify", toPort: "container" }
    ]
};

const about = (tables) => `# About these samples

Four containers nothing else seeds, made by \`scripts/seed-samples.mjs\`.

## Two tables

The first is the ordinary case — a header row, four columns whose widths are *shares* of the table
rather than sizes, and one of them centred. Narrow this pane and every column narrows by the same
fraction.

!embed[${tables[0]}]

The second is the table model's one real claim, made visible. A cell holds a \`|\`, a cell holds three
lines, and a column of numbers is right-aligned. None of it is escaped, because a cell is a container
and not a span of a line with separators in it. Copy any row of it into a markdown table and it
breaks.

!embed[${tables[1]}]

Both live *in this page*, which is where a table goes: one sitting loose in a directory is a
spreadsheet nobody named.

## Two workflows

**Summarise arriving mail** is the worked example of ADR 0037 — mail arrives, its text is read as the
platform projects it, a model fills a shape with a summary and an urgency, and a branch decides
whether that was worth interrupting anybody over. **Say when a drawing appears** is the same canvas
with no model in it at all: a trigger filtered by container type, and one expression.

Both are **switched off**. Turn one on with the toggle above its canvas, or press Run to walk it once
by hand and watch the run replay onto the boxes.
`;

// --- the run ----------------------------------------------------------------------------------------

async function main() {
    await signIn();
    const roots = await api("/api/containers/roots");
    const root = (Array.isArray(roots) ? roots : roots.items)[0];
    if (!root) {
        throw new Error("the account has no root container");
    }
    const { container: home } = await ensure("directory", HOME, root.id);

    // The page comes first, because the tables go *in* it. A table's `creatableIn` is a document and
    // the two draft types, and this is the rule showing its teeth rather than an inconvenience: the
    // tree does not fill up with spreadsheets nobody named.
    const { container: page, made } = await ensure("document", "About these samples", home.id);

    const tables = [];
    for (const [title, grid] of [
        ["Sprint board", sprintBoard],
        ["Pipes and newlines", pipesAndNewlines]
    ]) {
        const { container } = await ensure("table", title, page.id);
        const wrote = await editDocument(container.id, (doc) => fillTable(doc, grid));
        tables.push(container.id);
        console.log(`${wrote ? "wrote" : "unchanged"}  table      ${title}`);
    }

    // Only when the page is new: a second run must not throw away whatever was written on it since.
    if (made) {
        await api(`/api/containers/${page.id}/content`, {
            method: "PUT",
            body: JSON.stringify({ text: about(tables), mode: "replace" })
        });
    }
    console.log(`${made ? "wrote" : "unchanged"}  document   About these samples`);

    /*
     * The agent sample needs somewhere to be confined *to*, and the folder has to exist before the
     * graph can name it: `reach: "container"` with nothing wired into it is an authoring error the
     * planner reports, which is the right behaviour and a poor first impression in a seed.
     */
    const { container: projects } = await ensure("directory", "Projects", home.id);
    const confined = {
        ...fileOnReaction,
        nodes: fileOnReaction.nodes.map((node) =>
            node.id === "05-projects"
                ? { ...node, config: { ...node.config, container: projects.id, title: projects.title } }
                : node
        )
    };

    for (const [title, graph] of [
        ["Summarise arriving mail", summariseMail],
        ["Say when a drawing appears", drawingAppeared],
        ["File a pinned chat message", confined]
    ]) {
        const { container } = await ensure("workflow", title, home.id);
        const wrote = await editDocument(container.id, (doc) => fillGraph(doc, graph));
        console.log(`${wrote ? "wrote" : "unchanged"}  workflow   ${title}`);
    }

    console.log(`\nAll of it is in "${HOME}" — delete that directory to undo the run.`);
}

await main();
