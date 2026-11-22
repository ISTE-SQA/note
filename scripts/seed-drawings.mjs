#!/usr/bin/env node
/**
 * Puts a set of drawings into a running development instance, so the Excalidraw plugin (§7.4) can be
 * looked at against scenes that use each of its parts rather than against an empty canvas.
 *
 * ```
 * npm run dev                       # the instance this writes into
 * node scripts/seed-drawings.mjs    # signs in as the admin account and writes
 * ```
 *
 * Unlike `seed-mail.mjs` and `seed-wiki.mjs`, which fill an *external* system and let a mirror bring
 * it in, a drawing has no upstream: the scene is the CRDT document. So this speaks the platform's own
 * two protocols — the REST API for the containers and the blob, and the `sync` WebSocket channel for
 * the document itself — which also makes it a small, honest exercise of both.
 *
 * What it makes, and what each one is for:
 *
 * - **Architecture sketch** — shapes, hand-written labels, a curve, an arrow and a coloured canvas.
 *   The ordinary case, and the one that shows whether the fonts and the theme arrived.
 * - **Embeds on a canvas** — a container mounted *inside* an element (`embeddable`, the thing §7.4
 *   asks for) next to the same container dropped with shift, which is a reference. Both point at real
 *   containers, so the embed renders a live document and the reference opens a pane when clicked.
 * - **Photo on a canvas** — an image whose bytes are a platform blob (§3.4), not base64 in the
 *   document. Opening it in a second browser is what proves the picture travels.
 * - **About the sketch** — a *document* that embeds the first drawing, which is the other direction:
 *   a drawing inside a page renders as a scaling SVG rather than as a live canvas.
 *
 * Re-running it is safe. Containers are matched by title inside the seeded directory and reused, and
 * every element has a fixed id, so a second run rewrites the same scene rather than adding a second
 * copy of it. Elements are written at `version` 1, so shapes that have since been *moved by hand*
 * keep their position — Excalidraw's reconciliation prefers the higher version, which is the one the
 * person editing has.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LoroDoc } from "loro-crdt";

const BASE = (process.env.SEED_NOTE_URL ?? "http://127.0.0.1:4242").replace(/\/+$/, "");
const EMAIL = process.env.SEED_NOTE_EMAIL ?? "admin@note.local";
const PASSWORD = process.env.SEED_NOTE_PASSWORD ?? "admin";
const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * The canvas colour: none of its own. A drawing with no colour picked shows the pane it is in, so it
 * is the same surface as the rest of the product and follows the theme — see `DrawingView.vue`.
 */
const TRANSPARENT = "transparent";

/** The directory everything below is created in, so one deletion undoes the whole run. */
const HOME = "Drawing samples";

// --- the platform's REST half -------------------------------------------------------------------

let accessToken = "";

