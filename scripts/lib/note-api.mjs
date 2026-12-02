/**
 * The platform's REST API, as the seed scripts speak it: signed in as one account, read and written
 * by path.
 *
 * `SEED_NOTE_URL`, `SEED_NOTE_EMAIL` and `SEED_NOTE_PASSWORD` say which instance and which account;
 * the defaults are the development stack's admin.
 */

import { createHash } from "node:crypto";

/** The instance, without a trailing slash. */
export const BASE = (process.env.SEED_NOTE_URL ?? "http://127.0.0.1:4242").replace(/\/+$/, "");
const EMAIL = process.env.SEED_NOTE_EMAIL ?? "admin@note.local";
const PASSWORD = process.env.SEED_NOTE_PASSWORD ?? "admin";

/** The bearer token {@link signIn} got, `""` before it; also what the `sync` socket says hello with. */
export let accessToken = "";

/**
 * One request, authorised. A body is sent as JSON unless it is bytes; `init.headers` win over both.
 * Answers the parsed reply, `undefined` for a 204, and throws with the method, path, status and
 * reply text for anything that is not 2xx.
 */
export async function api(path, init = {}) {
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

/** Signs in as the seed account and keeps its token for {@link api}. */
export async function signIn() {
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

/**
 * The container of this type and title under `parentId` (among its first 200 children), created if
 * it is not there yet, and whether it was. `config` is sent on a create when it is given, `null`
 * included; left out, the request carries no `config` at all.
 */
export async function ensure(type, title, parentId, config) {
    const children = await api(`/api/containers/${parentId}/children?limit=200`);
    const existing = children.items.find((child) => child.title === title && child.type === type);
    if (existing) {
        return { container: existing, created: false };
    }
    const container = await api("/api/containers", {
        method: "POST",
        body: JSON.stringify(config === undefined ? { type, parentId, title } : { type, parentId, title, config })
    });
    return { container, created: true };
}

/**
 * Uploads bytes as a blob of `containerId`, in two steps: register its hash, then send the bytes if the
 * instance does not have them yet. Returns the blob id.
 */
export async function upload(containerId, bytes, contentType, role) {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const ticket = await api("/api/blobs", {
        method: "POST",
        body: JSON.stringify({ containerId, sha256, size: bytes.length, contentType, role })
    });
    if (!ticket.upload) {
        // The instance already had these bytes; the reference has been recorded and there is nothing
        // to send. That is what makes a second run of a seed script cost no upload.
        return ticket.blob.id;
    }
    const stored = await api(`/api/blobs/${ticket.blob.id}/content?containerId=${containerId}`, {
        method: "PUT",
        headers: { "content-type": contentType },
        body: bytes
    });
    return stored.id;
}
