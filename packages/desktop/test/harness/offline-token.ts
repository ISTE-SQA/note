import { refreshCookieName } from "@note/protocol";
import { launchHeader, type RunningOrigin } from "../../src/origin.js";
import { copyFirstHeader } from "../../src/origin/headers.js";
import type { Session } from "../../src/session.js";

/**
 * An offline token the origin minted, for a suite that needs a window "let in without a server".
 *
 * Since M11 (the 14 December review) only a token this process minted, while a session is held, is
 * one: a string with the prefix is refused. So a suite gets one the way a window does — a session
 * remembered (a refresh cookie and the user it belongs to) and the refresh asked copy-first, which
 * the origin answers itself without the server.
 */
export async function mintedOfflineToken(session: Session, running: RunningOrigin): Promise<string> {
    if (!session.signedIn()) {
        session.absorbCookies([`${refreshCookieName}=remembered; Path=/api/auth; HttpOnly`]);
    }
    if (!session.user()) {
        session.rememberUser({
            id: "01923f8e-7b4a-7c2d-9f11-2a6c5d0e4b31",
            email: "someone@note.local",
            displayName: "Someone",
            role: "member",
            totpEnabled: false,
            settings: {},
            createdAt: new Date("2026-01-01T00:00:00.000Z").toISOString()
        });
    }
    const answer = await fetch(`http://127.0.0.1:${running.port}/api/auth/refresh`, {
        method: "POST",
        headers: { [launchHeader]: running.secret, [copyFirstHeader]: "1" }
    });
    const body = (await answer.json()) as { accessToken?: string };
    if (!body.accessToken?.startsWith("note-offline.")) {
        throw new Error(`the origin minted no offline token (${answer.status})`);
    }
    return body.accessToken;
}