async function api(path, init = {}) {
    const response = await fetch(`${BASE}${path}`, {
        ...init,
        headers: {
            authorization: `Bearer ${accessToken}`,
            ...(init.body !== undefined && !(init.body instanceof Uint8Array)
                ? { "content-type": "application/json" }
                : {}),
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
        return existing;
    }
    return api("/api/containers", { method: "POST", body: JSON.stringify({ type, parentId, title }) });
}

/** Uploads bytes as a blob of `container`, in the two steps §3.4 describes. Returns the blob id. */
async function upload(containerId, bytes, contentType, role) {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const ticket = await api("/api/blobs", {
        method: "POST",
        body: JSON.stringify({ containerId, sha256, size: bytes.length, contentType, role })
    });
    if (!ticket.upload) {
        // The instance already had these bytes; the reference has been recorded and there is nothing
        // to send. That is what makes a second run of this script cost no upload.
        return ticket.blob.id;
    }
    const stored = await api(`/api/blobs/${ticket.blob.id}/content?containerId=${containerId}`, {
        method: "PUT",
        headers: { "content-type": contentType },
        body: bytes
    });
    return stored.id;
}

// --- the platform's CRDT half -------------------------------------------------------------------

/**
 * Opens the container's document over the `sync` channel, lets `write` change it, and sends what
 * changed.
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
            JSON.stringify({
                channel: "system",
                type: "hello",
                accessToken,
                clientId: `seed-drawings-${process.pid}`
            })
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
        write(doc);
        doc.commit();
        const update = doc.export({ mode: "update", from: before });
        if (update.length === 0) {
            return false;
        }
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

// --- scenes ---------------------------------------------------------------------------------------

/**
 * One Excalidraw element, with the fields the editor expects filled in.
 *
 * Everything is deterministic on purpose — the id, the seed and the version nonce all come from the
 * element's name — so that two runs produce byte-identical elements and the second one writes nothing
 * anybody can see.
 */
function element(name, fields) {
    const digest = createHash("sha256").update(name).digest();
    return {
        id: `seed-${name}`,
        angle: 0,
        strokeColor: "#1e1e1e",
        backgroundColor: "transparent",
        fillStyle: "solid",
        strokeWidth: 2,
        strokeStyle: "solid",
        roughness: 1,
        opacity: 100,
        groupIds: [],
        frameId: null,
        roundness: null,
        seed: digest.readUInt32BE(0),
        version: 1,
        versionNonce: digest.readUInt32BE(4),
        isDeleted: false,
        boundElements: null,
        updated: 1,
        link: null,
        locked: false,
        ...fields
    };
}

/** Excalidraw's own z-order: a fractional index, compared as a string. */
function indexed(elements) {
    return elements.map((one, position) => ({ ...one, index: `a${position.toString(36).padStart(2, "0")}` }));
}

function box(name, x, y, width, height, backgroundColor, strokeColor = "#1e1e1e") {
    return element(name, {
        type: "rectangle",
        x,
        y,
        width,
        height,
        backgroundColor,
        strokeColor,
        fillStyle: "solid",
        roundness: { type: 3 }
    });
}

function label(name, x, y, text, { size = 20, colour = "#1e1e1e", font = 5, align = "center", width } = {}) {
    const lines = text.split("\n");
    const measured = width ?? Math.max(...lines.map((line) => line.length)) * size * 0.55;
    return element(name, {
        type: "text",
        x,
        y,
        width: measured,
        height: lines.length * size * 1.25,
        text,
        originalText: text,
        fontSize: size,
        fontFamily: font,
        textAlign: align,
        verticalAlign: "top",
        containerId: null,
        lineHeight: 1.25,
        autoResize: true,
        strokeColor: colour
    });
}

function arrow(name, x, y, points, { strokeColor = "#1e1e1e" } = {}) {
    const xs = points.map(([px]) => px);
    const ys = points.map(([, py]) => py);
    return element(name, {
        type: "arrow",
        x,
        y,
        width: Math.max(...xs) - Math.min(...xs),
        height: Math.max(...ys) - Math.min(...ys),
        points,
        lastCommittedPoint: null,
        startBinding: null,
        endBinding: null,
        startArrowhead: null,
        endArrowhead: "arrow",
        elbowed: false,
        strokeColor,
        roundness: { type: 2 }
    });
}

/** A container mounted inside an element — `embeds.ts`, from the outside. */
function embeddable(name, x, y, width, height, containerId) {
    return element(name, {
        type: "embeddable",
        x,
        y,
        width,
        height,
        link: `${BASE}/c/${containerId}`,
        customData: { noteContainerId: containerId }
    });
}

/** The same gesture with shift held: a word that points somewhere. */
function reference(name, x, y, title, containerId) {
    return {
        ...label(name, x, y, title, { size: 20, colour: "#1971c2", align: "left" }),
        link: `${BASE}/c/${containerId}`,
        customData: { noteContainerId: containerId }
    };
}

function picture(name, x, y, width, height, fileId) {
    return element(name, {
        type: "image",
        x,
        y,
        width,
        height,
        fileId,
        scale: [1, 1],
        status: "saved",
        crop: null
    });
}

/** Writes a whole scene into the document, the way `scene.ts` lays it out. */
function scene(elements, background) {
    return (doc) => {
        const map = doc.getMap("elements");
        for (const one of indexed(elements)) {
            map.set(one.id, one);
        }
        if (background && doc.getMap("scene").get("background") !== background) {
            doc.getMap("scene").set("background", background);
        }
    };
}

// --- what gets seeded -----------------------------------------------------------------------------

async function main() {
    await signIn();
    const roots = await api("/api/containers/roots");
    if (roots.length === 0) {
        throw new Error("this instance has no root container to put anything in");
    }
    const home = await ensure("directory", HOME, roots[0].id);
    const made = [];

    // 1. The ordinary case: shapes, words, a curve and a canvas that is not white.
    const sketch = await seedSketch(home.id);
    made.push(sketch);

    // 2. Containers on the canvas, in both of the shapes a drop can take.
    made.push(await seedEmbeds(home.id));

    // 3. A picture, whose bytes are a blob rather than base64 in the document.
    made.push(await seedPhoto(home.id));

    // 4. The other direction: a drawing inside a page, which is a picture rather than an editor.
    made.push(await seedAbout(home.id, sketch));

    for (const container of made) {
        console.log(`${container.type.padEnd(10)} ${container.title.padEnd(24)} ${BASE}/c/${container.id}`);
    }
}

/** A plain drawing: shapes, words, arrows and an ellipse on a transparent canvas. */
async function seedSketch(homeId) {
    const sketch = await ensure("excalidraw", "Architecture sketch", homeId);
    await editDocument(
        sketch.id,
        scene(
            [
                label("sketch-title", 120, 60, "How a drawing syncs", { size: 28, align: "left" }),
                box("sketch-a", 120, 140, 240, 120, "#d0ebff", "#1971c2"),
                label("sketch-a-text", 150, 175, "Browser A\nExcalidraw", { size: 18 }),
                box("sketch-b", 620, 140, 240, 120, "#d0ebff", "#1971c2"),
                label("sketch-b-text", 650, 175, "Browser B\nExcalidraw", { size: 18 }),
                box("sketch-server", 370, 360, 240, 110, "#ffec99", "#e67700"),
                label("sketch-server-text", 400, 395, "The platform\nLoro + Postgres", { size: 18 }),
                // Down from each browser and in from the side, so the pair passes either side of the
                // ellipse rather than through the word inside it.
                arrow("sketch-a-up", 240, 260, [
                    [0, 0],
                    [0, 155],
                    [130, 155]
                ]),
                arrow("sketch-b-up", 740, 260, [
                    [0, 0],
                    [0, 155],
                    [-130, 155]
                ]),
                element("sketch-ellipse", {
                    type: "ellipse",
                    x: 380,
                    y: 200,
                    width: 220,
                    height: 110,
                    backgroundColor: "#b2f2bb",
                    strokeColor: "#2f9e44",
                    fillStyle: "hachure"
                }),
                label("sketch-ellipse-text", 405, 240, "reconcile()", { size: 18, colour: "#2b8a3e" }),
                label("sketch-note", 120, 520, "Nobody resolves a conflict by hand — D14, and §1.", {
                    size: 16,
                    colour: "#868e96",
                    align: "left"
                })
            ],
            TRANSPARENT
        )
    );
    return sketch;
}

/** A page to embed, and a drawing holding it twice: as a live embed and as a reference. */
async function seedEmbeds(homeId) {
    const checklist = await ensure("document", "Release checklist", homeId);
    await api(`/api/containers/${checklist.id}/content`, {
        method: "PUT",
        body: JSON.stringify({
            mode: "replace",
            text: [
                "# Release checklist",
                "",
                "- [x] The drawing survives a reload",
                "- [x] Two browsers see one canvas",
                "- [ ] Tombstones are compacted",
                "",
                "This page is here to be embedded in a drawing — it is a live container, not a picture."
            ].join("\n")
        })
    });
    const embeds = await ensure("excalidraw", "Embeds on a canvas", homeId);
    await editDocument(
        embeds.id,
        scene(
            [
                label("embeds-title", 120, 60, "A container, twice", { size: 28, align: "left" }),
                label("embeds-caption-left", 120, 120, "dropped — the container itself", {
                    size: 16,
                    colour: "#868e96",
                    align: "left"
                }),
                embeddable("embeds-live", 120, 150, 420, 260, checklist.id),
                label("embeds-caption-right", 640, 120, "dropped with shift — a reference", {
                    size: 16,
                    colour: "#868e96",
                    align: "left"
                }),
                reference("embeds-reference", 640, 160, checklist.title, checklist.id),
                arrow("embeds-arrow", 560, 240, [
                    [0, 0],
                    [60, -60]
                ]),
                label(
                    "embeds-note",
                    120,
                    460,
                    "Both are ordinary elements: move them, scale them, join\nthem with an arrow, export them.",
                    {
                        size: 16,
                        colour: "#868e96",
                        align: "left"
                    }
                )
            ],
            TRANSPARENT
        )
    );
    return embeds;
}

/** A drawing with a picture whose bytes are an uploaded blob. */
async function seedPhoto(homeId) {
    const photo = await ensure("excalidraw", "Photo on a canvas", homeId);
    const bytes = new Uint8Array(await readFile(join(HERE, "fixtures", "export-pipeline.png")));
    const blobId = await upload(photo.id, bytes, "image/png", "image");
    const fileId = createHash("sha256").update("seed-photo").digest("hex").slice(0, 40);
    await editDocument(photo.id, (doc) => {
        doc.getMap("files").set(fileId, { blobId, mimeType: "image/png" });
        scene(
            [
                label("photo-title", 120, 60, "A picture on the canvas", { size: 28, align: "left" }),
                picture("photo-image", 120, 130, 760, 220, fileId),
                label(
                    "photo-note",
                    120,
                    380,
                    "The bytes are a platform blob (§3.4). The document holds\nonly its id, so a peer fetches the picture rather than the base64.",
                    {
                        size: 16,
                        colour: "#868e96",
                        align: "left"
                    }
                )
            ],
            TRANSPARENT
        )(doc);
    });
    return photo;
}

/** A page with the sketch embedded in it. */
async function seedAbout(homeId, sketch) {
    const about = await ensure("document", "About the sketch", homeId);
    await api(`/api/containers/${about.id}/content`, {
        method: "PUT",
        body: JSON.stringify({
            mode: "replace",
            text: [
                "# About the sketch",
                "",
                "The drawing below is embedded, not linked. It is drawn as an SVG that scales with the",
                "page — a live canvas here would eat the page's scroll.",
                "",
                `!embed[${sketch.id}]`,
                "",
                "Edit it in its own tab and this picture follows."
            ].join("\n")
        })
    });
    return about;
}

await main();
