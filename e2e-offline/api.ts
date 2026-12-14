import { serverUrl } from "./harness.js";

/**
 * The dev stack's API, asked directly rather than through the harness's proxy: what another device
 * or another person does, which the window under test only hears about the way the app would.
 *
 * Every call has a deadline, so a server that restarts under a run (another agent editing server
 * files restarts it) fails the spec rather than hanging it.
 */

/** One request, with a bearer and a ten-second deadline. Answers the status and the parsed body, if any. */
export async function call<T = unknown>(
    token: string,
    method: string,
    path: string,
    body?: unknown
): Promise<{ status: number; body: T | undefined }> {
    const response = await fetch(`${serverUrl}${path}`, {
        method,
        headers: {
            authorization: `Bearer ${token}`,
            ...(body !== undefined && { "content-type": "application/json" })
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10_000)
    });
    const text = await response.text();
    let parsed: T | undefined;
    try {
        parsed = text ? (JSON.parse(text) as T) : undefined;
    } catch {
        parsed = undefined;
    }
    return { status: response.status, body: parsed };
}

/** An access token for this account, or `undefined` when it cannot sign in (no such account here). */
export async function signInApi(email: string, password: string): Promise<string | undefined> {
    const response = await fetch(`${serverUrl}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
        signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) {
        return undefined;
    }
    return ((await response.json()) as { accessToken: string }).accessToken;
}

/** This account's Home: the first of its roots. */
export async function homeOf(token: string): Promise<string> {
    const roots = await call<{ id: string }[]>(token, "GET", "/api/containers/roots");
    const home = roots.body?.[0]?.id;
    if (!home) {
        throw new Error(`no roots for this account (${roots.status})`);
    }
    return home;
}

/** Makes a container and answers its id; throws on anything but a 201. */
export async function make(
    token: string,
    parentId: string,
    type: string,
    title: string
): Promise<{ id: string; title: string }> {
    const made = await call<{ id: string }>(token, "POST", "/api/containers", { type, parentId, title });
    if (made.status !== 201 || !made.body) {
        throw new Error(`could not make ${type} "${title}": ${made.status}`);
    }
    return { id: made.body.id, title };
}

/** The server's own row for a container, as a pass is handed it for a pretend root. */
export async function rowOf(token: string, containerId: string): Promise<Record<string, unknown>> {
    const answer = await call<Record<string, unknown>>(token, "GET", `/api/containers/${containerId}`);
    if (answer.status !== 200 || !answer.body) {
        throw new Error(`could not read ${containerId}: ${answer.status}`);
    }
    return answer.body;
}

/**
 * Deletes a container a spec made, and with `purge` empties it out of the trash as well — for a
 * fixture in somebody else's account, which nothing else here would ever tidy. Never throws: it is
 * cleanup, and a failure in a `finally` must not hide the one that matters.
 */
export async function remove(token: string, containerId: string, purge = false): Promise<void> {
    await call(token, "DELETE", `/api/containers/${containerId}`).catch(() => undefined);
    if (purge) {
        await call(token, "POST", `/api/containers/${containerId}/purge`).catch(() => undefined);
    }
}
