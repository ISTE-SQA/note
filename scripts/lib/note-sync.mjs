/**
 * A container's CRDT document, as the seed scripts open it: over the platform's `sync` WebSocket
 * channel, signed in with the token `note-api.mjs` holds.
 */

import { LoroDoc } from "loro-crdt";
import { BASE, accessToken } from "./note-api.mjs";

/**
 * Opens the container's document over the `sync` channel and hands it to `use`, with a `send` that
 * puts an update on the socket. Answers what `use` answers, and closes the socket either way.
 *
 * The socket is the only way in: a CRDT document is not a row the API can `PUT`, and the server is
 * the one holding the authoritative copy. So this does exactly what a browser does — hello,
 * subscribe, import the snapshot it is given — and `use` makes its edits and sends an update computed
 * against the version it started from. `client` names the script in the hello's `clientId`.
 */
export async function withDocument(containerId, client, use) {
    const socket = new WebSocket(`${BASE.replace(/^http/, "ws")}/api/ws`);
    socket.binaryType = "arraybuffer";
    const doc = new LoroDoc();
    try {
        await new Promise((resolve, reject) => {
            socket.addEventListener("open", resolve, { once: true });
            socket.addEventListener("error", () => reject(new Error("the socket would not open")), { once: true });
        });
        socket.send(
            JSON.stringify({ channel: "system", type: "hello", accessToken, clientId: `${client}-${process.pid}` })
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

        return await use(doc, async (update) => {
            socket.send(encodeFrame({ channel: "sync", type: "update", containerId }, update));
            // Nothing acknowledges an update, by design (§4). A short wait is enough for the server to
            // have read the frame off the socket before it is closed under it.
            await new Promise((resolve) => setTimeout(resolve, 300));
        });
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

/** `packages/protocol/src/frames.ts`, in the twenty lines of it these scripts need. */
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
